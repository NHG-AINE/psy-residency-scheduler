import { Activity, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { DragEvent, KeyboardEvent, ReactNode } from 'react'
import { exportCurrentWorkbook, downloadWorkbook, prepareNextWorkbook } from './lib/draft-export'
import { draftBaseline, draftUndoHistory, type DraftUndoEntry, draftUndoPreview, undoDraftBlock, undoDraftEdit } from './lib/draft-edit-history'
import { restoreSession, saveSession } from './lib/workbook-session'
import type { SavedDraft } from './lib/workbook-session'
import { useDraftSchedule } from './lib/use-draft-schedule'
import type { DraftState } from './lib/use-draft-schedule'
import RequestDetails, { RequestOutcomeDetails } from './components/RequestDetails'
import { filterAssignedResidents, leaveFilter, scheduleChoices, type PostingMatcher } from './lib/schedule-filters'
import RequestOutcomeFilter from './components/RequestOutcomeFilter'
import type { DraftChange, DraftChangeIssue, DraftSchedule, RequestStatus } from './lib/draft-schedule'
import { blockStarts, draftBlockerLabel, draftContinuation, draftInsertion, uploadedMoveLayout, draftPostings, draftPreviewIssuesForRow, draftResidentYear, groupDraftResidents, requestSummary, filterRequestRows, filterRequestResidents, isUsableDraft, validateDraftChange } from './lib/draft-schedule'
import { draftDestinationError, issuesForCell, useDraftBlockEditing } from './lib/use-draft-block-editing'
import { createMonthSelection } from './lib/month-range-drag'
import type { HeldMonthControl } from './lib/month-range-drag'
import type { DraftBlock, DraftCell, DraftDestination, MoveMonth } from './lib/use-draft-block-editing'
import DraftBlockEditor, { DraftBlockFlagIcon, DraftWarningDetails, DraftMoveFeedback, ScheduleRangeSelection } from './components/DraftBlockEditor'
import Skeleton from './components/Skeleton'
import { correctedWorkbook, manualUndoHistory, reviewScheduleChange } from './lib/manual-schedule'
import type { ManualChange, ManualReview } from './lib/manual-schedule'
import DraftUndoHistory from './components/DraftUndoHistory'
import DraftTimer from './components/DraftTimer'
import DraftActions, { LoadingDraftActions } from './components/DraftActions'
import type { ExcelExport } from './components/ExportMenu'
import MonthlyBreakdown, { type BreakdownFilters } from './components/MonthlyBreakdown'
import ScrollToTop from './components/ScrollToTop'
import { revealElement, revealScheduleCells } from './lib/scroll'
import ResidentRequirements from './components/ResidentRequirements'
import ImportIssues from './components/ImportIssues'
import PostingReference from './components/PostingReference'
import HistoricalPostingReview from './components/HistoricalPostingReview'
import SearchField from './components/SearchField'
import ScheduleGrid from './components/ScheduleGrid'
import { importWorkbook, monthLabel, postingRemarkKey, sameSource, sourceLabel, workbookError } from './lib/workbook'
import type { Resident, Source, Workbook } from './lib/workbook'
import { groupPostings, postingCategory, postingDisplay } from './lib/posting-blocks'
import { evaluateHistory, prepareYear, readReviewSnapshot, readReviewStore, reviewSignature, reviewSnapshot, scheduleLabelState, subscribeToReviews } from './lib/history-review'
import type { DisplayedScheduleLabels, HistoryReview, ScheduleLabels } from './lib/history-review'
import type { PostingBlock } from './lib/posting-blocks'

import GlassNavigation, { WorkspaceLink } from './components/GlassNavigation'
import { useWorkspace } from './lib/use-workspace'
import { useDialogBackdrop } from './lib/use-dialog-backdrop'
import { primaryView, views } from './lib/navigation'
import type { View } from './lib/navigation'
import './workspace.css'

const show = (value: string | null | undefined) => value || '—'
const source = (value: Source) => <small className="source">{sourceLabel(value)}</small>
const linked = sameSource

function RequestIndicatorIcon({ status }: { status: RequestStatus }) {
  return <svg viewBox="0 0 16 16" aria-hidden="true">{status === 'met'
    ? <path d="m3 8 3 3 7-7" fill="none" stroke="currentColor" strokeWidth="2" />
    : <path d="m4 4 8 8m0-8-8 8" fill="none" stroke="currentColor" strokeWidth="2" />}</svg>
}

function draftIssueStyle(issues: DraftChangeIssue[]) {
  return issues.some((issue) => issue.severity === 'hard') ? 'hard' : issues.length ? 'soft' : ''
}

type UndoPreview = NonNullable<ReturnType<typeof draftUndoPreview>>

function draftPreviewParts(positions: (string | undefined)[]) {
  const parts: { start: string; index: number; length: number; key: string }[] = []
  const counts = new Map<string, number>()
  positions.forEach((start, index) => {
    if (!start) return
    const previous = parts.at(-1)
    if (previous?.start === start && previous.index + previous.length === index) {
      previous.length++
    } else {
      const count = counts.get(start) ?? 0
      counts.set(start, count + 1)
      parts.push({ start, index, length: 1, key: `${start}-${count}` })
    }
  })
  // Keep the DOM order fixed so React can update transforms without moving the cards.
  return parts.sort((first, second) => first.start.localeCompare(second.start) || first.index - second.index)
}

function DraftMovePreview({ months, preview, placeholderStart, anchorIndex, anchorLength, source, warnings, requestIndicator, undo, onSettled }: {
  months: MoveMonth[]; preview: (string | undefined)[] | null
  placeholderStart?: string; anchorIndex: number; anchorLength: number
  source: Source; warnings: DraftChangeIssue[]; requestIndicator: ReturnType<typeof requestSummary>['indicator']
  undo?: UndoPreview | null; onSettled?: () => void
}) {
  const layer = useRef<HTMLDivElement>(null)
  const finish = useRef(onSettled)
  const [undoReady, setUndoReady] = useState(false)
  useLayoutEffect(() => { finish.current = onSettled })
  useLayoutEffect(() => {
    if (!undo || !layer.current) return
    // Resolve the initial card positions before applying the undo layout.
    layer.current.getBoundingClientRect()
    setUndoReady(true)
  }, [undo])
  const settling = !!onSettled && (!undo || undoReady)
  useLayoutEffect(() => {
    const element = layer.current
    if (!settling || !element) return
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { finish.current?.(); return }
    let current = true
    const frame = requestAnimationFrame(() => {
      const animations = element.getAnimations({ subtree: true })
      void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
        if (current) finish.current?.()
      })
    })
    return () => { current = false; cancelAnimationFrame(frame) }
  }, [settling])
  const positions = (undo ? (undoReady ? undo.positions : null) : preview) ?? months.map(month => month.displayCategory ? month.block_start : month.status === 'posting' ? month.block_start : undefined)
  const restacking = undo && !undo.positions && months.some((month, index) => month.block_start !== undo.restored[index]?.block_start)
  const cardStyle = (index: number, length: number) => ({
    transform: `translateX(${100 * (index - anchorIndex) / anchorLength}cqw)`, width: `calc(${100 * length / anchorLength}% - 8px)`,
  })
  return <div ref={layer} className="draft-move-preview" aria-hidden="true" data-visible={!!(preview || onSettled || undo)}>
    {draftPreviewParts(positions).map(({ start, index, length, key }) => {
      const block = months.filter(month => month.block_start === start && (month.status === 'posting' || month.displayCategory))
      const placeholder = start === placeholderStart
      const issueStyle = placeholder ? '' : draftIssueStyle(issuesForCell(warnings, source, block.map((month) => month.month)))
      const precedingMonths = positions.slice(0, index).filter((position) => position === start).length
      const request = placeholder ? undefined : requestIndicator((block[precedingMonths] ?? block[0]).month)
      const restored = undo && !undo.positions && !restacking && undo.months.includes(months[index].month) ? undo.restored[index] : undefined
      return <DraftPreviewCard key={key} style={cardStyle(index, length)} category={block[0].displayCategory ?? block[0].target?.category ?? 'core'} issueStyle={issueStyle}
        placeholder={placeholder} request={request?.status} label={block[0].label} restored={restored} undoReady={undoReady}
        opacity={restacking && undoReady ? 0 : undefined} />
    })}
    {restacking && draftPreviewParts(blockStarts(undo.restored)).map(({ index, length, key }) => {
      const month = undo.restored[index]
      return <div key={`restored-${key}`} className={`posting-value ${month.target?.category ?? 'core'}`}
        style={{ ...cardStyle(index, length), opacity: undoReady ? 1 : 0 }}><span className="posting-name">{month.label}</span></div>
    })}
  </div>
}

function DraftPreviewCard({ style, category, issueStyle, placeholder, request, label, restored, undoReady, opacity }: {
  style: { transform: string; width: string }; category: string; issueStyle: string; placeholder: boolean;
  request?: RequestStatus; label: string | null; restored?: DraftSchedule['residents'][number]['months'][number]; undoReady: boolean; opacity?: number
}) {
  return <>
    <div className={`posting-value ${category} ${issueStyle}${placeholder ? ' draft-insertion-gap' : ''}`}
      style={{ ...style, opacity: restored && undoReady ? 0 : opacity }}>
      {!placeholder && <span className="posting-name">{label}</span>}
      {issueStyle && <span className={`draft-block-flag ${issueStyle}`}><DraftBlockFlagIcon /></span>}
      {!issueStyle && request && <span className={`request-indicator ${request}`}><RequestIndicatorIcon status={request} /></span>}
    </div>
    {restored?.status === 'posting' && <div className={`posting-value ${restored.target?.category ?? 'core'}`}
      style={{ ...style, opacity: undoReady ? 1 : 0 }}><span className="posting-name">{restored.label}</span></div>}
  </>
}

function ResidentDetail({ resident, workbook, onHistoryReview, onFind }: {
  resident: Resident; workbook: Workbook; onHistoryReview: () => void; onFind: (source: Source) => void
}) {
  const [tab, setTab] = useState('history')
  const [open, setOpen] = useState(false)
  const stopScroll = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => () => stopScroll.current?.(), [])
  const requests = workbook.requests.filter((request) => request.posting_request?.trim() && linked(resident.source, request.matched_resident_source))
  const histories = workbook.histories.map((history) => ({ ...history, residents: history.residents.filter((person) => linked(resident.source, person.matched_resident_source)) })).filter((history) => history.residents.length)
  return <div className="relative"><details name="resident-reviews" className="resident-detail" onToggle={({ currentTarget }) => {
    setOpen(currentTarget.open)
    stopScroll.current?.()
    if (currentTarget.open) stopScroll.current = revealElement(currentTarget)
  }}>
    <summary className="pr-32 break-words">Review {resident.name || resident.mcr || 'resident'}</summary>
    <div className="resident-content">
      <dl className="resident-facts">
        <div><dt>MCR</dt><dd>{show(resident.mcr)}</dd></div>
        <div><dt>Residency year</dt><dd>{show(resident.residency_year)}</dd></div>
        <div><dt>Intake</dt><dd>{show(resident.intake)}</dd></div>
        <div><dt>Email</dt><dd>{show(resident.email)}</dd></div>
        <div><dt>MOM number</dt><dd>{show(resident.mom_number)}</dd></div>
      </dl>
      {resident.remarks && <p className="record-note">{resident.remarks}</p>}
      {source(resident.source)}
      <h3>Linked requests</h3>
      {requests.length ? requests.map((request, index) => <div className="record" key={index}><p>{show(request.posting_request)}</p><p className="muted">{show(request.period)}{request.remarks && ` · ${request.remarks}`}</p>{source(request.source)}</div>) : <p className="muted">No safely matched requests in this workbook.</p>}
      <div className="resident-tabs" role="group" aria-label="Resident records"><button type="button" className={`button ${tab === 'history' ? '' : 'button-secondary'}`} aria-pressed={tab === 'history'} onClick={() => setTab('history')}>Recorded history</button><button type="button" className={`button ${tab === 'requirements' ? '' : 'button-secondary'}`} aria-pressed={tab === 'requirements'} onClick={() => setTab('requirements')}>Requirements</button></div>
      {tab === 'requirements' ? open && <ResidentRequirements resident={resident} workbook={workbook} onHistoryReview={onHistoryReview} /> : <>
      <h3>Recorded history</h3>
      <p className="muted">Workbook records only. These entries do not establish credited or completed training. Unresolved identity matches appear in Issues.</p>
      {histories.length ? histories.map((history) => <div className="history-year" key={history.sheet}>
        <h4>{history.year}–{history.year + 1}</h4>
        {history.residents.map((person, index) => <div key={index}>{source(person.source)}<div className="history-months">{person.postings.map((posting) => <div key={posting.month}><span>{monthLabel(posting.month)}</span><p className={posting.status === 'loa' ? 'posting-value loa' : undefined}>{posting.status === 'loa' ? 'LOA' : posting.status === 'blank' ? 'No entry' : posting.value}</p>{source(posting.source)}</div>)}</div>{person.remarks && <p className="record-note">{person.remarks}</p>}</div>)}
      </div>) : <p className="muted">No safely matched historical records in this workbook.</p>}
      </>}
    </div>
  </details>
    <button className="absolute top-1 right-0 min-h-11 text-[13px] underline" type="button"
      onClick={() => onFind(resident.source)}>View schedule<span className="sr-only"> for {resident.name || resident.mcr}</span></button>
  </div>
}

function matchesResident(query: string, name: string | null, mcr: string | null) {
  return `${name || ''} ${mcr || ''}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
}

function importIssueCount(workbook: Workbook) {
  return (workbook.issues?.length ?? 0) + workbook.warnings.length
}

function IssueBadge({ count }: { count: number }) {
  return count > 0 ? <span className="badge issue-badge issue-badge-warning">{count}</span> : null
}

function ReviewPage({ active, directory, children }: { active: boolean; directory: boolean; children: ReactNode }) {
  const [visited, setVisited] = useState(false)
  if (!visited && !active) return null
  if (!visited) setVisited(true)
  return <Activity mode={active ? 'visible' : 'hidden'}><div className={directory ? 'resident-directory' : 'workspace-panel'}>{children}</div></Activity>
}

function Review({ workbook, view, yearPicker, onHistoryReview, historyResident, draft, onFind }: {
  workbook: Workbook; view: View; yearPicker: ReactNode; onHistoryReview: (resident: Resident) => void
  historyResident: { query: string; visit: number }; draft: DraftSchedule | null; onFind: (source: Source) => void
}) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  if (view === 'Issues') return <div className="review-content">
    <header className="issues-header">
      <h1 className="year-range issues-heading">Import issues <IssueBadge count={importIssueCount(workbook)} /></h1>
      <span className="muted">Jul {workbook.target_year} – Jun {workbook.target_year + 1}</span>
    </header>
    <ImportIssues issues={workbook.issues || []} warnings={workbook.warnings} />
  </div>
  if (view === 'History review') return <HistoricalPostingReview key={historyResident.visit} workbook={workbook} initialQuery={historyResident.query} />
  if (view === 'Postings') return <PostingReference workbook={workbook} />
  const requestsPage = view === 'Requests'
  const outcomes = requestsPage && isUsableDraft(draft)
    ? draft.residents.flatMap(person => person.requests ?? []) : []
  const labels = { met: 'Met', not_met: 'Not met', pending: 'Pending' }
  const levels = [...new Set(workbook.residents.map(person => person.residency_year).filter(Boolean))].sort()
  const selected = (requestsPage ? outcomes.length > 0 : levels.includes(filter)) ? filter : ''
  const residents = requestsPage ? [] : workbook.residents.filter(resident =>
    (!selected || resident.residency_year === selected) && matchesResident(query, resident.name, resident.mcr))
  const toolbar = <div className="search-toolbar">
    {yearPicker}
    <SearchField id={view + '-search'} label="Search residents" placeholder="Name or MCR number" value={query} onChange={setQuery} />
    {requestsPage ? outcomes.length > 0 && <label>Request outcome<select value={selected} onChange={event => setFilter(event.target.value)}>
      <option value="">All outcomes</option>
      {Object.entries(labels).map(([status, label]) => <option key={status} value={status}>{label}</option>)}
    </select></label> : <label>Residency year<select value={selected} onChange={event => setFilter(event.target.value)}>
      <option value="">All years</option>
      {levels.map(level => <option key={level}>{level}</option>)}
    </select></label>}
    {(query || selected) && <button className="clear-filters" type="button" onClick={() => { setQuery(''); setFilter('') }}>Clear filters</button>}
    {requestsPage && <p className="sheet-label">Source: {workbook.target_sheet}</p>}
    {!requestsPage && <p className="resident-count" role="status">{residents.length} {residents.length === 1 ? 'resident' : 'residents'}</p>}
  </div>
  if (requestsPage) {
    const matching = workbook.requests.filter(request => request.posting_request?.trim() && matchesResident(query, request.name, request.mcr))
    const requests = filterRequestRows(matching, outcomes, selected)
    return <>{toolbar}
      <p className="table-note">Requests are not assigned to a planning year. The selected year changes resident links, not request dates or the recorded request rows.</p>
      {requests.length ? <div className="table-scroll"><table>
        <caption className="sr-only">Workbook posting requests</caption>
        <thead><tr><th>Resident</th><th>Request</th><th>Period</th><th>Remarks / source</th></tr></thead>
        <tbody>{requests.map(({ request, outcome, selected }, index) => {
          const resident = request.match_status === 'matched' && workbook.residents.find(person => linked(person.source, request.matched_resident_source))
          return <tr key={index}>
            <th scope="row">{show(request.name)}<small>{show(request.mcr)}</small>
              {resident && <button className="min-h-11 underline" type="button" onClick={() => onFind(resident.source)}>View schedule<span className="sr-only"> for {resident.name || resident.mcr}</span></button>}
            </th>
            <td>{show(request.posting_request)}</td><td>{show(request.period)}</td>
            <td>{show(request.remarks)}{source(request.source)}<small>Identity: {request.match_status || 'Unresolved'}</small>
              {outcome && <small>{outcome.alternatives ? 'Group outcome' : 'Draft outcome'}: {labels[outcome.status]}
                {outcome.reason && ' - ' + outcome.reason}</small>}
              {selected !== undefined && <small>{selected ? 'Selected alternative' : 'Alternative not selected'}</small>}
            </td>
          </tr>
        })}</tbody>
      </table></div> : <p className="empty-note">No requests match these filters.</p>}
    </>
  }
  return <>{toolbar}
    {residents.length ? <div className="workspace-panel">{residents.map(resident =>
      <ResidentDetail key={JSON.stringify(resident.source)} resident={resident} workbook={workbook} onFind={onFind} onHistoryReview={() => onHistoryReview(resident)} />
    )}</div> : <p className="workspace-panel empty-note">{workbook.residents.length ? 'No residents match these filters.' : 'No resident rows were found for this planning year.'}</p>}
  </>
}

const postingCategoryLabels = { core: 'Core', elective: 'Elective', loa: 'LOA', unresolved: 'Unresolved', unallocated: 'Unallocated', requirements_completed: 'Requirements completed' }

function residentRowId(source: Source) {
  return `schedule-resident-${encodeURIComponent(JSON.stringify(source.kind ? [source.kind, source.slot_id] : [source.sheet, source.row]))}`
}

function uploadedRowOrder(workbook: Workbook, labels: ScheduleLabels) {
  const rows = groupDraftResidents(workbook.residents, null, labels.data.entries)
  return new Map(rows.map((resident, index) => [residentRowId(resident.source), index]))
}

function readScheduleReviews(raw: ReturnType<typeof reviewSnapshot>) {
  const saved = readReviewSnapshot(raw)
  return { ...saved, signature: reviewSignature(saved.store) }
}

function PlanningYear({ year, years = [], disabled = true, onYearChange, draft }: {
  year?: number; years?: number[]; disabled?: boolean; onYearChange?: (year: number) => void; draft?: boolean
}) {
  const availableYears = [...years].sort((a, b) => a - b)
  const yearIndex = year === undefined ? -1 : availableYears.indexOf(year)
  return <div className="year-navigation" role="group" aria-label="Schedule planning year">
    <h1 className="year-range">{year === undefined
      ? <span className="flex h-[1lh] items-center"><span className="skeleton w-[6.23em] h-[.8em]" /></span>
      : <>Jul {year} – Jun {year + 1}</>}</h1>
    <button type="button" className="button button-secondary year-arrow" aria-label="Previous planning year" disabled={disabled || yearIndex <= 0} onClick={() => onYearChange?.(availableYears[yearIndex - 1])}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m10 3-5 5 5 5" /></svg></button>
    <button type="button" className="button button-secondary year-arrow" aria-label="Next planning year" disabled={disabled || yearIndex < 0 || yearIndex >= availableYears.length - 1} onClick={() => onYearChange?.(availableYears[yearIndex + 1])}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5" /></svg></button>
    {draft && <span className="muted">Draft</span>}
  </div>
}

function Schedule({ residents, workbook, originalWorkbook, year, years, onYearChange, draftState, breakdownFilters, onReady, importLoading, exporting, filters, exportSummary, emptyState, matchesPosting, hideNonmatching, onExport, onDiscard, onFind, exportError, focusSource, savedReviews, resolution, labelsCurrent, onLabels }: {
  hideNonmatching: boolean
  residents: Resident[]; workbook: Workbook; originalWorkbook: Workbook; year: number; years: number[]; onYearChange: (year: number) => void
  importLoading: boolean; exporting: ExcelExport | null; draftState: DraftState
  breakdownFilters: { filters: BreakdownFilters; onChange: (next: BreakdownFilters) => void }
  onReady: (workbook: Workbook, labelsReady: boolean) => (() => void) | undefined
  exportSummary?: string; emptyState: ReactNode; matchesPosting?: PostingMatcher
  filters: ReactNode; onExport: (kind: ExcelExport) => void; onDiscard: () => void; onFind: (source: Source) => void
  exportError: string | undefined; focusSource: Source | null
  savedReviews: ReturnType<typeof readScheduleReviews>; resolution: HistoryReview | undefined; labelsCurrent: boolean
  onLabels: (workbook: Workbook, labels: ScheduleLabels) => void
}) {
  const { draft, error: draftError, failedAttempt } = draftState
  const importedReview = draftState.manual.reviews[workbook.target_year] ?? null
  const requestSchedule = draft ?? importedReview
  const blockWarnings = requestSchedule?.edit_warnings?.filter(issue => issue.code !== 'incomplete_training') ?? []
  const schedule = useRef<HTMLDivElement>(null)
  const breakdown = useRef<HTMLDivElement>(null)
  const focusedSource = useRef<Source | null>(null)
  const beforeGeneration = useRef<{ draft: DraftSchedule | null } | null>(draftState.busy ? { draft } : null)
  const discardRequested = useRef(false)
  const [attempt, setAttempt] = useState(0)
  const [trainingReview, setTrainingReview] = useState<{
    workbook: Workbook; schedule: DraftSchedule; issues: DraftChangeIssue[] | null
  } | null>(null)
  const currentTraining = trainingReview?.workbook === workbook && trainingReview.schedule === requestSchedule
    ? trainingReview.issues : undefined
  useEffect(() => {
    if (!requestSchedule?.manual_edits || savedReviews.error) return
    const controller = new AbortController()
    // Earlier-year corrections can change the credit behind a saved warning.
    void reviewScheduleChange(workbook, savedReviews.store, requestSchedule, null, controller.signal).then(result => {
      if (!controller.signal.aborted) setTrainingReview({ workbook, schedule: requestSchedule, issues: result.issues })
    }).catch(() => {
      if (!controller.signal.aborted) setTrainingReview({ workbook, schedule: requestSchedule, issues: null })
    })
    return () => controller.abort()
  }, [workbook, requestSchedule, savedReviews, attempt])
  const [failure, setFailure] = useState<{ original: Workbook; workbook: Workbook; review: typeof savedReviews; attempt: number; message: string } | null>(null)
  useEffect(() => {
    if (importLoading || savedReviews.error || labelsCurrent) return
    const controller = new AbortController()
    void evaluateHistory(workbook, savedReviews.store, controller.signal, 'schedule').then((data) => {
      if (controller.signal.aborted) return
      const latest = readScheduleReviews(reviewSnapshot())
      if (latest.error || latest.signature !== savedReviews.signature) return
      onLabels(workbook, { signature: savedReviews.signature, data })
    }).catch((problem: unknown) => {
      if (!controller.signal.aborted) setFailure({ original: originalWorkbook, workbook, review: savedReviews, attempt,
        message: problem instanceof Error ? problem.message : 'Catalogue labels could not be loaded.' })
    })
    return () => controller.abort()
  }, [workbook, originalWorkbook, onLabels, savedReviews, attempt, importLoading, labelsCurrent])
  const initialLoadFailed = failure?.original === originalWorkbook && failure.review === savedReviews
  const error = !importLoading && !labelsCurrent ? savedReviews.error
    || (initialLoadFailed && failure.workbook === workbook && failure.attempt === attempt ? failure.message : '') : ''
  const loading = importLoading || (!resolution && !error && !initialLoadFailed)
  const scheduleBusy = loading || draftState.busy
  const hasEditOptions = !!draft?.edit_options?.length
  const canEdit = hasEditOptions && !loading && !savedReviews.error && !draftState.pending && !exporting
  const [checkingUndo, setCheckingUndo] = useState(false)
  const [undoError, setUndoError] = useState<{ draft: DraftSchedule | null; message: string } | null>(null)
  const undoValidation = useRef<AbortController | null>(null)
  const canRemark = !loading && !draftState.pending && !exporting && !checkingUndo
  const editing = useDraftBlockEditing(workbook, savedReviews.store, draft, !canRemark, draftState)
  const remarks = draftState.remarks[workbook.target_sheet ?? ''] ?? {}
  const [undo, setUndo] = useState<UndoPreview | null>(null)
  const [undoNotice, setUndoNotice] = useState<{ draft: DraftSchedule; name: string } | null>(null)
  const hiddenUndo = undoNotice?.draft === draft ? undoNotice.name : null
  const undoOperation = useRef<{ row: HTMLTableRowElement; draft: DraftSchedule; finish: (mounted?: boolean) => void } | null>(null)
  const visibleSaved = draftState.savedResult?.data === draft ? draftState.savedResult : null
  const pendingLoa = visibleSaved?.pendingLoa ?? 0
  const loaLabel = pendingLoa > 1 ? `${pendingLoa} changes` : 'LOA'
  const mixedUndo = !!draft?.manual_edits
  const history = useMemo(() => draft ? draftUndoHistory(visibleSaved) : manualUndoHistory(draftState.manual, workbook),
    [draft, visibleSaved, draftState.manual, workbook])
  const cancelHiddenMove = useEffectEvent(() => {
    if (editing.released && (hideNonmatching || !editing.released.anchor.isConnected)) editing.dismissDrop(false)
    if (hideNonmatching && editing.moving.current) editing.endKeyboardMove(false)
    if (editing.returning && (hideNonmatching || !editing.returning.anchor.isConnected)) editing.finishReturn(editing.returning)
    const operation = undoOperation.current
    if (operation && (loading || draft !== operation.draft || !operation.row.isConnected)) operation.finish()
  })
  useLayoutEffect(() => { cancelHiddenMove() }, [residents, draft, loading, hideNonmatching, editing.released, editing.returning])
  useLayoutEffect(() => () => undoOperation.current?.finish(false), [])
  useLayoutEffect(() => () => undoValidation.current?.abort(), [workbook, draft, savedReviews, exporting, importLoading])
  const moveSource = (editing.move ?? editing.released)?.from.source
  const editor = editing.editor
  const editorRecord = editor && workbook.residents.find(person => sameSource(person.source, editor.source))
  const editorResident = editor && draft?.residents.find((person) => sameSource(person.source, editor.source))
  const selection = useMemo(() => editor
    ? createMonthSelection([editor.visibleMonths[0], editor.visibleMonths.at(-1)!]) : null, [editor])
  useLayoutEffect(() => () => selection?.cancelDrag(), [selection])
  const resetRangeFeedback = useRef<(() => void) | null>(null)
  const dates = workbook.months.map(month => month.month)
  const [catalogue, setCatalogue] = useState<{ workbook: Workbook; options: ManualReview['options'] } | null>(null)
  const [manualFeedback, setManualFeedback] = useState<{ block: DraftBlock; preview: ManualReview | null; checking: boolean; error: string } | null>(null)
  const manualController = useRef<AbortController | null>(null)
  const activeFeedback = manualFeedback?.block === editor ? manualFeedback : null
  const editorOptions = catalogue?.workbook === workbook ? catalogue.options : draft?.edit_options ?? []
  useEffect(() => {
    if (!editor || catalogue?.workbook === workbook) return
    const controller = new AbortController()
    void reviewScheduleChange(workbook, savedReviews.store, null, null, controller.signal).then(result => {
      if (!controller.signal.aborted) setCatalogue({ workbook, options: result.options })
    }).catch(error => {
      if (!controller.signal.aborted) setManualFeedback({ block: editor, preview: null, checking: false, error: error.message })
    })
    return () => controller.abort()
  }, [editor, workbook, savedReviews.store, catalogue])
  useLayoutEffect(() => () => manualController.current?.abort(), [editor, workbook, savedReviews.store, draft])

  function checkManualChange(change: ManualChange) {
    if (!editor) return
    manualController.current?.abort()
    const controller = new AbortController()
    manualController.current = controller
    setManualFeedback({ block: editor, preview: null, checking: true, error: '' })
    const signature = JSON.stringify(change)
    void reviewScheduleChange(workbook, savedReviews.store, draft ?? importedReview, change, controller.signal).then(result => {
      if (!controller.signal.aborted) setManualFeedback({ block: editor, preview: { ...result, signature }, checking: false, error: '' })
    }).catch(error => {
      if (!controller.signal.aborted) setManualFeedback({ block: editor, preview: null, checking: false, error: error.message })
    })
  }

  function holdMonthControl(held: HeldMonthControl | null) {
    if (held && editor) {
      manualController.current?.abort()
      const grid = schedule.current
      const row = document.getElementById(residentRowId(editor.source))?.closest('tr')
      grid?.setAttribute('data-month-dragging', '')
      row?.setAttribute('data-month-drag-row', '')
      resetRangeFeedback.current = () => {
        grid?.removeAttribute('data-month-dragging')
        row?.removeAttribute('data-month-drag-row')
      }
    } else {
      resetRangeFeedback.current?.()
      resetRangeFeedback.current = null
      selection?.trackDrag()
    }
    selection?.hold(held)
  }

  function selectedBlock(source: Source, months: string[]) {
    return editor && selection && sameSource(source, editor.source)
      ? <ScheduleRangeSelection selection={selection} dates={dates} months={months} onHold={holdMonthControl} /> : null
  }

  function undoLastChange() {
    if (undoOperation.current || undoValidation.current || exporting || draftState.pending) return
    const saved = draftState.getSavedResult()
    const restored = undoDraftEdit(saved)
    if (!draft) {
      if (draftState.undoManualChange()) { setUndoError(null); editing.cancelForUndo(); editing.announceUndo(null) }
      return
    }
    if (saved && restored && saved.data === draft) animateUndo(saved, restored)
  }

  async function undoHistoryEntry(entry: DraftUndoEntry) {
    if (entry === history[0]) return undoLastChange()
    if (!(draft && !mixedUndo ? canEdit : canRemark) || undoOperation.current || undoValidation.current || editing.moving.current || editing.released) return
    const saved = draftState.getSavedResult()
    const target = entry.target
    if ((draft && (!saved || saved !== visibleSaved)) || (!target && entry.manualIndex === undefined)) return
    setUndoNotice(null)
    setUndoError(null)
    const controller = new AbortController()
    undoValidation.current = controller
    setCheckingUndo(true)
    try {
      if (draft && saved && target) {
        const restored = await undoDraftBlock(saved, target.source, target.start, (base, change) =>
          validateDraftChange(workbook, savedReviews.store, base, change, controller.signal, draftBaseline(saved)))
        if (restored && !controller.signal.aborted && draftState.getSavedResult() === saved) animateUndo(saved, restored, target.change)
      } else if (entry.manualIndex !== undefined) {
        const restored = draft && saved
          ? await draftState.undoEarlierDraftChange(saved, entry.manualIndex, savedReviews.store, controller.signal)
          : await draftState.undoEarlierManualChange(entry.manualIndex, savedReviews.store, controller.signal)
        if (controller.signal.aborted) return
        if (restored) { editing.cancelForUndo(); editing.announceUndo(null) }
        else setUndoError({ draft: requestSchedule, message: 'Could not undo this change while keeping later edits.' })
      }
    } catch (error) {
      if (!controller.signal.aborted && draftState.getSavedResult() === saved) {
        const message = error instanceof Error && !['AbortError', 'TimeoutError', 'TypeError'].includes(error.name)
          ? error.message : 'Could not check the later changes. Try undoing this block again.'
        setUndoError({ draft: requestSchedule, message })
      }
    } finally {
      if (undoValidation.current === controller) {
        undoValidation.current = null
        setCheckingUndo(false)
      }
    }
  }

  function animateUndo(saved: SavedDraft, restored: SavedDraft, selected?: DraftChange) {
    setUndoNotice(null)
    setUndoError(null)
    editing.cancelForUndo()
    const preview = draftUndoPreview(saved, restored.data, selected)
    const row = preview && document.getElementById(residentRowId(preview.resident))?.closest('tr')
    const months = workbook.months.map(({ month }) => month)
    const cells = row && [...row.querySelectorAll<HTMLTableCellElement>('[data-posting-month]')].filter((cell) => {
      const start = months.indexOf(cell.dataset.postingMonth ?? '')
      return start >= 0 && months.slice(start, start + cell.colSpan).some((month) => preview.months.includes(month))
    })
    const restore = (mounted = true) => {
      if (!draftState.applyChange(saved, restored, preview)) return
      if (!mounted) return
      const filtered = preview && workbook.residents.some((resident) => sameSource(resident.source, preview.resident))
        && !residents.some((resident) => sameSource(resident.source, preview.resident))
      if (filtered) setUndoNotice({ draft: restored.data, name: show(preview.name) })
      else editing.announceUndo(preview?.name, selected?.kind)
    }
    if (!row || !preview || !cells?.length || !schedule.current?.contains(row)) { restore(); return }
    const events = ['pointerdown', 'click', 'keydown', 'wheel', 'touchstart', 'resize'] as const
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let stopScroll: (() => void) | undefined
    const finish = (mounted = true) => {
      undoOperation.current = null
      stopScroll?.()
      for (const event of events) window.removeEventListener(event, interrupt, true)
      motion.removeEventListener('change', reduceMotion)
      document.removeEventListener('visibilitychange', finishWhenHidden)
      restore(mounted)
      if (mounted) setUndo(null)
    }
    function interrupt(event: Event) {
      const activating = event.type === 'pointerdown' || event.type === 'touchstart' || event.type === 'click'
        || (event instanceof KeyboardEvent && (event.key === 'Enter' || event.key === ' '))
      if (activating
        && event.target instanceof Element && event.target.closest('[data-draft-undo]')) return
      finish()
    }
    function reduceMotion() {
      if (motion.matches) finish()
    }
    function finishWhenHidden() {
      if (document.hidden) finish()
    }
    undoOperation.current = { row, draft: saved.data, finish }
    for (const event of events) window.addEventListener(event, interrupt, { capture: true, passive: true })
    motion.addEventListener('change', reduceMotion)
    document.addEventListener('visibilitychange', finishWhenHidden)
    stopScroll = revealScheduleCells(row, cells, () => {
      if (motion.matches || !row.isConnected) finish()
      else setUndo(preview)
    }, finish)
  }

  const undoShortcut = useEffectEvent(undoLastChange)
  useEffect(() => {
    if (!canRemark || editor || editing.move || editing.released || editing.returning) return
    function handleUndo(event: globalThis.KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'z' || event.shiftKey || event.altKey ||
        event.defaultPrevented || event.isComposing || document.querySelector('dialog[open], [aria-modal="true"], [role="dialog"]:popover-open') ||
        (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest('input, textarea, select, [role="textbox"]')))) return
      event.preventDefault()
      if (!event.repeat) undoShortcut()
    }
    window.addEventListener('keydown', handleUndo)
    return () => window.removeEventListener('keydown', handleUndo)
  }, [canRemark, editor, editing.move, editing.released, editing.returning])

  function dragDestination(event: DragEvent<HTMLTableCellElement>, cell: DraftCell): DraftDestination {
    if (!cell.months.length) return cell
    const { left, right, width } = event.currentTarget.getBoundingClientRect()
    const [before, after] = editing.pointerDropEdges(cell)
    const side = event.clientX - left <= width * before ? 'before' : right - event.clientX <= width * after ? 'after' : undefined
    return { ...cell, side }
  }

  function dragOver(event: DragEvent<HTMLTableCellElement>, cell: DraftCell) {
    const move = editing.moving.current
    if (!move || move.keyboard) return
    event.preventDefault()
    editing.selectDestination(dragDestination(event, cell))
    // Allow the release event so a blocked drop can explain itself at the target.
    event.dataTransfer.dropEffect = sameSource(move.from.source, cell.source) && move.from.start === cell.start ? 'none' : 'move'
  }

  function dropOnCell(event: DragEvent<HTMLTableCellElement>, cell: DraftCell) {
    if (!editing.moving.current || editing.moving.current.keyboard) return
    event.preventDefault()
    editing.drop(dragDestination(event, cell), event.currentTarget)
  }

  function keyboardMove(event: KeyboardEvent<HTMLButtonElement>, block: DraftBlock,
    row: { months: MoveMonth[]; carryforward: DraftSchedule['residents'][number]['carryforward'] }) {
    const move = editing.moving.current
    if (event.key === 'Tab' && editing.released?.keyboard && editing.checking) {
      editing.dismissDrop(false)
      return
    }
    if (event.key === 'Escape' && editing.released?.keyboard && editing.checking) {
      event.preventDefault()
      editing.dismissDrop()
      return
    }
    if (editing.released?.keyboard && editing.released.anchor.contains(event.currentTarget) && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault()
      return
    }
    if (!move && event.key === ' ') {
      event.preventDefault()
      if (!event.repeat) editing.startMove(block, true)
      return
    }
    if (!move?.keyboard) return
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault()
      editing.endKeyboardMove(event.key === 'Escape')
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (!event.repeat && editing.destination) editing.drop(editing.destination, event.currentTarget.closest('td') ?? event.currentTarget)
      return
    }
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    event.preventDefault()
    const buttons = [...(event.currentTarget.closest('tr')?.querySelectorAll<HTMLButtonElement>('[data-draft-start]') ?? [])]
    const blocks = [...new Set(buttons.map((button) => button.dataset.draftStart))]
    const right = event.key === 'ArrowRight'
    const next = blocks[blocks.indexOf(block.start) + (right ? 1 : -1)]
    const button = next && buttons.find((item) => item.dataset.draftStart === next)
    if (!next || !button) return
    button.focus({ preventScroll: true })
    button.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const nextMonths = row.months.filter((month) => month.block_start === next)
    editing.selectDestination({ source: block.source, start: next, label: nextMonths[0].label ?? '',
      months: nextMonths.map((month) => month.month), continuation: draftContinuation(row.months, row.carryforward, next),
      side: event.shiftKey ? (right ? 'after' : 'before') : undefined })
  }
  useLayoutEffect(() => {
    if (scheduleBusy || !focusSource || focusedSource.current === focusSource) return
    const target = document.getElementById(residentRowId(focusSource))
    if (target && schedule.current?.contains(target)) {
      focusedSource.current = focusSource
      target.focus({ preventScroll: true })
      target.scrollIntoView({ block: 'center', inline: 'nearest' })
    }
  }, [focusSource, scheduleBusy])
  useLayoutEffect(() => {
    if (importLoading || year !== workbook.target_year || (draftState.pending && !draftState.busy)) {
      if (!draftState.pending) beforeGeneration.current = null
      discardRequested.current = false
      return
    }
    const previous = beforeGeneration.current
    const regenerating = draftState.busy && !previous && !!draft && !loading
    const generated = !scheduleBusy && previous !== null && draft !== null && draft !== previous.draft
    const restored = !scheduleBusy && ((previous !== null && draftState.cancelled) || (discardRequested.current && !draft))
    if (draftState.busy) {
      beforeGeneration.current ??= { draft }
      discardRequested.current = false
    } else if (!loading) {
      beforeGeneration.current = null
      discardRequested.current = false
    }
    const grid = schedule.current
    if (!(generated || restored || regenerating) || !grid) return
    const targets = regenerating ? [grid] : [grid, breakdown.current]
    const animations = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? [] : targets.map((target) =>
      target?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: 'ease-out' }))
    const stop = generated && grid.getBoundingClientRect().top >= window.innerHeight ? revealElement(grid) : undefined
    return () => {
      stop?.()
      animations.forEach((animation) => animation?.cancel())
    }
  }, [draft, draftState.busy, draftState.cancelled, draftState.pending, importLoading, loading, scheduleBusy, workbook.target_year, year])
  useEffect(() => {
    if (scheduleBusy || !schedule.current) return
    let stop: (() => void) | undefined
    // Let the final schedule and breakdown paint before warming the previous year.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (schedule.current) stop = onReady(originalWorkbook, labelsCurrent)
      })
    })
    return () => { cancelAnimationFrame(frame); stop?.() }
  }, [scheduleBusy, onReady, originalWorkbook, labelsCurrent])
  const words = (value: string) => value.split(/(\s+)/).map((word, index) => /\s/.test(word) ? word : <span className="posting-word" key={index}>{word}</span>)
  const range = (block: PostingBlock) => block.length === 1 ? monthLabel(block[0].month) : `${monthLabel(block[0].month)} – ${monthLabel(block[block.length - 1].month)}`
  return <>
    <div className="schedule-toolbar">
      <div>
        <PlanningYear year={year} years={years} disabled={importLoading} onYearChange={onYearChange} draft={!!draft} />
        {!draft && !!draftState.savedResult?.pendingLoa && <p className="draft-edited-label" role="status">
          Export paused. <button type="button" className="cursor-pointer underline underline-offset-3" disabled={importLoading}
            onClick={() => onYearChange(draftState.savedResult!.year)}>Return to Jul {draftState.savedResult.year} to verify LOA</button>
        </p>}
        {draft && !draftState.busy && <div className="schedule-draft-status">
          {pendingLoa ? <span className="flex items-center gap-2 text-[13px] font-medium text-muted" role="status">
            {draftState.loaFailed ? <span className="flex items-center rounded-lg bg-[#fff0ee] px-2 text-[#9f352e] [&_svg]:mr-2 [&_svg]:size-3.5 [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:stroke-[1.5]">
              <DraftBlockFlagIcon />Couldn’t verify {loaLabel}
              <button type="button" className="ml-2 cursor-pointer px-1 py-1 font-semibold underline underline-offset-3 pointer-coarse:min-h-11" onClick={draftState.retryLoa}>Retry</button>
            </span> : <>
              <span aria-hidden="true" className="size-3.5 rounded-full border-2 border-stone-300 border-t-stone-600 motion-safe:animate-spin" />
              {draftState.retryingLoa ? 'Retrying' : 'Checking'} {loaLabel}…
            </>}
          </span> : draft.status === 'edited' ? <span className="draft-edited-label">Edited draft</span>
            : <DraftTimer draft={draft} startedAt={null} elapsedSeconds={draftState.elapsedSeconds} />}
          {draft.finished_early && draft.status !== 'edited' && <span className="draft-finish-note">Search ended early. Showing the best draft found.</span>}
        </div>}
      </div>
      <DraftActions exportSummary={exportSummary} state={draftState} workbook={workbook} yearLabel={`Jul ${workbook.target_year} – Jun ${workbook.target_year + 1}`}
        exporting={exporting} checkingUndo={checkingUndo || !!editing.released} loading={importLoading} onUndo={undoLastChange} onExport={onExport}
        onDiscard={() => { discardRequested.current = true; onDiscard() }} onFind={onFind} />
    </div>
    <div className="workspace-panel schedule-panel">
    {filters}
    <p className={hiddenUndo || checkingUndo ? 'table-note' : undoError?.draft === requestSchedule ? 'draft-error' : 'sr-only'} role="status">
      {checkingUndo ? 'Checking which later changes can be kept…' : undoError?.draft === requestSchedule ? undoError.message
        : hiddenUndo ? `Undid the last change to ${hiddenUndo}’s draft. The resident’s row was filtered out when you selected Undo.` : editing.announcement}
    </p>
    {failedAttempt && <div className="draft-feedback" role="status">
      {draft && <p>The current draft is still available.</p>}
      <p>{failedAttempt.status === 'blocked' ? 'Draft generation blocked. Resolve the input issues below, then generate again.' : failedAttempt.status === 'infeasible' ? 'No feasible draft meets the current constraints. Review availability, posting eligibility and outstanding training.' : failedAttempt.status === 'unknown' ? 'No solution was found within the time limit. Retry or review the inputs.' : 'The scheduling model could not be validated. Check the workbook inputs and retry.'}</p>
      {failedAttempt.blockers.length > 0 && <ul>{failedAttempt.blockers.map((blocker, index) => <li key={index}>{draftBlockerLabel(blocker, workbook)}</li>)}</ul>}
    </div>}
    {draftError && <p className="draft-error" role="alert">{draftError}</p>}
    {exportError && <p className="draft-error" role="alert">{exportError}</p>}
    {currentTraining === null && <div className="schedule-label-error" role="alert">Training warnings may be outdated.
      <button className="button button-secondary" onClick={() => setAttempt(value => value + 1)}>Retry training checks</button></div>}
    {error && <div className="schedule-label-error" role="alert"><p>{resolution ? 'Catalogue labels could not be refreshed.' : 'Catalogue labels are unavailable. Original labels are shown.'} {error}</p><button className="button button-secondary" type="button" onClick={() => setAttempt((value) => value + 1)}>Retry catalogue labels</button></div>}
    {loading && !draftState.busy && <span className="sr-only" role="status">{importLoading ? 'Loading workbook data' : 'Loading catalogue labels'}</span>}
    <div className="schedule-editor-layout" data-editing={!!editor}>
    <div className="schedule-editor-grid" ref={schedule} aria-busy={scheduleBusy} onDragOver={(event) => {
      if (!event.defaultPrevented && !editing.moving.current?.keyboard) editing.selectDestination(null)
    }} onDragLeave={(event) => {
      if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) && !editing.moving.current?.keyboard) editing.selectDestination(null)
    }}>
    {scheduleBusy ? <Skeleton /> : !residents.length ? emptyState : <ScheduleGrid suppressTooltip={!!(editor || editing.move || editing.released || editing.returning || checkingUndo || undo)}><table>
      <caption className="sr-only">{draft ? 'Draft' : 'Imported'} schedule for July {workbook.target_year} to June {workbook.target_year + 1}.</caption>
      <colgroup><col className="resident-column" /><col className="resident-gutter" />{workbook.months.map((month) => <col key={month.month} />)}</colgroup>
      <thead><tr><th scope="col">Resident</th><th aria-hidden="true" />{workbook.months.map((month) => {
        const label = monthLabel(month.month)
        const [name, year] = label.split(' ')
        return <th scope="col" key={month.month} title={sourceLabel(month.source)} aria-label={label}>
          {name}<span className="schedule-month-year"> {year}</span>
        </th>
      })}</tr></thead>
      <tbody>{residents.map((resident) => {
        const { rows, counts, indicator: requestIndicator } = requestSummary(resident, requestSchedule)
        const rowId = residentRowId(resident.source)
        const draftRow = draft?.residents.find((item) => sameSource(item.source, resident.source))
        const draftMonths = draftRow?.months ?? []
        const carryforward = draftRow?.carryforward ?? []
        const held = editing.move && sameSource(resident.source, editing.move.from.source) ? editing.move.from : null
        const proposed = editing.proposed && sameSource(resident.source, editing.proposed.from.source) ? editing.proposed.blocks : null
        const returning = editing.returning && sameSource(resident.source, editing.returning.from.source) ? editing.returning : null
        const undoing = undo && sameSource(resident.source, undo.resident) ? undo : null
        const destination = editing.destination
        const canMove = held && destination && held.start !== destination.start && !draftDestinationError(held, destination)
        const canSwap = canMove && !destination?.side
        const insertion = canMove && destination?.side
          ? held.uploadedMonths ? uploadedMoveLayout(held.uploadedMonths, held.start, destination.start, destination.side)
            : draftInsertion(draftMonths, held.start, destination.start, destination.side, carryforward)
          : null
        const hover = insertion?.changed ? insertion.blocks : null
        const preview = proposed ?? hover
        const releasedUpload = editing.released?.from
        const previewMonths = held?.uploadedMonths ?? returning?.from.uploadedMonths
          ?? (releasedUpload && sameSource(resident.source, releasedUpload.source) ? releasedUpload.uploadedMonths : undefined) ?? draftMonths
        const previewAnchor = previewMonths.findIndex((month) => month.block_start)
        const blocks = groupPostings(draftPostings(resident, draft, resolution?.completed_months), remarks)
        function uploadMonths(): MoveMonth[] {
          return blocks.flatMap(block => {
            const display = postingDisplay(block, 'catalogue', resolution?.entries, resolution?.catalogue)
            return block.map(month => ({ month: month.month, status: month.status, label: display.label,
              block_start: month.status === 'loa' ? undefined : block[0].month, displayCategory: postingCategory(display, month.status) }))
          })
        }
        const previewIssues = draftPreviewIssuesForRow(editing.preview?.issues.filter(issue => issue.code !== 'incomplete_training') ?? [], resident.source, moveSource, destination?.source)
        const training = (currentTraining ?? requestSchedule?.edit_warnings ?? []).filter(issue => issue.code === 'incomplete_training'
          && issue.affected.some(cell => sameSource(cell.source, resident.source)))
        return <tr key={rowId} data-previewing={!!(preview || returning || undoing)}>
          <th scope="row" id={rowId} tabIndex={-1}>
            <span>{words(show(resident.name))}</span>
            {!!training.length && <><button type="button" className="resident-warning-trigger" aria-label={`Training warnings for ${show(resident.name)}`}
              aria-describedby={`${rowId}-training`} data-posting-tooltip="Training warnings" data-status-tooltip={`${rowId}-training`}><DraftBlockFlagIcon /></button>
              <div id={`${rowId}-training`} className="posting-tooltip posting-status-tooltip" popover="manual" role="tooltip">
                <DraftWarningDetails issues={training} />
              </div></>}
            <small>{words(`${show(resident.mcr)} · ${show(draftResidentYear(resident, draft))}`)}</small>
            {rows.length > 0 && <div className="request-counts">{(['met', 'not_met', 'pending'] as const).map((status) => {
              const count = counts[status]
              const label = status === 'not_met' ? 'not met' : status
              return count > 0 && <RequestDetails className={`request-count ${status}`} key={status} name={show(resident.name)} rows={rows.filter((row) => row.status === status)} hint={`${count} ${label} - click for details`}>{count} {label}</RequestDetails>
            })}</div>}
          </th>
          <td aria-hidden="true" />
          {blocks.map((block) => {
            const status = block[0].status
            const display = postingDisplay(block, 'catalogue', resolution?.entries, resolution?.catalogue)
            const value = display.label
            const match = matchesPosting?.(value, status, display.catalogueSource)
            if (hideNonmatching && match === false) return <td key={block[0].month} data-posting-month={block[0].month}
              colSpan={block.length} className="schedule-edit-slot" aria-label="Hidden by filter">{selectedBlock(resident.source, block.map(month => month.month))}</td>
            const category = postingCategory(display, status)
            const classification = category === 'requirements_completed' ? '' : ` - ${postingCategoryLabels[category]}`
            const qualifiers = display.markers.filter((marker) => marker !== 'Elective')
            const hoverName = category === 'elective' && !/\(\s*elective\s*\)/i.test(value) ? `${value} (Elective)` : value
            const hoverRange = range(block).replaceAll('Sept ', 'Sep ').replace('–', '-')
            const indicator = requestIndicator(block[0].month)
            const projection = category === 'requirements_completed' && block[0].draft ? 'Draft projection - ' : ''
            const draftPrefix = projection || (block[0].draft ? 'Draft assignment - ' : '')
            const start = block[0].draftBlockStart
            const blockId = `${rowId}-${block[0].month}`
            const name = show(resident.name)
            const cellMonths = block.map((month) => month.month)
            const cell = { source: resident.source, start: start ?? block[0].month, leave: status === 'loa', label: value,
              months: !draft ? status === 'posting' ? cellMonths : [] : start ? draftMonths.filter((month) => month.block_start === start).map((month) => month.month) : [],
              continuation: start ? draftContinuation(draftMonths, carryforward, start) : undefined }
            const issueMonths = cell.months.length ? cell.months : cellMonths
            const atDestination = destination && sameSource(resident.source, destination.source) && cell.start === destination.start
            const swapping = atDestination && canSwap
            const aimed = atDestination && editing.released
            const changedIssues = aimed ? previewIssues : issuesForCell(previewIssues, resident.source, issueMonths)
            const savedIssues = issuesForCell(blockWarnings, resident.source, cellMonths)
            const issueStyle = draftIssueStyle(changedIssues.length ? changedIssues : savedIssues)
            const picked = held && cell.start === held.start
            const interrupted = (draftRow ?? importedReview?.residents.find(person => sameSource(person.source, resident.source)))
              ?.months.find(month => month.month === cellMonths[0])?.interrupted?.label
            const remark = remarks[postingRemarkKey(resident.source, cellMonths[0])] ?? ''
            const tip = remark || indicator || savedIssues.length ? `${blockId}-details` : undefined
            const editable = canRemark && !savedReviews.error && !editing.released
            // Moving a block can also rearrange or preview its hidden neighbours.
            const movable = !editor && !hideNonmatching && (draft ? !!start && canEdit && !interrupted && status === 'posting' : editable && status === 'posting')
            const blockClass = `posting-value ${category}${match === false ? ' muted-posting' : ''}`
            const blockLabel = `${match ? 'Match, ' : ''}${name} - ${range(block)} - ${draftPrefix}${value}${classification}${qualifiers.length ? ` - ${qualifiers.join(', ')}` : ''}`
            const makeBlock = (anchor: HTMLButtonElement, movingUpload = false): DraftBlock => ({ ...cell, months: issueMonths, name, label: value, id: blockId, anchor, editable, remark,
              visibleMonths: cellMonths, interrupted, offering: display.catalogueSource, uploadedMonths: movingUpload ? uploadMonths() : undefined })
            if (status === 'requirements_completed' && !editable) return <td key={block[0].month} colSpan={block.length}
              onDragOver={(event) => dragOver(event, cell)} onDrop={(event) => dropOnCell(event, cell)}
              className={`draft-static-destination ${issueStyle}`}><div className={blockClass} role="group"
                data-posting-tooltip={`${projection}${hoverName} · ${hoverRange}`}
                aria-label={blockLabel}>
                <span className="posting-name">{value}</span>
              </div></td>
            return <td key={block[0].month} colSpan={block.length} className="draft-block-slot schedule-edit-slot" data-posting-month={block[0].month}
              onDragOver={(event) => dragOver(event, cell)} onDrop={(event) => dropOnCell(event, cell)}>
              <div className={`draft-posting-cell${issueStyle ? ` ${issueStyle}` : ''}${picked ? ' picked' : ''}${aimed ? ' aimed' : ''}${swapping ? ' swap-target' : ''}`}>
                <button type="button" id={blockId} className={`${blockClass} draft-block-button`} aria-label={blockLabel}
                  aria-describedby={tip} aria-busy={aimed && editing.checking ? true : undefined}
                  aria-haspopup="dialog" aria-expanded={editor?.id === blockId} disabled={!editable}
                  data-posting-tooltip={`${hoverName} · ${hoverRange}`} data-status-tooltip={tip} data-draft-start={movable ? cell.start : undefined} draggable={movable && !checkingUndo}
                  onClick={(event) => editing.openEditor(makeBlock(event.currentTarget))}
                  onKeyDown={(event) => {
                    if (!movable || ![' ', 'Enter', 'ArrowLeft', 'ArrowRight', 'Escape', 'Tab'].includes(event.key)) return
                    const picked = makeBlock(event.currentTarget, !draftRow && !editing.moving.current && event.key === ' ')
                    const months = draftRow?.months ?? editing.moving.current?.from.uploadedMonths ?? picked.uploadedMonths
                    if (months) keyboardMove(event, picked, { months, carryforward })
                  }}
                  onDragStart={(event) => {
                    event.dataTransfer.effectAllowed = 'move'
                    event.dataTransfer.setData('text/plain', blockId)
                    editing.startMove(makeBlock(event.currentTarget, !draft), false)
                  }} onDragEnd={editing.finishDrag}>
                  <span className="posting-name">{value}</span>
                  {savedIssues.length ? <span className={`draft-block-flag ${issueStyle}`}><DraftBlockFlagIcon /></span>
                  : indicator && (indicator.status === 'not_met' || !remark) ? <span className={`request-indicator ${indicator.status}`} aria-hidden="true"><RequestIndicatorIcon status={indicator.status} /></span>
                  : remark && <svg className="note-marker" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round">
                    <path d="M2 2h12v8l-4 4H2z M10 14v-4h4 M5 5h6 M5 8h4" />
                  </svg>}
                  {qualifiers.length > 0 && <span className="posting-markers">{qualifiers.map((marker) => <span className={`posting-marker${marker === 'Remediation' ? ' posting-marker-remediation' : ''}`} key={marker}>{marker}</span>)}</span>}
                </button>
                {tip && <div id={tip} className="posting-tooltip posting-status-tooltip" popover="manual" aria-label={indicator?.capacity?.length ? blockLabel : undefined} role={indicator?.capacity?.length ? 'dialog' : 'tooltip'}>
                  {indicator ? <RequestOutcomeDetails row={indicator} compact /> : <div><strong>{hoverName}</strong><p>{hoverRange}</p></div>}
                  {!!savedIssues.length && <DraftWarningDetails issues={savedIssues} />}
                  {remark && <div className="whitespace-pre-wrap wrap-anywhere"><strong>Remarks</strong><p>{remark}</p></div>}
                </div>}
              </div>
              {selectedBlock(resident.source, cellMonths)}
              {(held || proposed || returning || undoing) && previewMonths[previewAnchor]?.month === block[0].month &&
                <DraftMovePreview key={undoing ? 'undo' : 'move'} months={previewMonths} preview={preview} placeholderStart={hover ? held?.start : undefined}
                  anchorIndex={previewAnchor} anchorLength={block.length} source={resident.source} warnings={blockWarnings}
                  requestIndicator={requestIndicator} undo={undoing} onSettled={undoing ? () => undoOperation.current?.finish()
                    : returning && !preview ? () => editing.finishReturn(returning) : undefined} />}
            </td>
          })}
        </tr>
      })}</tbody>
    </table></ScheduleGrid>}
    </div>
    {editing.released && <DraftMoveFeedback anchor={editing.released.anchor} kind={editing.released.kind} checking={editing.checking} preview={editing.preview} proposal={editing.proposed?.description}
      crossesCutoff={editing.released.crossesCutoff}
      onApply={editing.confirmDrop} onDismiss={() => editing.dismissDrop()} />}
    {editor && selection && <DraftBlockEditor key={editor.id} block={editor} months={dates} selection={selection} onHold={holdMonthControl}
      blankMonths={(editorRecord ? draftPostings(editorRecord, draft, resolution?.completed_months) : [])
        .filter(month => month.status === 'blank').map(month => month.month)}
      current={editorResident?.months.find(month => month.month === editor.visibleMonths[0])?.target?.source ?? editor.offering}
      years={`${editorResident?.recorded_year ?? ''};${editorResident?.projected_year ?? ''};${editorRecord?.residency_year ?? ''}`}
      options={editorOptions} checking={!!activeFeedback?.checking} preview={activeFeedback?.preview ?? null} error={activeFeedback?.error ?? ''}
      remarkAt={month => remarks[postingRemarkKey(editor.source, month)]}
      onRemark={updates => {
        draftState.saveRemarks(editor.source, updates)
        editing.closeEditor()
      }}
      onReview={checkManualChange}
      onApply={(change, updates, review) => {
        if (draftState.saveManualChange(change, review, updates, visibleSaved)) editing.closeEditor()
      }} onClose={editing.closeEditor} />}
    </div>
    {!scheduleBusy && <ul className="posting-legend" aria-label="Posting colour legend">{Object.entries(postingCategoryLabels).map(([kind, label]) => <li key={kind}><span aria-hidden="true" className={`legend-marker legend-${kind}`} />{label}</li>)}</ul>}
    </div>
    {(hasEditOptions || !draft || mixedUndo) && history.length > 0 && <DraftUndoHistory key={`${workbook.target_year}:${!!draft}`}
      entries={history} onUndo={undoHistoryEntry}
      hidden={!!(editor || editing.move || editing.released || editing.returning)}
      disabled={!(draft && !mixedUndo ? canEdit : canRemark) || checkingUndo || !!undo} latestOnly={!!pendingLoa}
      status={checkingUndo ? 'Checking which later changes can be kept…' : undoError?.draft === requestSchedule ? undoError.message : undefined} />}
    <div ref={breakdown} hidden={draftState.busy}>
      {!loading && <MonthlyBreakdown key={year} workbook={workbook} draft={draft} {...breakdownFilters} matchesPosting={matchesPosting}
        entries={resolution?.entries || []} completions={resolution?.completed_months} />}
    </div>
    {!scheduleBusy && !editor && <ScrollToTop schedule={schedule} />}
  </>
}

export default function App({ onLogout }: { onLogout?: () => void }) {
  const input = useRef<HTMLInputElement>(null)
  const browse = useRef<HTMLButtonElement>(null)
  const removeDialog = useRef<HTMLDialogElement>(null)
  const removeBackdrop = useDialogBackdrop(() => removeDialog.current?.close())
  const workbookMenu = useRef<HTMLDivElement>(null)
  const review = useRef<HTMLElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [workbook, setWorkbook] = useState<Workbook | null>(null)
  const [year, setYear] = useState<number>()
  const [loading, setLoading] = useState<'restore' | 'file' | 'year' | null>('restore')
  const busy = loading !== null
  const restoring = loading === 'restore'
  const openingWorkbook = restoring || loading === 'file'
  const [exporting, setExporting] = useState<ExcelExport | null>(null)
  const workbookActionsLocked = busy || exporting !== null
  const [exportError, setExportError] = useState<{ file: File; draft: DraftSchedule | null; message: string } | null>(null)
  const [storageError, setStorageError] = useState('')
  const currentSession = useRef<{ file: File; workbook: Workbook } | null>(null)
  const workbookYears = useRef(new Map<number, Workbook>())
  const yearRequests = useRef(new Map<number, { controller: AbortController; result: Promise<Workbook> }>())
  const warmAfterPaint = useRef(false)
  const scheduleLabels = useRef(new Map<Workbook, ScheduleLabels>())
  const [selectedLabels, setSelectedLabels] = useState<DisplayedScheduleLabels & { order: Map<string, number> }>()
  const clearYearCache = useCallback(() => {
    for (const { controller } of yearRequests.current.values()) controller.abort()
    yearRequests.current.clear()
    workbookYears.current.clear()
    scheduleLabels.current.clear()
    warmAfterPaint.current = false
  }, [])
  const activeImport = useRef<AbortController | null>(null)
  const [loadingHeight, setLoadingHeight] = useState<number>()
  const [error, setError] = useState('')
  useEffect(() => {
    if (error && workbook) {
      window.scrollTo(0, 0)
    }
  }, [error, workbook])
  const [dragging, setDragging] = useState(false)
  const { view, page, visit } = useWorkspace(file)
  const managingWorkbook = !!workbook && view === 'Workbook'
  const [query, setQuery] = useState('')
  const [department, setDepartment] = useState('')
  const [institution, setInstitution] = useState('')
  const [posting, setPosting] = useState('')
  const [hideNonmatching, setHideNonmatching] = useState(false)
  const [level, setLevel] = useState('')
  const [sessionId, setSessionId] = useState(0)
  const [focusSource, setFocusSource] = useState<Source | null>(null)
  if (view !== 'Schedule' && focusSource) setFocusSource(null)
  const [historyResident, setHistoryResident] = useState({ query: '', visit: 0 })
  const [breakdownFilters, setBreakdownFilters] = useState<BreakdownFilters>({ year: 'R1', expanded: [] })
  const draftMemory = useDraftSchedule(workbook, busy, year)
  const { getSavedResult, getRemarks, getManual, restore: restoreDraft } = draftMemory
  const editedWorkbook = draftMemory.editedWorkbook
  const saveLabels = useCallback((result: Workbook, labels: ScheduleLabels) => {
    if (workbook && result === editedWorkbook && currentSession.current?.workbook === workbook) {
      if (result === workbook) scheduleLabels.current.set(result, labels)
      // Keep residents in place when a corrected posting gains or loses a catalogue match.
      setSelectedLabels(previous => ({ ...labels, workbook, revision: result,
        order: previous?.workbook === workbook && previous.signature === labels.signature
          ? previous.order : uploadedRowOrder(result, labels) }))
    }
  }, [editedWorkbook, workbook])
  const persistCurrent = useCallback(() => {
    const current = currentSession.current
    const record = current ? { version: 1 as const, ...current, fileName: current.file.name,
      lastModified: current.file.lastModified, remarks: getRemarks(), draft: getSavedResult(), manual: getManual() } : null
    void saveSession(record).then(() => setStorageError('')).catch(() => setStorageError('Browser save failed. The current page still works, but these changes may not survive a refresh.'))
  }, [getSavedResult, getRemarks, getManual])
  const draftState = draftMemory
  function discardSavedDraft() { setExportError(null); draftMemory.discard(); persistCurrent() }
  useEffect(() => {
    let cancelled = false
    void restoreSession().then((saved) => {
      if (cancelled || !saved) return
      currentSession.current = { file: saved.file, workbook: saved.workbook }
      workbookYears.current.set(saved.workbook.target_year, saved.workbook)
      warmAfterPaint.current = true
      setFile(saved.file); setWorkbook(saved.workbook); setYear(saved.workbook.target_year)
      restoreDraft(saved)
    }).catch((problem: unknown) => {
      if (!cancelled) setStorageError(problem instanceof Error ? problem.message : 'The saved workbook could not be restored.')
    }).finally(() => { if (!cancelled) setLoading(null) })
    return () => { cancelled = true }
  }, [restoreDraft])
  useEffect(() => () => { activeImport.current?.abort(); clearYearCache() }, [clearYearCache])
  useEffect(() => {
    if (!restoring && currentSession.current) persistCurrent()
  }, [file, workbook, draftMemory.savedResult, draftMemory.remarks, draftMemory.manual, restoring, persistCurrent])
  const hasDraft = isUsableDraft(draftState.draft)
  const exportController = useRef<AbortController | null>(null)
  useEffect(() => () => { exportController.current?.abort() }, [])
  async function downloadExcel(kind: ExcelExport) {
    if (!file || !workbook || busy || draftState.pending || exportController.current) return
    const latest = Math.max(...workbook.available_years.map(({ year }) => year))
    const saved = getSavedResult()
    if (saved?.pendingLoa) return
    const draft = saved?.year === latest && isUsableDraft(saved.data) ? saved.data : null
    const originalFile = file
    const controller = new AbortController()
    exportController.current = controller
    setExporting(kind); setExportError(null)
    const current = () => !controller.signal.aborted && currentSession.current?.file === originalFile && getSavedResult() === saved
    try {
      const reviews = readReviewStore(window.localStorage)
      if (reviews.error) throw new Error(reviews.error)
      if (kind === 'current') {
        if (matchesPosting && !currentResolution) throw new Error('Wait for posting labels to load before exporting a filtered schedule.')
        const postingFilter = matchesPosting && currentResolution
          ? { workbook: editedWorkbook ?? workbook, draft: draftState.draft, labels: currentResolution, matchesPosting, hide: hideNonmatching }
          : undefined
        const cached = workbookYears.current.get(latest)
        const prepared = cached ? null : await prepareYear(workbook, latest, reviews.store, controller.signal)
        const original = cached ?? prepared!.workbook
        const target = correctedWorkbook(original, getManual().corrections)
        const cachedLabels = scheduleLabels.current.get(original)
        const validLabels = cachedLabels?.signature === reviewSignature(reviews.store) ? cachedLabels.data : prepared?.labels
        const labels = (latest === workbook.target_year ? currentResolution : target === original && validLabels)
          || await evaluateHistory(target, reviews.store, controller.signal, 'schedule')
        if (!current()) return
        const { blob } = await exportCurrentWorkbook(originalFile, target, draft, labels, controller.signal, getRemarks(),
          filtered && workbook.target_sheet ? {
            sheet: workbook.target_sheet,
            rows: scheduleResidents.flatMap(({ source }) => source.row === undefined ? [] : [source.row]),
          } : undefined, postingFilter, getManual().corrections)
        if (current()) downloadWorkbook(blob, originalFile.name, latest, draft ? 'Draft' : 'Current')
      } else {
        const year = latest + 1
        const blob = await prepareNextWorkbook(originalFile, year, reviews.store, draft, controller.signal, getRemarks(), getManual().corrections)
        if (current()) downloadWorkbook(blob, originalFile.name, year, 'Prepared')
      }
    } catch (problem) {
      if (current()) setExportError({ file: originalFile, draft, message: problem instanceof Error ? problem.message : 'Excel export failed. Retry.' })
    } finally {
      if (exportController.current === controller) { exportController.current = null; setExporting(null) }
    }
  }
  const [requestSelection, setRequestSelection] = useState<{ draft: DraftSchedule; status: RequestStatus | null } | null>(null)
  const requestBaseline = draftBaseline(draftState.savedResult)
  const requestFilter = hasDraft && requestSelection?.draft === requestBaseline ? requestSelection.status : null

  const residentLevel = (resident: Resident) => draftResidentYear(resident, draftState.draft)
  const levels = [...new Set(workbook?.residents.map(residentLevel).filter(Boolean))].sort()
  const selectedLevel = levels.includes(level) ? level : ''
  const rawReviews = useSyncExternalStore(subscribeToReviews, reviewSnapshot)
  const savedReviews = useMemo(() => readScheduleReviews(rawReviews), [rawReviews])
  const { display: resolution, current: currentResolution } = scheduleLabelState(busy || savedReviews.error ? undefined : selectedLabels,
    workbook, editedWorkbook, savedReviews.signature)
  const choices = useMemo(() => scheduleChoices(workbook?.postings, institution, posting, department), [workbook, institution, posting, department])
  const { matchesPosting } = choices
  if (!matchesPosting && hideNonmatching) setHideNonmatching(false)
  const filtered = !!(query || selectedLevel || requestFilter || matchesPosting)
  const assigned = filterAssignedResidents(editedWorkbook?.residents ?? [], draftState.draft, resolution, matchesPosting)
  const matchingResidents = assigned.filter(resident =>
    (!selectedLevel || residentLevel(resident) === selectedLevel) && matchesResident(query, resident.name, resident.mcr))
  const scheduleResidents = filterRequestResidents(matchingResidents, draftState.draft, requestFilter)
  const order = resolution && selectedLabels?.order
  const displayedResidents = draftState.draft ? groupDraftResidents(scheduleResidents, draftState.draft, resolution?.entries)
    : order ? scheduleResidents.toSorted((a, b) => order.get(residentRowId(a.source))! - order.get(residentRowId(b.source))!) : scheduleResidents
  function clearLocationFilters() {
    setInstitution('')
    setDepartment('')
  }
  function clearFilters() {
    setQuery('')
    setLevel('')
    setRequestSelection(null)
    clearLocationFilters()
    setPosting('')
  }
  function clearScheduleSearch() {
    clearFilters()
    document.getElementById('resident-search')?.focus()
  }
  function selectRequestFilter(status: RequestStatus | null) {
    if (requestBaseline) setRequestSelection({ draft: requestBaseline, status })
  }
  function findInSchedule(source: Source) {
    const resident = workbook?.residents.find((person) => sameSource(person.source, source))
    if (!resident) return
    if (!matchesResident(query, resident.name, resident.mcr)) setQuery('')
    if (selectedLevel && residentLevel(resident) !== selectedLevel) setLevel('')
    if (requestFilter && !requestSummary(resident, draftState.draft).counts[requestFilter]) setRequestSelection(null)
    if (!assigned.some(person => sameSource(person.source, resident.source))) {
      clearLocationFilters()
      setPosting('')
    }
    setFocusSource({ ...source })
    if (view !== 'Schedule') visit('Schedule', true)
  }

  const prepareCachedYear = useCallback((session: { file: File; workbook: Workbook }, nextYear: number) => {
    const cached = workbookYears.current.get(nextYear)
    if (cached) return Promise.resolve(cached)
    const pending = yearRequests.current.get(nextYear)
    if (pending) return pending.result
    const controller = new AbortController()
    const raw = reviewSnapshot()
    const reviews = readScheduleReviews(raw)
    const result = prepareYear(session.workbook, nextYear, reviews.store, controller.signal).then(({ workbook, labels }) => {
      controller.signal.throwIfAborted()
      workbookYears.current.set(nextYear, workbook)
      if (!reviews.error && reviewSnapshot() === raw) {
        scheduleLabels.current.set(workbook, { signature: reviews.signature, data: labels })
      }
      return workbook
    }).finally(() => {
      if (yearRequests.current.get(nextYear)?.controller === controller) yearRequests.current.delete(nextYear)
    })
    yearRequests.current.set(nextYear, { controller, result })
    return result
  }, [])

  const warmPreviousYear = useCallback((result: Workbook, labelsReady: boolean) => {
    const session = currentSession.current
    let cancelWarm: (() => void) | undefined
    if (labelsReady && warmAfterPaint.current && !activeImport.current && session?.workbook === result) {
      const warm = () => {
        if (!warmAfterPaint.current || activeImport.current || currentSession.current !== session) return
        warmAfterPaint.current = false
        const previous = result.available_years.reduce((year, item) =>
          item.year < result.target_year && (year === undefined || item.year > year) ? item.year : year, undefined as number | undefined)
        if (previous !== undefined && result.annual_sheets?.length) {
          void prepareCachedYear(session, previous).catch(() => {})
        }
      }
      if (typeof window.requestIdleCallback === 'function') {
        const idle = window.requestIdleCallback(warm, { timeout: 150 })
        cancelWarm = () => window.cancelIdleCallback(idle)
      } else {
        const timer = window.setTimeout(warm, 50)
        cancelWarm = () => window.clearTimeout(timer)
      }
    }
    return cancelWarm
  }, [prepareCachedYear])

  function selectWorkbook(nextFile: File, result: Workbook) {
    setBreakdownFilters({ year: 'R1', expanded: [] })
    currentSession.current = { file: nextFile, workbook: result }
    workbookYears.current.set(result.target_year, result)
    const labels = scheduleLabels.current.get(result)
    setSelectedLabels(labels && { ...labels, workbook: result, revision: result, order: uploadedRowOrder(result, labels) })
    setWorkbook(result); setFile(nextFile); setYear(result.target_year)
  }
  async function load(nextFile: File, nextYear?: number) {
    if (activeImport.current) return
    const controller = new AbortController()
    activeImport.current = controller
    if (nextYear === undefined) window.scrollTo(0, 0)
    else setLoadingHeight(review.current?.getBoundingClientRect().height)
    setLoading(nextYear === undefined ? 'file' : 'year'); setError(''); setFocusSource(null)
    try {
      const session = currentSession.current
      const result = nextYear !== undefined && session?.file === nextFile && session.workbook.annual_sheets?.length
        ? await prepareCachedYear(session, nextYear)
        : await importWorkbook(nextFile, nextYear, controller.signal)
      if (controller.signal.aborted) return
      if (nextYear === undefined) {
        clearYearCache()
        warmAfterPaint.current = true
        draftMemory.discard('', result.remarks ?? {})
        setSessionId(id => id + 1)
        clearFilters(); setHistoryResident({ query: '', visit: 0 })
        if (session || view === 'Workbook') visit('Schedule')
        if (managingWorkbook) page.current?.focus({ preventScroll: true })
      }
      delete result.remarks
      selectWorkbook(nextFile, result)
    } catch (problem: unknown) {
      if (controller.signal.aborted) return
      setYear(workbook?.target_year ?? year)
      setError(problem instanceof Error ? problem.message : 'Workbook import failed. Please try again.')
    } finally {
      if (activeImport.current === controller) activeImport.current = null
      if (!controller.signal.aborted) setLoading(null)
    }
  }
  function choose(files: File[]) {
    if (workbookActionsLocked || !files.length) return
    const problem = workbookError(files)
    if (problem) { setError(problem); return }
    void load(files[0])
  }
  function selectYear(nextYear: number) {
    if (!file || activeImport.current || busy) return
    warmAfterPaint.current = false
    const cached = currentSession.current?.file === file ? workbookYears.current.get(nextYear) : undefined
    if (cached) {
      setError(''); setFocusSource(null)
      selectWorkbook(file, cached)
    } else {
      setYear(nextYear); void load(file, nextYear)
    }
  }
  function removeWorkbook() {
    if (workbookActionsLocked) return
    removeDialog.current?.close()
    currentSession.current = null
    clearYearCache()
    setSelectedLabels(undefined)
    discardSavedDraft()
    setFile(null); setWorkbook(null); setYear(undefined); setError(''); clearFilters()
    visit('Schedule')
    requestAnimationFrame(() => browse.current?.focus())
  }
  const years = [...new Set(workbook?.available_years.map((item) => item.year) || [])].sort((a, b) => b - a)
  const issueCount = workbook && !openingWorkbook ? importIssueCount(workbook) : 0
  const issueLabel = `${issueCount} import ${issueCount === 1 ? 'issue' : 'issues'}`
  function visitFromMenu(destination: View) {
    workbookMenu.current?.hidePopover()
    visit(destination, true)
    page.current?.focus({ preventScroll: true })
  }
  function visitSchedule() {
    visit('Schedule')
    page.current?.focus({ preventScroll: true })
  }
  const fileSize = file && (file.size < 1024 * 1024 ? `${Math.max(1, Math.round(file.size / 1024))} KB` : `${(file.size / (1024 * 1024)).toFixed(1)} MB`)
  const workspace = !!workbook || openingWorkbook
  const brand = <><img src="/paper-stack.svg" alt="" className="h-9 w-10" /><span>Residency scheduler</span></>
  const emptyState = <div className="schedule-empty">
    {!workbook?.residents.length ? <p>No resident rows were found for this planning year.</p>
      : !assigned.length ? <>
        <strong>No assignments found</strong>
        <p>No residents are assigned to {posting || 'a posting'}{department && ` in ${department}`}{institution && ` at ${institution}`} from Jul {workbook.target_year} to Jun {workbook.target_year + 1}.</p>
      </> : <>
        <strong>No residents match these filters</strong>
        <p>Try a different resident name or residency year{requestFilter && ', or change the request outcome'}.</p>
      </>}
    {filtered && <button type="button" className="button button-secondary" onClick={clearScheduleSearch}>Clear filters</button>}
  </div>
  const scheduleFilters = <>
    <label>Residency year<select value={openingWorkbook ? '' : selectedLevel} disabled={busy} onChange={event => setLevel(event.target.value)}>
      <option value="">All years</option>
      {!openingWorkbook && levels.map(item => <option key={item}>{item}</option>)}
    </select></label>
    <label>Institution<select value={openingWorkbook ? '' : institution} disabled={busy || posting === leaveFilter} onChange={event => setInstitution(event.target.value)}>
      <option value="">{posting === leaveFilter ? 'Not applicable' : 'All institutions'}</option>
      {!openingWorkbook && choices.institutions.map(item => <option key={item}>{item}</option>)}
    </select></label>
    <label className="schedule-posting">Department<select value={openingWorkbook ? '' : department} disabled={busy || !choices.departments.length} onChange={event => setDepartment(event.target.value)}>
      <option value="">{posting === leaveFilter ? 'Not applicable' : choices.departments.length ? 'All departments' : 'No departments recorded'}</option>
      {!openingWorkbook && choices.departments.map(item => <option key={item}>{item}</option>)}
    </select></label>
    <label className="schedule-posting">Posting<select value={openingWorkbook ? '' : posting} disabled={busy} onChange={event => {
      setPosting(event.target.value)
      if (event.target.value === leaveFilter) clearLocationFilters()
    }}>
      <option value="">All postings</option>
      {!openingWorkbook && choices.postings.map(item => <option key={item}>{item}</option>)}
    </select></label>
    {!openingWorkbook && <RequestOutcomeFilter draft={draftState.draft} selected={requestFilter} onChange={selectRequestFilter} disabled={busy} />}
    {matchesPosting && !openingWorkbook && <label className="flex min-h-10 cursor-pointer items-center gap-2 text-primary pointer-coarse:min-h-11">
      <input type="checkbox" className="size-4 cursor-pointer accent-primary outline-offset-4" disabled={busy || !!exporting}
        checked={hideNonmatching} onChange={event => setHideNonmatching(event.target.checked)} />
      Hide other postings
    </label>}
  </>
  const filters = <div className="search-toolbar schedule-filters">
      <SearchField id="resident-search" label="Search residents" placeholder="Name or MCR" value={openingWorkbook ? '' : query} disabled={busy} onChange={setQuery} />
      <div className="wide-filters">{scheduleFilters}</div>
      <button className="button button-secondary filter-toggle" popoverTarget="mobile-filters">
        {!openingWorkbook && (selectedLevel || requestFilter || matchesPosting) ? 'Filters active' : 'Filters'}
      </button>
      <div id="mobile-filters" popover="auto">
        {scheduleFilters}
        <button className="button" popoverTarget="mobile-filters" popoverTargetAction="hide">Done</button>
      </div>
      <div className="resident-count" role="status">
        {filtered && !openingWorkbook && <>
          {scheduleResidents.length > 0 && <button type="button" className="clear-filters" onClick={clearScheduleSearch}>Clear filters</button>}
          {scheduleResidents.length} of{' '}
        </>}
        {openingWorkbook || !workbook ? <span className="skeleton w-20" />
          : <>{workbook.residents.length} {workbook.residents.length === 1 ? 'resident' : 'residents'}</>}
      </div>
    </div>
  return <>
    <a href="#main" className="skip-link">Skip to workspace</a>
    <header inert={openingWorkbook} className={workspace ? 'site-header workspace-header' : 'site-header'}>
      <WorkspaceLink view="Schedule" visit={visitSchedule} className="brand" aria-label="PSY Residency Scheduler home">{brand}</WorkspaceLink>
      {workspace &&
        <div className="workspace-controls">
          <GlassNavigation current={openingWorkbook ? 'Schedule' : view} visit={visit} />
        </div>}
      {!workspace && onLogout && <button type="button" className="button button-secondary min-h-11" disabled={!!exporting} onClick={onLogout}>Sign out</button>}
      {workspace && <>
        <button type="button" className="button button-secondary workbook-trigger" aria-label={issueCount ? `Workspace, ${issueLabel}` : 'Workspace'} popoverTarget="workbook-menu">
          <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.3" fill="none" aria-hidden="true"><rect x="2" y="1.5" width="12" height="13" rx="2"/><path d="M2 6h12M2 10h12M6 6v8"/></svg>
          <span>Workspace</span>
          <IssueBadge count={issueCount} />
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
        </button>
        <div id="workbook-menu" ref={workbookMenu} popover="auto" className="workspace-panel">
          {workbook && <>
            <WorkspaceLink view="Workbook" visit={visitFromMenu} aria-current={managingWorkbook ? 'page' : undefined}>Manage workbook</WorkspaceLink>
            <WorkspaceLink view="Issues" visit={visitFromMenu} aria-current={view === 'Issues' ? 'page' : undefined}>
              Import issues <IssueBadge count={issueCount} />
            </WorkspaceLink>
          </>}
          {onLogout && <button type="button" disabled={!!exporting} onClick={onLogout}>Sign out</button>}
        </div>
      </>}
    </header>
    <main id="main" ref={page} className={workspace && !managingWorkbook ? 'workspace-main' : 'site-main workbook-entry'} aria-label={managingWorkbook ? 'Manage workbook' : openingWorkbook ? 'Schedule' : workbook ? view : undefined} tabIndex={-1}>
      {(!workspace || managingWorkbook) && <section className="workspace-panel" aria-labelledby="import-title" aria-busy={busy}>
        <div className={`workbook-chooser ${dragging ? 'is-dragging' : ''}`}
          onDragOver={event => { event.preventDefault(); if (!workbookActionsLocked) setDragging(true) }}
          onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false) }}
          onDrop={event => { event.preventDefault(); setDragging(false); choose(Array.from(event.dataTransfer.files)) }}>
          <h1 id="import-title" className="year-range">{managingWorkbook ? 'Manage workbook' : 'Import workbook'}</h1>
          {file && workbook && <div className="upload-copy">
            <h2 className="filename">{file.name}</h2>
            <p>{fileSize} · Imported for {workbook.target_year}–{workbook.target_year + 1}</p>
          </div>}
          <div className="upload-actions">
            <input ref={input} type="file" accept=".xlsx" hidden disabled={workbookActionsLocked} aria-label="Programme workbook" onChange={event => {
              choose(Array.from(event.currentTarget.files ?? []))
              event.currentTarget.value = ''
            }} />
            <button ref={browse} className={`button${file ? ' button-secondary' : ''}`} type="button" disabled={workbookActionsLocked}
              aria-describedby={file ? error ? 'import-error' : undefined : error ? 'import-guidance import-error' : 'import-guidance'}
              onClick={() => input.current?.click()}>{file ? 'Replace workbook' : 'Choose workbook'}</button>
            {file && <button className="workbook-remove" type="button" disabled={workbookActionsLocked} aria-haspopup="dialog" onClick={event => {
              event.currentTarget.focus()
              removeDialog.current?.showModal()
            }}>Remove</button>}
          </div>
          {managingWorkbook && <WorkspaceLink view="Schedule" visit={visitSchedule} className="workbook-schedule-link">View schedule</WorkspaceLink>}
          {!workspace && <p id="import-guidance">Or drop an .xlsx file here · Up to 10 MB</p>}
        </div>
      </section>}
      {managingWorkbook && <dialog ref={removeDialog} className="draft-block-editor" aria-labelledby="remove-workbook-title" aria-describedby="remove-workbook-description" {...removeBackdrop}>
        <h3 id="remove-workbook-title">Remove workbook?</h3>
        <p id="remove-workbook-description" className="mt-3">This clears the workbook and its draft. Saved history review decisions will be kept.</p>
        <form method="dialog"><footer className="gap-2">
          <button className="button button-secondary">Cancel</button>
          <button className="button workbook-remove-confirm" type="button" disabled={workbookActionsLocked} onClick={removeWorkbook}>Remove workbook</button>
        </footer></form>
      </dialog>}
      <div className="import-feedback">
        <p role="status" className={openingWorkbook && !managingWorkbook ? 'sr-only' : 'whitespace-pre-wrap wrap-anywhere'}>{openingWorkbook ? managingWorkbook ? 'Importing workbook…' : 'Loading schedule' : draftMemory.notice}</p>
        <span className="sr-only" role="status">{file && !busy && !error && `Loaded ${file.name}, ${fileSize}.${issueCount ? ` ${issueLabel}.` : ''}`}</span>
        {storageError && <p role="status" className="error-message">{storageError}</p>}
        {error && <p id="import-error" role="alert" className="error-message">{error}{file && ` Still using ${file.name} (${fileSize}).`}</p>}
      </div>
      {(workbook || busy) && <section hidden={managingWorkbook} ref={review} key={sessionId} className={!openingWorkbook && view === 'Issues' ? 'issues-page' : undefined} style={{ minHeight: loading === 'year' ? loadingHeight : undefined }} aria-label="Workbook review" aria-busy={busy}>
        {workbook && !openingWorkbook && !managingWorkbook && view !== 'Schedule' && view !== 'Issues' && <div className="schedule-toolbar">
          <div className="year-navigation">
            <h1 className="year-range">{primaryView(view) ?? view}</h1>
            {primaryView(view) === 'Residents' && <nav className="resident-views" aria-label="Resident views">
              <WorkspaceLink view="Residents" visit={visit} aria-current={view === 'Residents' ? 'page' : undefined}>Directory</WorkspaceLink>
              <WorkspaceLink view="History review" visit={visit} aria-current={view === 'History review' ? 'page' : undefined}>History review</WorkspaceLink>
            </nav>}
          </div>
          <span className="muted">{view === 'History review' ? 'All planning years' : `Jul ${year} – Jun ${(year ?? workbook.target_year) + 1}`}</span>
        </div>}
        {openingWorkbook ? <>
          <div className="schedule-toolbar" inert>
            <PlanningYear />
            <LoadingDraftActions state={draftState} />
          </div>
          <div className="workspace-panel schedule-panel" inert>{filters}<Skeleton /></div>
        </> : workbook && view === 'Schedule' ? <Schedule residents={displayedResidents} workbook={editedWorkbook ?? workbook} originalWorkbook={workbook} year={year ?? workbook.target_year} years={years}
          onYearChange={selectYear} draftState={draftState} breakdownFilters={{ filters: breakdownFilters, onChange: setBreakdownFilters }}
          onReady={warmPreviousYear} importLoading={busy} exporting={exporting}
          savedReviews={savedReviews} resolution={resolution} labelsCurrent={!!currentResolution} onLabels={saveLabels}
          focusSource={focusSource} exportError={exportError && exportError.file === file && exportError.draft === (draftState.savedResult?.data ?? null) ? exportError.message : undefined}
          onExport={(kind) => void downloadExcel(kind)} onDiscard={discardSavedDraft} onFind={findInSchedule}
          exportSummary={filtered ? `Showing ${scheduleResidents.length} of ${workbook.residents.length} ${workbook.residents.length === 1 ? 'resident' : 'residents'}`
            + (hideNonmatching ? ' · Matching postings only' : scheduleResidents.length < workbook.residents.length ? '. Other rows are hidden.' : '') : undefined}
          hideNonmatching={hideNonmatching}
          filters={filters} matchesPosting={matchesPosting} emptyState={emptyState}
        /> : busy && <><span className="sr-only" role="status">Loading workbook data</span><Skeleton /></>}
        {workbook && views.filter(item => item !== 'Schedule' && item !== 'Workbook').map(item =>
          <ReviewPage key={item} active={!busy && view === item} directory={item === 'Residents'}>
            <Review workbook={editedWorkbook ?? workbook} view={item} onFind={findInSchedule}
              yearPicker={<label>Planning year<select value={year ?? ''} disabled={busy} onChange={event => selectYear(Number(event.target.value))}>{years.map(value => <option key={value} value={value}>Jul {value} - Jun {value + 1}</option>)}</select></label>}
              onHistoryReview={resident => {
                setHistoryResident(current => ({ query: resident.mcr || resident.name || '', visit: current.visit + 1 }))
                visit('History review', true)
              }}
              historyResident={historyResident} draft={draftState.draft ?? draftState.manual.reviews[workbook.target_year] ?? null} />
          </ReviewPage>)}
      </section>}
    </main>
    {workbook && !busy && ['Residents', 'Requests', 'Postings'].includes(view) && <ScrollToTop key={view} />}
  </>
}
