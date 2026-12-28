import { apiFetch } from './auth.ts'
import { monthRanges } from './draft-schedule.ts'
import type { DraftChangeIssue, DraftEditOption, DraftInsertionSide, DraftSchedule } from './draft-schedule'
import type { DraftUndoEntry } from './draft-edit-history.ts'
import { monthLabel, postingRemarkKey, sameSource } from './workbook.ts'
import type { PostingRemarks, Resident, Source, Workbook } from './workbook'

export type ScheduleCorrection = { value: string | null; offering?: Source | null; custom?: boolean }
export type ScheduleCorrections = Record<string, Record<string, ScheduleCorrection>>
type ManualUndoSummary = Pick<DraftUndoEntry, 'name' | 'detail'>
type ManualUndoEntry = {
  corrections?: Record<string, ScheduleCorrection>; review?: DraftSchedule; remarks?: Record<string, string>; summary?: ManualUndoSummary
  change?: ManualChange | UploadedSwap; affected?: string[]; remarkChanges?: Record<string, string | null>; warnings?: DraftChangeIssue[]
  remarkMove?: Record<string, string>
}
export type ManualSchedule = { corrections: ScheduleCorrections; reviews: Record<number, DraftSchedule>; undo?: Record<number, ManualUndoEntry[]> }
export const emptyManualSchedule: ManualSchedule = { corrections: {}, reviews: {} }

export function clearPostingMonths(months: string[], first: string, last: string, blankMonths: string[]) {
  return months.filter(month => month >= first && month <= last && !blankMonths.includes(month))
}

export function rangeRemarkEdit(first: string, last: string, original: string, moving: boolean,
  stored: (month: string) => string | undefined, drafts: Record<string, string>) {
  const carriesOriginal = moving && first < original && original <= last && !stored(first) && drafts[first] === undefined
    && (!!stored(original) || drafts[original] !== undefined)
  const month = carriesOriginal ? original : first
  const text = drafts[month] ?? stored(month) ?? ''
  const updates = Object.fromEntries(Object.entries(drafts)
    .filter(([date, value]) => value.trim() !== (stored(date) ?? ''))
    .map(([date, value]) => [date, value.trim()]))
  if (carriesOriginal) {
    updates[first] = text.trim()
    updates[original] = ''
  }
  return { month, text, updates }
}

export function clearManualUndoRemarks(manual: ManualSchedule, year: number): ManualSchedule {
  const entries = manual.undo?.[year]
  if (!entries?.length) return manual
  return { ...manual, undo: { ...manual.undo, [year]: entries.map(entry => ({ ...entry, remarks: undefined, remarkChanges: {} })) } }
}

function hasManualReplay(entry: ManualUndoEntry) {
  return !!(entry.change && entry.affected && entry.remarkChanges && entry.warnings)
}

function canUndoEarlierManualEdit(entries: ManualUndoEntry[], index: number) {
  const entry = entries[index]
  if (!entry || !hasManualReplay(entry)) return false
  const affected = new Set(entry.affected)
  return entries.slice(index + 1).every(later => hasManualReplay(later) && later.affected!.every(key => !affected.has(key)))
}

function checksCapacityOrRequests(issue: DraftChangeIssue) {
  return issue.code === 'capacity_overflow' || issue.code === 'resident_requests'
}

export function restoreManualRemarks(remarks: Record<string, string> | undefined, entry: Pick<ManualUndoEntry, 'remarks' | 'remarkChanges' | 'remarkMove'>) {
  if (entry.remarkMove) {
    const restored = { ...remarks }
    // Move live notes, including notes written after the swap, back to the original months.
    for (const [from, to] of Object.entries(entry.remarkMove)) {
      const text = remarks?.[from]
      if (text) restored[to] = text
      else delete restored[to]
    }
    return Object.keys(restored).length ? restored : undefined
  }
  if (!entry.remarkChanges) return entry.remarks
  if (!Object.keys(entry.remarkChanges).length) return remarks
  const restored = { ...remarks }
  for (const [key, after] of Object.entries(entry.remarkChanges)) {
    if ((remarks?.[key] ?? null) !== after) continue
    const previous = entry.remarks?.[key]
    if (previous === undefined) delete restored[key]
    else restored[key] = previous
  }
  return Object.keys(restored).length ? restored : undefined
}

export function manualRemarkChanges(before: Record<string, string> | undefined, after: Record<string, string>) {
  return Object.fromEntries([...new Set([...Object.keys(before ?? {}), ...Object.keys(after)])]
    .filter(key => before?.[key] !== after[key]).map(key => [key, after[key] ?? null]))
}

export function keepsManualWarnings(issues: DraftChangeIssue[], accepted: DraftChangeIssue[]) {
  return issues.filter(checksCapacityOrRequests).every(issue => accepted.some(prior =>
    issue.code === prior.code && issue.message === prior.message
    && issue.affected.every(cell => prior.affected.some(previous => cell.month === previous.month && sameSource(cell.source, previous.source)))))
}

function datesLabel(first: string, last: string) {
  return first === last ? monthLabel(first) : `${monthLabel(first)} – ${monthLabel(last)}`
}

export function manualUndoHistory(manual: ManualSchedule, workbook: Workbook): DraftUndoEntry[] {
  const entries = recoverManualUndo(manual, workbook).undo?.[workbook.target_year] ?? []
  return entries.map((entry, index) => ({
    ...(entry.summary ?? { name: 'Uploaded schedule', detail: 'Saved change ' + (index + 1) }),
    ...(index === entries.length - 1 || canUndoEarlierManualEdit(entries, index) ? { manualIndex: index }
      : entries.slice(index).some(entry => !hasManualReplay(entry)) ? { latestFirst: true } : {}),
  })).reverse()
}

export function recoverManualUndo(manual: ManualSchedule, workbook: Workbook, remarks: PostingRemarks = {}): ManualSchedule {
  const { target_year: year, target_sheet: sheet } = workbook
  const entries = manual.undo?.[year]
  if (!sheet || !entries?.some(entry => !entry.change)) return manual
  const recovered = entries.map((entry, index) => {
    if (entry.change || /^(Swap|Move|Restore posting) ·/.test(entry.summary?.detail ?? '')) return entry
    const next = entries[index + 1]
    const after = (next ? next.corrections : manual.corrections[sheet]) ?? {}
    const changed = Object.keys(after).filter(key => JSON.stringify(after[key]) !== JSON.stringify(entry.corrections?.[key])).sort()
    if (!changed.length) return entry
    const [row, first] = changed[0].split(':')
    const last = changed.at(-1)!.split(':')[1]
    const value = after[changed[0]]
    const range = workbook.months.filter(({ month }) => month >= first && month <= last)
    if (range.length !== changed.length || range.some(({ month }, i) => changed[i] !== `${row}:${month}`)
      || changed.some(key => JSON.stringify(after[key]) !== JSON.stringify(value))) return entry
    const resident = workbook.residents.find(person => person.source.sheet === sheet && person.source.row === Number(row))?.source
    if (!resident) return entry
    const base = { resident, start: first, through: last }
    const change: ManualChange = value.value === null ? { ...base, action: 'clear' }
      : value.value === 'LOA' ? { ...base, action: 'loa' }
      : value.offering ? { ...base, action: 'posting', offering: value.offering }
      : { ...base, action: 'custom', custom: value.value }
    const afterRemarks = (next ? next.remarks : remarks[sheet]) ?? {}
    const affected = changed
    const remarkChanges = Object.fromEntries(affected.filter(key => entry.remarks?.[key] !== afterRemarks[key])
      .map(key => [key, afterRemarks[key] ?? null]))
    const review = next ? next.review : manual.reviews[year]
    return { ...entry, change, affected, remarkChanges, warnings: review?.edit_warnings ?? [] }
  })
  return { ...manual, undo: { ...manual.undo, [year]: recovered } }
}

export function undoManualEdit(manual: ManualSchedule, year: number, sheet: string, remarks: PostingRemarks) {
  const history = manual.undo?.[year] ?? []
  const previous = history.at(-1)
  if (!previous) return null

  const corrected = { ...manual.corrections }
  const reviews = { ...manual.reviews }
  const restoredRemarks = { ...remarks }
  const undo = { ...manual.undo }
  delete corrected[sheet]
  delete reviews[year]
  delete restoredRemarks[sheet]
  delete undo[year]

  if (previous.corrections) corrected[sheet] = previous.corrections
  if (previous.review) reviews[year] = previous.review
  const sheetRemarks = restoreManualRemarks(remarks[sheet], previous)
  if (sheetRemarks) restoredRemarks[sheet] = sheetRemarks
  if (history.length > 1) undo[year] = history.slice(0, -1)
  return { manual: { corrections: corrected, reviews, undo }, remarks: restoredRemarks }
}

export function recordManualEdit(manual: ManualSchedule, workbook: Workbook, change: ManualChange | UploadedSwap,
  review: ManualReview, summary: ManualUndoSummary, before: Record<string, string> | undefined, after: Record<string, string>): ManualSchedule {
  const year = workbook.target_year
  const sheet = workbook.target_sheet!
  const first = change.action === 'swap' && change.other_start < change.start ? change.other_start : change.start
  const last = change.action === 'swap' && change.other_through > change.through ? change.other_through : change.through
  const remarkChanges = manualRemarkChanges(before, after)
  const dates = change.action === 'clear' && change.clear_months
    ? change.clear_months : workbook.months.filter(({ month }) => month >= first && month <= last).map(({ month }) => month)
  const affected = [...new Set([...dates.map(month => postingRemarkKey(change.resident, month)), ...Object.keys(remarkChanges)])]
  const remarkMove = review.positions && Object.fromEntries(review.positions.flatMap((from, index) => {
    const to = workbook.months[index].month
    return from === to ? [] : [[postingRemarkKey(change.resident, to), postingRemarkKey(change.resident, from)]]
  }))
  const entry = { corrections: manual.corrections[sheet], review: manual.reviews[year], remarks: before, remarkMove,
    summary, change, affected, remarkChanges, warnings: review.issues.filter(checksCapacityOrRequests) }
  return {
    ...applyManualReview(manual, year, sheet, change, review),
    undo: { ...manual.undo, [year]: [...(manual.undo?.[year] ?? []), entry] },
  }
}

function applyManualReview(manual: ManualSchedule, year: number, sheet: string, change: ManualChange | UploadedSwap, review: ManualReview) {
  const corrected = { ...manual.corrections[sheet] }
  for (const [month, cell] of Object.entries(review.changes ?? {})) corrected[postingRemarkKey(change.resident, month)] = cell
  return { ...manual, corrections: { ...manual.corrections, [sheet]: corrected }, reviews: { ...manual.reviews, [year]: review.draft! } }
}

export async function undoEarlierManualEdit(manual: ManualSchedule, year: number, sheet: string, index: number, remarks: PostingRemarks,
  replay: (base: ManualSchedule, change: ManualChange | UploadedSwap) => Promise<ManualReview>) {
  const entries = manual.undo?.[year] ?? []
  if (index < 0 || index >= entries.length - 1 || !canUndoEarlierManualEdit(entries, index)) return null
  const removed = entries[index]
  const previous = undoManualEdit({ ...manual, undo: { ...manual.undo, [year]: entries.slice(0, index + 1) } }, year, sheet, remarks)!
  let rebased: ManualSchedule = previous.manual
  const history = entries.slice(0, index)
  for (let later = index + 1; later < entries.length; later++) {
    const entry = entries[later]
    const change = entry.change!
    const checked = await replay(rebased, change)
    if (!checked.draft || checked.issues.some(issue => issue.severity === 'hard')) return null
    if (!keepsManualWarnings(checked.issues, entry.warnings!)) return null
    history.push({ ...entry, corrections: rebased.corrections[sheet], review: rebased.reviews[year], remarks: restoreManualRemarks(entry.remarks, removed) })
    rebased = applyManualReview(rebased, year, sheet, change, checked)
    const expected = later + 1 < entries.length ? entries[later + 1].corrections : manual.corrections[sheet]
    if (entry.affected!.some(key => JSON.stringify(rebased.corrections[sheet]?.[key]) !== JSON.stringify(expected?.[key]))) return null
  }
  return { manual: { ...rebased, undo: { ...rebased.undo, [year]: history } }, remarks: previous.remarks }
}

export type ManualChange = {
  resident: Source; start: string; through: string
  action: 'posting' | 'custom' | 'loa' | 'clear' | 'restore' | 'remarks'
  offering?: Source; custom?: string; clear_months?: string[]
}

export type UploadedSwap = Omit<ManualChange, 'action'> & { action: 'swap'; other_start: string; other_through: string; side?: DraftInsertionSide }

export type ManualReview = {
  signature?: string; draft: DraftSchedule | null; issues: DraftChangeIssue[]; options: DraftEditOption[]
  changes?: Record<string, ScheduleCorrection>; positions?: string[]
}

export function describeManualEdit(change: ManualChange | UploadedSwap, review: ManualReview, resident?: Resident): ManualUndoSummary {
  const name = resident?.name || resident?.mcr || 'Resident'
  if (change.action === 'swap') {
    const from = monthLabel(change.start), to = monthLabel(change.other_start)
    return { name, detail: change.side ? `Move · ${from} ${change.side} ${to}` : `Swap · ${from} ↔ ${to}` }
  }
  const label = change.action === 'loa' ? 'LOA' : change.action === 'clear' ? 'Clear posting'
    : change.action === 'restore' ? 'Restore posting' : review.changes?.[change.start]?.value || 'Posting edit'
  const dates = change.action === 'clear' && change.clear_months ? monthRanges(change.clear_months, datesLabel) : datesLabel(change.start, change.through)
  return { name, detail: `${label} · ${dates}` }
}

export async function reviewScheduleChange(workbook: Workbook, draft: DraftSchedule | null,
  change: ManualChange | UploadedSwap | null, signal: AbortSignal): Promise<ManualReview> {
  const response = await apiFetch('/api/schedule/review-change', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ workbook, draft, change }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || !Array.isArray(result?.issues) || !Array.isArray(result?.options)) {
    throw new Error(typeof result?.detail === 'string' ? result.detail : 'Could not check the schedule change. Try again.')
  }
  return result
}

export function correctedWorkbook(workbook: Workbook, corrections: ScheduleCorrections): Workbook {
  if (!Object.keys(corrections).length) return workbook
  function corrected(residents: Resident[], months: Workbook['months'], sheet: string | null) {
    const edits = sheet && corrections[sheet]
    if (!edits) return residents
    return residents.map(resident => {
      const postings = resident.postings.map(posting => {
        const correction = edits[postingRemarkKey(resident.source, posting.month)]
        if (!correction) return posting
        const column = months.find(month => month.month === posting.month)?.source.column
        return {
          ...posting, value: correction.value, catalogue_match: correction.value === posting.value ? posting.catalogue_match : undefined,
          status: correction.value === null ? 'blank' as const
            : correction.value === 'LOA' ? 'loa' as const : 'posting' as const,
          source: { sheet, row: resident.source.row!, column }, manual_offering: correction.offering, manual_custom: correction.custom,
        }
      })
      return { ...resident, postings }
    })
  }

  const correctedSheet = (sheet: NonNullable<Workbook['annual_sheets']>[number]) =>
    ({ ...sheet, residents: corrected(sheet.residents, sheet.months, sheet.sheet) })
  return {
    ...workbook,
    residents: corrected(workbook.residents, workbook.months, workbook.target_sheet),
    histories: workbook.histories.map(correctedSheet),
    annual_sheets: workbook.annual_sheets?.map(correctedSheet),
  }
}
