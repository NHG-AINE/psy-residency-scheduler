import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DEFAULT_SEARCH_SECONDS, MAX_SEARCH_SECONDS, canGenerateDraft, cancelDraft, checkDraftStatus, finishDraft, generateDraft, settleDraftAttempt, startDraft, validateDraftChange } from './draft-schedule'
import type { DraftChange, DraftResult } from './draft-schedule'
import { draftPhase } from './draft-timing'
import { detachDraftRemarks, type SavedDraft, type WorkbookSession } from './workbook-session'
import { readReviewStore, reviewSignature, REVIEW_CHANGED, STORAGE_KEY, type ReviewStore } from './history-review'
import { movePostingRemarks, draftBaseline, pendingDraftLoa, undoMixedDraftStep, verifyDraftLoa } from './draft-edit-history'
import { clearManualUndoRemarks, correctedWorkbook, describeManualEdit, emptyManualSchedule, manualRemarkChanges, recordManualEdit, recoverManualUndo, restoreManualRemarks, reviewScheduleChange, undoEarlierManualEdit, undoManualEdit } from './manual-schedule'
import type { ManualChange, ManualReview, UploadedSwap } from './manual-schedule'
import { postingRemarkKey, sameSource, type Source, type PostingRemarks, type Workbook } from './workbook'

const noRemarks: PostingRemarks = {}

function applyRemarkEdits(sheet: Record<string, string>, source: Source, updates: Record<string, string>) {
  for (const [month, text] of Object.entries(updates)) {
    const key = postingRemarkKey(source, month)
    if (text) sheet[key] = text
    else delete sheet[key]
  }
}

export function useDraftSchedule(workbook: Workbook | null, importing: boolean, selectedYear: number | undefined) {
  const [manual, setManual] = useState(emptyManualSchedule)
  const manualRef = useRef(manual)
  const updateManual = (next: typeof manual) => { manualRef.current = next; setManual(next) }
  const corrections = manual.corrections
  const editedWorkbook = useMemo(() => workbook && correctedWorkbook(workbook, corrections), [workbook, corrections])
  const getManual = useCallback(() => manualRef.current, [])
  const [result, setResult] = useState<DraftResult>({ saved: null, failure: null })
  const [limit, setLimit] = useState(String(DEFAULT_SEARCH_SECONDS))
  const searchSeconds = Number(limit)
  const searchLimit = {
    value: limit, onChange: setLimit,
    invalid: !/^\d+$/.test(limit) || searchSeconds < 1 || searchSeconds > MAX_SEARCH_SECONDS,
  }
  const [busy, setBusy] = useState(false)
  const [originYear, setOriginYear] = useState<number | null>(null)
  const [startedAt, setStartedAt] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const resultRef = useRef(result)
  const updateResult = useCallback((value: DraftResult) => { resultRef.current = value; setResult(value) }, [])
  const [cancelling, setCancelling] = useState(false)
  const [cancelled, setCancelled] = useState(false)
  const [ready, setReady] = useState(false)
  const [phase, setPhase] = useState(draftPhase().active)
  const [finishing, setFinishing] = useState(false)
  const active = useRef<{
    token: Promise<string>; controller: AbortController; cancelled: boolean; invalidated: boolean
    ready: boolean; finishing: boolean; reviewSignature: string | null
  } | null>(null)
  const cancelGeneration = useCallback(async () => {
    const operation = active.current
    if (!operation || operation.cancelled) return
    operation.cancelled = true
    setCancelling(true); setError('')
    try {
      const token = await operation.token
      await cancelDraft(token)
      operation.controller.abort()
    } catch {
      if (active.current === operation && !operation.invalidated) {
        operation.cancelled = false
        setCancelling(false)
        setError('Could not cancel draft generation. Check the connection and retry.')
      }
    }
  }, [])
  async function finishGeneration() {
    const operation = active.current
    if (!operation?.ready || operation.finishing || operation.cancelled || operation.invalidated) return
    operation.finishing = true
    setFinishing(true); setError('')
    try {
      await finishDraft(await operation.token, operation.controller.signal)
    } catch {
      if (active.current === operation && !operation.cancelled && !operation.invalidated) {
        operation.finishing = false
        setFinishing(false)
        setError('Could not use the current draft. Check the connection and retry.')
      }
    }
  }
  const discard = useCallback((reason = '', incoming?: PostingRemarks) => {
    if (active.current) {
      active.current.invalidated = true
      active.current.controller.abort()
    }
    void cancelGeneration()
    const { remarks, recovery } = detachDraftRemarks(workbook, resultRef.current.saved, resultRef.current.remarks)
    if (incoming) {
      updateManual(emptyManualSchedule)
    }
    updateResult({ saved: null, failure: null, remarks: incoming ?? remarks })
    setOriginYear(null); setError(''); setNotice(reason ? reason + recovery : '')
  }, [cancelGeneration, updateResult, workbook])
  useEffect(() => {
    const changed = (event: Event) => {
      if (event instanceof StorageEvent && event.key !== STORAGE_KEY && event.key !== null) return
      const prior = active.current?.reviewSignature ?? resultRef.current.saved?.reviewSignature
      if (prior === undefined || prior === null) return
      try {
        const saved = readReviewStore(window.localStorage)
        if (saved.error || reviewSignature(saved.store) !== prior) discard('Review decisions changed. The previous draft was cleared; generate a new draft.')
      } catch { discard('Review decisions could not be checked. The previous draft was cleared; check browser storage before generating again.') }
    }
    window.addEventListener('storage', changed)
    window.addEventListener(REVIEW_CHANGED, changed)
    return () => {
      window.removeEventListener('storage', changed)
      window.removeEventListener(REVIEW_CHANGED, changed)
    }
  }, [discard])
  useEffect(() => () => { void cancelGeneration() }, [cancelGeneration])
  const restore = useCallback(({ draft, remarks = {}, workbook: original, manual: restoredManual }: WorkbookSession) => {
    updateManual(restoredManual ?? emptyManualSchedule)
    if (draft) {
      try {
        const reviews = readReviewStore(window.localStorage)
        if (!reviews.error && reviewSignature(reviews.store) === draft.reviewSignature) {
          updateResult({ saved: draft, failure: null, remarks })
          setOriginYear(draft.year)
          return
        }
      } catch { /* Browser storage can be unavailable. Restore the workbook without the unchecked draft. */ }
      const detached = detachDraftRemarks(original, draft, remarks)
      remarks = detached.remarks
      setNotice('Review decisions changed or could not be checked. The saved workbook was restored without its draft.' + detached.recovery)
    }
    updateResult({ saved: null, failure: null, remarks })
  }, [updateResult])
  const getSavedResult = useCallback(() => resultRef.current.saved, [])
  const getRemarks = useCallback(() => resultRef.current.remarks ?? noRemarks, [])
  const saveRemarks = (source: Source, updates: Record<string, string>) => {
    if (!source.sheet) return
    const remarks = getRemarks()
    const sheet = { ...remarks[source.sheet] }
    applyRemarkEdits(sheet, source, updates)
    updateResult({ ...resultRef.current, remarks: { ...remarks, [source.sheet]: sheet } })
  }
  const applyChange = useCallback((previous: SavedDraft, saved: SavedDraft,
    move?: { resident: Source; positions: (string | undefined)[] | null } | null) => {
    if (resultRef.current.saved !== previous || active.current) return false
    const depth = saved.undo?.length ?? 0
    const snapshot = (previous.undo?.length ?? 0) > depth && previous.undoRemarks?.[depth]
    const remarks = resultRef.current.remarks ?? {}
    if (snapshot) {
      const undoRemarks = { ...previous.undoRemarks }
      delete undoRemarks[depth]
      const restored = { ...remarks }
      const sheetRemarks = restoreManualRemarks(remarks[snapshot.sheet], snapshot)
      if (sheetRemarks) restored[snapshot.sheet] = sheetRemarks
      else delete restored[snapshot.sheet]
      updateResult({ saved: { ...saved, undoRemarks }, failure: null, remarks: restored })
    } else {
      updateResult({ saved, failure: null, remarks: move ? movePostingRemarks(remarks, saved.data, move.resident, move.positions) : remarks })
    }
    return true
  }, [updateResult])
  function saveManualChange(change: ManualChange | UploadedSwap, review: ManualReview, remarks: Record<string, string> = {}, previous: SavedDraft | null = null) {
    if (!workbook || !review.draft || active.current || (previous && previous !== getSavedResult())) return false
    const oldRemarks = getRemarks()
    const sheet = change.resident.sheet
    if (!sheet) return false
    const sheetRemarks = { ...oldRemarks[sheet] }
    if (review.positions) {
      review.positions.forEach((from, index) => {
        const to = postingRemarkKey(change.resident, workbook.months[index].month)
        const remark = oldRemarks[sheet]?.[postingRemarkKey(change.resident, from)]
        if (remark) sheetRemarks[to] = remark
        else delete sheetRemarks[to]
      })
    } else {
      applyRemarkEdits(sheetRemarks, change.resident, remarks)
    }
    const summary = describeManualEdit(change, review, workbook.residents.find(item => sameSource(item.source, change.resident)))
    if (previous) {
      const saved = { ...previous, data: review.draft,
        undoRemarks: { ...previous.undoRemarks, [previous.undo?.length ?? 0]: { sheet, remarks: oldRemarks[sheet] ?? {}, summary,
          change: change.action === 'swap' ? undefined : change, warnings: review.issues, remarkChanges: manualRemarkChanges(oldRemarks[sheet], sheetRemarks) } },
        undo: [...(previous.undo ?? []), previous.data],
        undoChanges: [...(previous.undoChanges ?? (previous.undo ?? []).map(() => null)), null] }
      updateResult({ saved, failure: null, remarks: { ...oldRemarks, [sheet]: sheetRemarks } })
    } else {
      updateManual(recordManualEdit(manualRef.current, workbook, change, review, summary, oldRemarks[sheet], sheetRemarks))
      updateResult({ ...resultRef.current, remarks: { ...oldRemarks, [sheet]: sheetRemarks } })
    }
    return true
  }

  function undoManualChange() {
    if (!workbook?.target_sheet) return false
    const restored = undoManualEdit(manualRef.current, workbook.target_year, workbook.target_sheet, getRemarks())
    if (!restored) return false
    updateManual(restored.manual)
    updateResult({ ...resultRef.current, remarks: restored.remarks })
    return true
  }

  async function undoEarlierManualChange(index: number, store: ReviewStore, signal: AbortSignal) {
    if (!workbook?.target_sheet || active.current) return false
    const previous = manualRef.current
    const remarks = getRemarks()
    const history = recoverManualUndo(previous, workbook, remarks)
    const restored = await undoEarlierManualEdit(history, workbook.target_year, workbook.target_sheet, index, remarks,
      (base, change) => {
        signal.throwIfAborted()
        return reviewScheduleChange(correctedWorkbook(workbook, base.corrections), store,
          base.reviews[workbook.target_year] ?? null, change, signal)
      })
    if (!restored || signal.aborted || active.current || previous !== manualRef.current || remarks !== getRemarks()) return false
    updateManual(restored.manual)
    updateResult({ ...resultRef.current, remarks: restored.remarks })
    return true
  }

  async function undoEarlierDraftChange(previous: SavedDraft, index: number, store: ReviewStore, signal: AbortSignal) {
    if (!editedWorkbook || active.current || previous !== getSavedResult()) return false
    const remarks = getRemarks()
    const restored = await undoMixedDraftStep(previous, index, remarks, (base, change) => {
      signal.throwIfAborted()
      return 'action' in change ? reviewScheduleChange(editedWorkbook, store, base, change, signal)
        : validateDraftChange(editedWorkbook, store, base, change, signal, draftBaseline(previous))
    })
    if (!restored || signal.aborted || active.current || previous !== getSavedResult() || remarks !== getRemarks()) return false
    updateResult({ ...resultRef.current, ...restored })
    return true
  }

  const canGenerate = canGenerateDraft(workbook, selectedYear, importing)
  const { change: head, base } = pendingDraftLoa(result.saved) ?? {}
  const [loaRetry, setLoaRetry] = useState<{ change: DraftChange; status: 'failed' | 'retrying' } | null>(null)
  const retryStatus = loaRetry?.change === head ? loaRetry?.status : undefined
  const loaFailed = retryStatus === 'failed'
  useEffect(() => {
    const saved = getSavedResult()
    if (!workbook || !canGenerate || busy || loaFailed || !head || !base || !saved || saved.year !== workbook.target_year) return
    const controller = new AbortController()
    void (async () => {
      try {
        const { store, error } = readReviewStore(window.localStorage)
        if (error || reviewSignature(store) !== saved.reviewSignature) throw new Error(REVIEW_CHANGED)
        const { draft } = await validateDraftChange(workbook, store, base, head, controller.signal, draftBaseline(saved))
        if (!draft) throw new Error('LOA could not be verified')
        const current = getSavedResult()
        const next = verifyDraftLoa(current, head, draft)
        if (!controller.signal.aborted && current && next) applyChange(current, next)
      } catch {
        if (!controller.signal.aborted && pendingDraftLoa(getSavedResult())?.change === head) setLoaRetry({ change: head, status: 'failed' })
      }
    })()
    return () => controller.abort()
  }, [workbook, canGenerate, busy, head, base, loaFailed, getSavedResult, applyChange])
  async function generate() {
    if (!workbook || !editedWorkbook || !canGenerate || importing || active.current || searchLimit.invalid) return
    const operation = {
      token: startDraft(), controller: new AbortController(), cancelled: false, invalidated: false,
      ready: false, finishing: false, reviewSignature: null as string | null,
    }
    active.current = operation
    const start = performance.now()
    setOriginYear(workbook.target_year)
    setStartedAt(start)
    setPhase(draftPhase().active)
    setBusy(true); setCancelled(false); updateResult({ ...resultRef.current, failure: null }); setError(''); setNotice('')
    let statusTimeout: ReturnType<typeof setTimeout> | undefined
    try {
      const saved = readReviewStore(window.localStorage)
      if (saved.error) throw new Error(saved.error)
      operation.reviewSignature = reviewSignature(saved.store)
      const token = await operation.token
      if (operation.cancelled || operation.invalidated) return
      const signal = operation.controller.signal
      const request = generateDraft(editedWorkbook, saved.store, signal, token, searchSeconds)
      async function pollStatus() {
        const status = await checkDraftStatus(token, signal).catch(() => null)
        if (signal.aborted || active.current !== operation) return
        if (status?.priority) setPhase(draftPhase(status.priority, status.hasRequests).active)
        if (status?.ready && !operation.ready) {
          operation.ready = true
          setReady(true)
        }
        statusTimeout = setTimeout(() => void pollStatus(), 500)
      }
      void pollStatus()
      const data = await request
      const elapsedSeconds = Math.floor((performance.now() - start) / 1000)
      const settled = settleDraftAttempt(resultRef.current, { year: workbook.target_year, data, elapsedSeconds, reviewSignature: operation.reviewSignature }, operation, workbook.target_sheet)
      if (settled.saved?.data === data) updateManual(clearManualUndoRemarks(manualRef.current, workbook.target_year))
      updateResult(settled)
    } catch (problem) {
      if (!operation.cancelled && !operation.invalidated) setError(problem instanceof Error ? problem.message : 'Draft generation failed. Retry.')
    } finally {
      clearTimeout(statusTimeout)
      operation.controller.abort()
      if (active.current === operation) {
        active.current = null
        setCancelled(operation.cancelled && !operation.invalidated)
        setBusy(false); setCancelling(false); setFinishing(false); setReady(false); setStartedAt(null)
      }
      void operation.token.then(cancelDraft).catch(() => {})
    }
  }
  const visible = canGenerate && result.saved?.year === workbook?.target_year ? result.saved : null
  const onOriginYear = canGenerate && originYear === selectedYear
  const canUndo = visible ? !!visible.undo?.length : !!workbook && !!manual.undo?.[workbook.target_year]?.length
  return { manual, editedWorkbook, getManual, saveManualChange, undoManualChange, undoEarlierManualChange, undoEarlierDraftChange, remarks: result.remarks ?? {}, getRemarks, saveRemarks, savedResult: result.saved, getSavedResult, restore, notice, searchLimit, draft: visible?.data ?? null, busy: busy && onOriginYear, pending: busy, cancelling: cancelling && onOriginYear, ready: ready && onOriginYear, phase, finishing: finishing && onOriginYear, error: onOriginYear ? error : '', failedAttempt: onOriginYear ? result.failure : null, canGenerate, generate, discard, cancelGeneration, finishGeneration, startedAt: onOriginYear ? startedAt : null, applyChange, canUndo,
    loaFailed, retryingLoa: retryStatus === 'retrying',
    retryLoa: () => { if (head) setLoaRetry({ change: head, status: 'retrying' }) },
    cancelled: cancelled && onOriginYear, elapsedSeconds: visible?.elapsedSeconds ?? null }
}
export type DraftState = ReturnType<typeof useDraftSchedule>
