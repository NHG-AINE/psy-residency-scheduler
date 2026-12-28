import assert from 'node:assert/strict'
import test from 'node:test'
import { applyDraftLoa, movePostingRemarks, draftBaseline, draftBlockUndoTarget, draftUndoHistory, draftUndoPreview, prepareDraftEdit, undoDraftBlock, undoDraftEdit, undoMixedDraftStep, verifyDraftLoa } from '../src/lib/draft-edit-history.ts'
import { detachDraftRemarks, parseSession, sessionWriter } from '../src/lib/workbook-session.ts'
import { clearManualUndoRemarks, clearPostingMonths, describeManualEdit, manualUndoHistory, rangeRemarkEdit, recordManualEdit, recoverManualUndo, undoEarlierManualEdit, undoManualEdit } from '../src/lib/manual-schedule.ts'
import type { ManualReview } from '../src/lib/manual-schedule.ts'
import type { WorkbookSession } from '../src/lib/workbook-session.ts'
import type { DraftChange, DraftChangeIssue, DraftSchedule } from '../src/lib/draft-schedule.ts'
import { draftPostings, filterRequestResidents, requestTotals, settleDraftAttempt, validateDraftChange } from '../src/lib/draft-schedule.ts'
import type { Resident } from '../src/lib/workbook.ts'
import { reviewSignature } from '../src/lib/history-review.ts'
import type { ReviewStore } from '../src/lib/history-review.ts'

function session(): WorkbookSession {
  return { version: 1, file: new File(['workbook bytes'], 'test.xlsx', { lastModified: 123 }), fileName: 'test.xlsx', lastModified: 123,
    workbook: { target_year: 2026, available_years: [{ year: 2026, sheet: 'Old' }, { year: 2027, sheet: 'Latest' }], target_sheet: 'Old',
      months: [], residents: [], histories: [], requests: [], warnings: [], postings: { core: [], rows: [] } },
    draft: { year: 2027, elapsedSeconds: 121, reviewSignature: '[]', data: {
      status: 'feasible', cutoff: '2027-06', residents: [], blockers: [],
      optimisation_stages: [{ priority: 'initial_feasibility', status: 'feasible', wall_time_seconds: .25 }],
    } } }
}

test('restores original file bytes, successful historical year and hidden completed latest draft/timing', async () => {
  const saved = session()
  const restored = parseSession({ ...saved, file: new Blob([await saved.file.arrayBuffer()]) })!
  assert.equal(restored.file.name, 'test.xlsx')
  assert.equal(restored.file.lastModified, 123)
  assert.equal(await restored.file.text(), 'workbook bytes')
  assert.equal(restored.workbook.target_year, 2026)
  assert.deepEqual(restored.draft, saved.draft)
  assert.equal(parseSession(undefined), null)
  for (const value of [{ ...saved, version: 2 }, { ...saved, workbook: null },
    { ...saved, draft: { ...saved.draft, year: 2026 } }, { ...saved, draft: { ...saved.draft, data: { status: 'unknown' } } }]) {
    assert.throws(() => parseSession(value), /saved|Saved/)
  }
})

test('queued saves cannot resurrect a removed session and in-flight saves precede draft discard', async () => {
  let stored: WorkbookSession | null = null
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const writer = sessionWriter(async (value) => { if (value?.draft) await gate; stored = value })
  const stale = writer(session())
  const remove = writer(null)
  release()
  await Promise.all([stale, remove])
  assert.equal(stored, null)
  let start!: () => void
  const started = new Promise<void>((resolve) => { start = resolve })
  let finish!: () => void
  const pending = new Promise<void>((resolve) => { finish = resolve })
  const inFlight = sessionWriter(async (value) => { if (value?.draft) { start(); await pending } stored = value })
  const completed = inFlight(session())
  await started
  const discarded = inFlight({ ...session(), draft: null })
  finish()
  await Promise.all([completed, discarded])
  assert.equal((stored as WorkbookSession | null)?.draft, null)
  let fail = true
  const recovery = sessionWriter(async (value) => { if (fail) throw new Error('storage disabled'); stored = value })
  await assert.rejects(recovery(session()), /disabled/)
  fail = false
  await recovery(null)
  assert.equal(stored, null)
})

test('restores and consumes uploaded undo only for the selected year, including its posting remarks', () => {
  const saved = session()
  const oldReview: DraftSchedule = { status: 'edited', cutoff: '2026-06', residents: [], blockers: [] }
  const newReview = { ...oldReview, cutoff: '2027-06' }
  const before = { '2:2026-07': { value: 'Clinic' } }
  const after = { '2:2026-07': { value: 'LOA' } }
  const latest = { '2:2027-07': { value: 'Neurology' } }
  const source = { sheet: 'Old', row: 2 }
  const summary = describeManualEdit({ resident: source, action: 'loa', start: '2026-07', through: '2026-07' },
    { draft: oldReview, issues: [], options: [] }, { source, name: 'Resident A' } as Resident)
  saved.manual = {
    corrections: { Old: after, Latest: latest }, reviews: { 2026: oldReview, 2027: newReview },
    undo: { 2026: [{}, { corrections: before, review: oldReview, remarks: { '2:2026-07': 'Clinic note' }, summary }], 2027: [{}] },
  }
  saved.remarks = { Old: { '2:2026-07': 'Leave note' }, Latest: { '2:2027-07': 'Keep this note' } }
  const restored = parseSession(structuredClone(saved))!
  assert.deepEqual(manualUndoHistory(restored.manual!, restored.workbook), [
    { name: 'Resident A', detail: 'LOA · Jul 26', manualIndex: 1 },
    { name: 'Uploaded schedule', detail: 'Saved change 1', latestFirst: true },
  ])
  const first = undoManualEdit(restored.manual!, 2026, 'Old', restored.remarks!)!
  assert.deepEqual(first.manual.corrections, { Old: before, Latest: latest })
  assert.deepEqual(first.manual.undo, { 2026: [{}], 2027: [{}] })
  assert.deepEqual(first.remarks, { Old: { '2:2026-07': 'Clinic note' }, Latest: { '2:2027-07': 'Keep this note' } })

  const reopened = parseSession(structuredClone({ ...saved, ...first }))!
  const second = undoManualEdit(reopened.manual!, 2026, 'Old', reopened.remarks!)!
  assert.deepEqual(second.manual, { corrections: { Latest: latest }, reviews: { 2027: newReview }, undo: { 2027: [{}] } })
  assert.deepEqual(second.remarks, { Latest: { '2:2027-07': 'Keep this note' } })
  assert.equal(undoManualEdit(second.manual, 2026, 'Old', second.remarks), null)
  assert.equal(parseSession(structuredClone(session()))!.manual, undefined)
})

test('expanding or shifting a range respects distinct notes and does not copy an excluded note', () => {
  const [jul, aug, sep, oct] = ['2027-07', '2027-08', '2027-09', '2027-10']
  const notes = { [jul]: 'Earlier note', [sep]: 'Original note' }
  const stored = (month: string) => notes[month]
  const renamed = { [sep]: 'Edited original note' }
  assert.deepEqual(rangeRemarkEdit(jul, oct, sep, true, stored, renamed),
    { month: jul, text: 'Earlier note', updates: renamed })
  assert.deepEqual(rangeRemarkEdit(aug, oct, sep, true, stored, renamed),
    { month: sep, text: 'Edited original note', updates: { [aug]: 'Edited original note', [sep]: '' } })
  assert.deepEqual(rangeRemarkEdit(oct, oct, sep, true, stored, {}), { month: oct, text: '', updates: {} })
  const typed = { ...renamed, [aug]: 'New start note' }
  assert.deepEqual(rangeRemarkEdit(aug, oct, sep, false, stored, typed),
    { month: aug, text: 'New start note', updates: typed })
})

test('generation clears only the regenerated year’s remark snapshots and later Undo cannot resurrect them', () => {
  const manual = { corrections: {}, reviews: {}, undo: {
    2026: [{ remarks: { '2:2026-07': 'Earlier note' } }],
    2027: [{ remarks: { '2:2027-07': 'Cleared note' }, remarkChanges: { '2:2027-07': null } }],
  } }
  const cleared = clearManualUndoRemarks(manual, 2027)
  const restored = undoManualEdit(cleared, 2027, 'Latest', { Old: { '2:2026-07': 'Earlier note' } })!
  assert.deepEqual(restored.remarks, { Old: { '2:2026-07': 'Earlier note' } })
  assert.deepEqual(restored.manual.undo?.[2026], manual.undo[2026])
})

test('undoing a reopened uploaded swap moves a newly added posting remark back', () => {
  const saved = session()
  const source = { sheet: 'Old', row: 2 }
  const first = '2026-07', second = '2026-08'
  saved.workbook.months = [first, second].map(month => ({ month, source, date_range_text: null }))
  saved.manual = recordManualEdit({ corrections: {}, reviews: {} }, saved.workbook,
    { action: 'swap', resident: source, start: first, through: first, other_start: second, other_through: second },
    { draft: { status: 'edited', cutoff: '2026-06', residents: [], blockers: [] }, options: [], issues: [], positions: [second, first] },
    { name: 'Resident A', detail: 'Swap' }, {}, {})
  const reopened = parseSession(structuredClone({ ...saved, remarks: { Old: { [`2:${second}`]: 'New note on moved posting' } } }))!
  const restored = undoManualEdit(reopened.manual!, 2026, 'Old', reopened.remarks!)!
  assert.deepEqual(restored.remarks, { Old: { [`2:${first}`]: 'New note on moved posting' } })
})

test('selective undo preserves a later independent edit that appended a skipped resident', async () => {
  const other = { sheet: 'Latest', row: 3 }
  const { saved } = draftHistoryFixture(other)
  const [first, skipped] = saved.draft!.data.residents
  const original = { ...saved.draft!.data, residents: [first] }
  const cleared = { ...original, status: 'edited' as const, manual_edits: true, residents: [{ ...first,
    months: first.months.map(month => month.month === july ? { month: july, status: 'blank' as const, label: null, manual: true } : month) }] }
  const appended = { ...skipped, months: skipped.months.map(month => month.month === august
    ? { month: august, status: 'blank' as const, label: null, manual: true } : month) }
  saved.draft = { ...saved.draft!, data: { ...cleared, residents: [...cleared.residents, appended] }, undo: [original, cleared], undoChanges: [null, null],
    undoRemarks: { 0: { sheet: 'Latest', remarks: {} }, 1: { sheet: 'Latest', remarks: {} } } }
  const reopened = parseSession(structuredClone(saved))!.draft!
  assert.equal(draftUndoHistory(reopened)[1].manualIndex, 0)
  const restored = await undoMixedDraftStep(reopened, 0, {}, async (base, change) => {
    assert.deepEqual(change, { action: 'clear', resident: other, start: august, through: august })
    return { draft: { ...base, status: 'edited', manual_edits: true, residents: [...base.residents, appended] }, issues: [] }
  })
  assert.deepEqual(restored?.saved.data.residents, [first, appended])
  assert.deepEqual(undoDraftEdit(restored!.saved)?.data, original)
})

test('selective undo keeps independent clears within one generated posting block', async () => {
  const { saved } = draftHistoryFixture()
  const original = saved.draft!.data
  const posting = original.residents[0].months[0]
  const dates = [july, august, september, october]
  const withMonths = (months: DraftMonth[]): DraftSchedule => ({ ...original, status: 'edited', manual_edits: true,
    residents: [{ ...original.residents[0], months }] })
  const full = dates.map(month => ({ ...posting, month, block_start: july }))
  const blank = (month: string): DraftMonth => ({ month, status: 'blank', label: null, manual: true })
  const before = withMonths(full)
  const first = withMonths([blank(july), ...full.slice(1).map(month => ({ ...month, block_start: august }))])
  const second = withMonths([blank(july), blank(august), ...full.slice(2).map(month => ({ ...month, block_start: september }))])
  const retained = withMonths([full[0], blank(august), ...second.residents[0].months.slice(2)])
  const draft = { ...saved.draft!, data: second, undo: [before, first], undoChanges: [null, null],
    undoRemarks: { 0: { sheet: 'Latest', remarks: {} }, 1: { sheet: 'Latest', remarks: {} } } }
  assert.equal(draftUndoHistory(draft)[1].manualIndex, 0)
  const result = await undoMixedDraftStep(draft, 0, {}, async (base, change) => {
    assert.equal(base, before)
    assert.deepEqual(change, { action: 'clear', resident, start: august, through: august })
    return { draft: retained, issues: [] }
  })
  assert.deepEqual(result?.saved.data, retained)
  assert.deepEqual(undoDraftEdit(result!.saved)?.data, before)

  const overlap = { ...draft, undoRemarks: { ...draft.undoRemarks,
    1: { ...draft.undoRemarks[1], change: { action: 'clear' as const, resident, start: july, through: august } } } }
  assert.equal(draftUndoHistory(overlap)[1].manualIndex, undefined)
  assert.equal(await undoMixedDraftStep(overlap, 0, {}, withoutReplay), null)

  const hole = withMonths([full[0], blank(august), ...full.slice(2).map(month => ({ ...month, block_start: september }))])
  const clearMonths = clearPostingMonths(dates, july, september, [august])
  assert.deepEqual(clearPostingMonths(dates, july, september, [july]), [august, september])
  assert.deepEqual(clearPostingMonths(dates, july, september, [july, august, september]), [])
  assert.deepEqual(clearMonths, [july, september])
  const laterClear = { action: 'clear' as const, resident, start: july, through: september, clear_months: clearMonths }
  const cleared = withMonths([blank(july), blank(august), blank(september), { ...full[3], block_start: october }])
  const masked = { ...draft, data: cleared, undo: [before, hole], undoRemarks: { ...draft.undoRemarks,
    1: { ...draft.undoRemarks[1], change: laterClear } } }
  assert.equal(draftUndoHistory(masked)[1].manualIndex, 0)
  const replayed = withMonths([blank(july), { ...full[1], block_start: august }, blank(september), cleared.residents[0].months[3]])
  const kept = await undoMixedDraftStep(masked, 0, {}, async (base, change) => {
    assert.equal(base, before)
    assert.deepEqual(change, laterClear)
    return { draft: replayed, issues: [] }
  })
  assert.deepEqual(kept?.saved.data, replayed)
  assert.deepEqual(undoDraftEdit(kept!.saved)?.data, before)
})

test('selective undo keeps a later clear on a resident initially skipped by generation', async () => {
  const { saved } = draftHistoryFixture()
  const original = saved.draft!.data
  const [person] = original.residents
  const before = { ...original, residents: [] }
  const reviewed = (...cleared: string[]): DraftSchedule => ({ ...before, manual_edits: true, residents: [{ ...person,
    manual_baseline: person.months, months: person.months.map(month => cleared.includes(month.month)
      ? { month: month.month, status: 'blank', label: null, manual: true } : month) }] })
  const clear = (month: string) => ({ action: 'clear' as const, resident, start: month, through: month })
  const draft = { ...saved.draft!, data: reviewed(july, august), undo: [before, reviewed(july)], undoChanges: [null, null],
    undoRemarks: { 0: { sheet: 'Latest', remarks: {}, change: clear(july) }, 1: { sheet: 'Latest', remarks: {}, change: clear(august) } } }
  assert.equal(draftUndoHistory(draft)[1].manualIndex, 0)
  const retained = reviewed(august)
  const result = await undoMixedDraftStep(draft, 0, {}, async (base, change) => {
    assert.equal(base, before)
    assert.deepEqual(change, clear(august))
    return { draft: retained, issues: [] }
  })
  assert.deepEqual(result?.saved.data, retained)
  assert.deepEqual(undoDraftEdit(result!.saved)?.data, before)
  assert.equal(await undoMixedDraftStep(draft, 0, {}, async () => ({ draft: reviewed(august, september), issues: [] })), null)
})

test('reopening a generated LOA and its restoration retains posting remark undo even at the original assignments', () => {
  const { saved } = draftHistoryFixture()
  const original = saved.draft!.data
  const leave = applyDraftLoa(saved.draft!, { kind: 'loa', resident, start: july, from_month: july, through: july }).data
  saved.draft = { ...saved.draft!, data: { ...original, status: 'edited', manual_edits: true }, undo: [original, leave], undoChanges: [null, null],
    undoRemarks: { 0: { sheet: 'Latest', remarks: {} }, 1: { sheet: 'Latest', remarks: { [`2:${july}`]: 'Leave note' } } } }
  const restored = parseSession(structuredClone(saved))!.draft!
  assert.deepEqual(restored.undo, [original, leave])
  assert.deepEqual(restored.undoRemarks, saved.draft.undoRemarks)
})

test('targeted uploaded Undo replays independent history and keeps its remarks across refresh', async () => {
  const saved = session()
  const sheet = 'Old'
  const year = 2026
  const source = { sheet, row: 2 }
  const [jul, aug, sep] = ['2026-07', '2026-08', '2026-09']
  saved.workbook.months = [jul, aug, sep].map(month => ({ month, source, date_range_text: null }))
  const loa = { action: 'loa' as const, resident: source, start: jul, through: jul }
  const clear = { action: 'clear' as const, resident: source, start: aug, through: aug }
  const summary = { name: 'Resident A', detail: 'Posting edit' }
  const review = (month: string, value: string | null, issues: DraftChangeIssue[] = []): ManualReview => ({
    draft: { status: 'edited', cutoff: '2026-06', residents: [], blockers: [], edit_warnings: issues },
    issues, options: [], changes: { [month]: { value } },
  })
  const original = { [`2:${jul}`]: 'Clinic orientation' }
  const afterLoa = { [`2:${jul}`]: 'Leave note' }
  const afterClear = { ...afterLoa, [`2:${aug}`]: 'Awaiting assignment' }
  const first = recordManualEdit({ corrections: {}, reviews: {} }, saved.workbook, loa, review(jul, 'LOA'), summary, original, afterLoa)
  const second = recordManualEdit(first, saved.workbook, clear, review(aug, null), summary, afterLoa, afterClear)
  const overlapping = recordManualEdit(first, saved.workbook, { ...loa, action: 'clear' }, review(jul, null), summary, afterLoa, {})
  assert.equal(manualUndoHistory(overlapping, saved.workbook)[1].manualIndex, undefined)
  assert.equal(await undoEarlierManualEdit(overlapping, year, sheet, 0, {}, withoutReplay), null)

  const remarks = { Old: { ...afterClear, [`2:${sep}`]: 'Separate later remark' }, Latest: { '4:2027-07': 'Keep' } }
  const reopened = parseSession(structuredClone({ ...saved, manual: second, remarks }))!
  assert.equal(manualUndoHistory(reopened.manual!, reopened.workbook)[1].manualIndex, 0)
  const legacy = { ...second, undo: { [year]: second.undo![year].map(({ corrections, review, remarks, summary }) => ({ corrections, review, remarks, summary })) } }
  const recovered = recoverManualUndo(legacy, { ...saved.workbook, residents: [{ source } as Resident] }, remarks)
  assert.equal(recovered.undo?.[year][0].change?.action, 'loa')
  assert.equal(recovered.undo?.[year][1].change?.action, 'clear')
  const newCapacity: DraftChangeIssue = { code: 'capacity_overflow', severity: 'soft', message: 'New capacity warning', affected: [{ source, month: aug }] }
  assert.equal(await undoEarlierManualEdit(reopened.manual!, year, sheet, 0, remarks, async () => review(aug, null, [newCapacity])), null)

  const training: DraftChangeIssue = { ...newCapacity, code: 'incomplete_training', message: 'Outstanding training recalculated' }
  const restored = await undoEarlierManualEdit(reopened.manual!, year, sheet, 0, remarks, async (base, change) => {
    assert.deepEqual(base.corrections, {})
    assert.deepEqual(base.reviews, {})
    assert.deepEqual(change, clear)
    return review(aug, null, [training])
  })
  assert.ok(restored)
  assert.deepEqual(restored.manual.corrections, { Old: { [`2:${aug}`]: { value: null } } })
  assert.deepEqual(restored.manual.reviews[year].edit_warnings, [training])
  assert.deepEqual(restored.remarks, { ...remarks, Old: { ...remarks.Old, ...original } })
  const persisted = parseSession(structuredClone({ ...saved, ...restored }))!
  const remaining = undoManualEdit(persisted.manual!, year, sheet, persisted.remarks!)!
  assert.deepEqual(remaining.manual.corrections, {})
  assert.deepEqual(remaining.remarks, { Old: { ...original, [`2:${sep}`]: 'Separate later remark' }, Latest: remarks.Latest })
})

test('restores edited draft warnings and original undo snapshot alongside workbook bytes', () => {
  const { saved, planned } = draftHistoryFixture()
  const original = saved.draft!.data
  saved.draft = { ...saved.draft!, undo: [original], data: { ...planned([2, 1, 3, 4]), edit_warnings: [
    { severity: 'soft', code: 'posting_balance', message: 'Monthly posting distribution is less even.', affected: [] },
  ] } }
  const restored = parseSession(structuredClone(saved))
  assert.deepEqual(restored?.draft, saved.draft)
  assert.equal(restored?.draft?.undo?.at(-1)?.status, 'feasible')
})

test('reopened generated drawer clears can be undone independently before a later move', async () => {
  const other = { sheet: 'Latest', row: 3 }
  const { saved } = draftHistoryFixture(other)
  const original = saved.draft!.data
  const request = { request: { posting_request: 'Clinic', period: null, source: { sheet: 'Requests', row: 2 } }, status: 'met' as const }
  original.residents[0].requests = [request]
  const requestWarning: DraftChangeIssue = { severity: 'soft', code: 'resident_requests', message: 'The request for Clinic would no longer be met.',
    affected: [{ source: resident, month: september }] }
  const clear = (draft: DraftSchedule, row: number, month: string): DraftSchedule => ({
    ...draft, status: 'edited', manual_edits: true, residents: draft.residents.map(person => ({ ...person,
      months: person.months.map(item => person.source.row === row && item.month === month
        ? { month, status: 'blank', label: null, manual: true } : item),
    })),
  })
  const swap = (draft: DraftSchedule): DraftSchedule => ({ ...draft, residents: draft.residents.map(person =>
    person.source.row === resident.row ? { ...person, requests: [{ ...request, status: 'not_met' }], months: person.months.map((item, index) =>
      index < 2 ? item : { ...person.months[index === 2 ? 3 : 2], month: item.month, block_start: item.block_start }) } : person) })
  const first = clear(original, resident.row, july)
  const second = clear(first, other.row, august)
  const note = { [`2:${july}`]: 'Orientation' }
  const laterNote = { [`3:${august}`]: 'Replacement to confirm' }
  saved.draft = { ...saved.draft!, data: swap(second), undo: [original, first, second], undoChanges: [null, null, swapB],
    // Legacy drawer entries stored descriptions and remarks but no operation.
    undoRemarks: { 0: { sheet: 'Latest', remarks: note, summary: { name: 'Resident A', detail: 'Clear posting · Jul 27' } },
      1: { sheet: 'Latest', remarks: {}, summary: { name: 'Resident B', detail: 'Clear posting · Aug 27' } } } }
  const reopened = parseSession(structuredClone(saved))!.draft!
  assert.deepEqual(draftUndoHistory(reopened).map(entry => entry.manualIndex), [2, 1, 0])
  const replayed: string[] = []
  const restored = await undoMixedDraftStep(reopened, 0, { Latest: laterNote }, async (base, change) => {
    if ('action' in change) {
      replayed.push(change.action)
      assert.equal(change.resident.row, other.row)
      assert.equal(change.start, august)
      return { draft: clear(base, other.row, august), issues: [] }
    }
    replayed.push(change.kind)
    return { draft: swap(base), issues: [requestWarning] }
  })
  assert.ok(restored)
  assert.deepEqual(replayed, ['clear', 'swap'])
  assert.deepEqual(restored.saved.data, swap(clear(original, other.row, august)))
  assert.deepEqual(restored.remarks, { Latest: { ...laterNote, ...note } })
  assert.deepEqual(Object.keys(restored.saved.undoRemarks!), ['0'])
  assert.deepEqual(restored.saved.undoRemarks?.[0].remarks, note)
  const refreshed = parseSession(structuredClone({ ...saved, draft: restored.saved, remarks: restored.remarks }))!.draft!
  assert.deepEqual(draftUndoHistory(refreshed).map(entry => entry.manualIndex), [1, 0])
})

const [july, august, september, october] = ['2027-07', '2027-08', '2027-09', '2027-10']
const resident = { sheet: 'Latest', row: 2 }
const swapA = { kind: 'swap', resident, start: july, destination: august } as const
const swapB = { kind: 'swap', resident, start: september, destination: october } as const
const reverseA = { ...swapA, start: august, destination: july }
const edgeA = { ...swapA, kind: 'insert', side: 'after' } as const
const reverseEdgeA = { ...reverseA, kind: 'insert', side: 'after' } as const
const withoutReplay = () => { throw new Error('Unexpected replay') }
const postingEdit = (start: string, option: number) => ({
  kind: 'edit', resident, start, posting: 'Posting', institution: 'Site', offering: { sheet: 'Postings', row: 2, column: String(option) },
}) as const

test('an invalidated draft leaves history intact and its remarks readable for recovery', () => {
  const { saved } = draftHistoryFixture()
  saved.draft!.data.residents[0].name = 'Resident A'
  const history = { Old: { '2:2026-07': 'Keep' } }
  const detached = detachDraftRemarks(saved.workbook, saved.draft, { ...history, Latest: { '2:2027-07': 'Orientation' } })
  assert.deepEqual(detached.remarks, history)
  assert.match(detached.recovery, /Resident A.*2027-07.*Posting.*Orientation/s)
})

test('manual leave can be undone after reopening the saved workbook', async () => {
  const { saved, planned } = draftHistoryFixture()
  const change = { kind: 'loa', resident, start: july, from_month: july, through: july } as const
  const edited = planned([1, 2, 3, 4])
  const month = edited.residents[0].months[0]
  Object.assign(month, { status: 'loa', interrupted: month.target, target: null, label: null })
  const draft = await prepareDraftEdit(saved.draft!, change, edited, withoutReplay)
  const reopened = parseSession(structuredClone({ ...saved, draft }))!.draft!
  assert.match(draftUndoHistory(reopened)[0].detail, /LOA/)
  assert.deepEqual((await undoDraftBlock(reopened, resident, july, withoutReplay))?.data, saved.draft!.data)
})

test('posting remarks follow a swap, reload and undo including later text edits', async () => {
  const { saved, planned } = draftHistoryFixture()
  const draft = await prepareDraftEdit(saved.draft!, swapA, planned([2, 1, 3, 4]), withoutReplay)
  const remarks = movePostingRemarks({ Latest: { '2:2027-07': 'Orientation' } }, draft.data, resident, [august, july, september, october])
  const reopened = parseSession(structuredClone({ ...saved, draft, remarks }))!
  assert.deepEqual(reopened.remarks, { Latest: { '2:2027-08': 'Orientation' } })
  reopened.remarks!.Latest['2:2027-08'] = 'Updated'
  const restored = undoDraftEdit(reopened.draft)!
  const preview = draftUndoPreview(draft, restored.data)!
  assert.deepEqual(movePostingRemarks(reopened.remarks!, restored.data, resident, preview.positions),
    { Latest: { '2:2027-07': 'Updated' } })
})

test('after reopening an older edited draft, only a missing-baseline response sends original Undo placements', async (context) => {
  const { saved, planned } = draftHistoryFixture()
  const generated = saved.draft!
  generated.data.residents[0].route = 'SGH'
  const changed = await prepareDraftEdit(generated, swapA, planned([2, 1, 3, 4]), withoutReplay)
  const reopened = parseSession(structuredClone({ ...saved, draft: changed }))!.draft!
  const validated = planned([2, 1, 4, 3])
  const baselineRequired = { detail: { code: 'draft_warning_baseline_required', message: 'Restore the original placements.' } }
  const payloads: { baseline_residents?: unknown }[] = []
  const result = { draft: validated, issues: [] }
  const fetch = context.mock.method(globalThis, 'fetch', async (_url, request: RequestInit) => {
    payloads.push(JSON.parse(String(request.body)))
    return payloads.length === 2 ? Response.json(baselineRequired, { status: 422 }) : Response.json(result)
  })
  const store = { version: 1 as const, decisions: [] }
  const signal = new AbortController().signal
  const original = draftBaseline(reopened)
  assert.deepEqual(await validateDraftChange(saved.workbook, store, reopened.data, swapB, signal, original), result)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(payloads[0].baseline_residents, undefined)
  assert.deepEqual(await validateDraftChange(saved.workbook, store, reopened.data, swapB, signal, original), result)
  assert.equal(fetch.mock.callCount(), 3)
  assert.equal(payloads[1].baseline_residents, undefined)
  assert.deepEqual(payloads[2].baseline_residents, generated.data.residents.map(({ source, route, months, carryforward }) => ({
    source, route, months, carryforward,
  })))
  const edited = await prepareDraftEdit(reopened, swapB, validated, withoutReplay)
  assert.deepEqual(undoDraftEdit(edited), reopened)
})

test('request filter keeps the same draft through edits and Undo, even when Not met reaches zero', async () => {
  const { saved, planned } = draftHistoryFixture()
  const original = saved.draft!
  const row = { source: resident } as Resident
  const request = { posting_request: 'Requested posting', period: null, source: { sheet: 'Requests', row: 2 } }
  original.data.residents[0].requests = [{ status: 'not_met', request }]
  const baseline = draftBaseline(original)
  for (const [action, order] of [[swapA, [2, 1, 3, 4]], [edgeA, [2, 1, 3, 4]],
    [postingEdit(july, 5), [5, 2, 3, 4]]] as const) {
    const data = planned([...order])
    data.residents[0].requests = [{ status: 'met', request }]
    const edited = await prepareDraftEdit(original, action, data, withoutReplay)
    assert.equal(draftBaseline(edited), baseline)
    assert.equal(requestTotals(edited.data).not_met, 0)
    assert.deepEqual(filterRequestResidents([row], edited.data, 'not_met'), [])

    const undone = undoDraftEdit(edited)!
    assert.equal(draftBaseline(undone), baseline)
    assert.equal(requestTotals(undone.data).not_met, 1)
    assert.deepEqual(filterRequestResidents([row], undone.data, 'not_met'), [row])
  }

  const regenerated = settleDraftAttempt({ saved: original, failure: null }, structuredClone(original),
    { cancelled: false, invalidated: false })
  assert.notEqual(draftBaseline(regenerated.saved), baseline)
  assert.equal(draftBaseline(null), null)
})

function draftHistoryFixture(other?: { sheet: string; row: number }) {
  const saved = session()
  const original = saved.draft!.data
  const row = (source: typeof resident, order: number[]): DraftSchedule['residents'][number] => ({
    source, name: null, mcr: null, carryforward: [],
      months: [july, august, september, october].map((month, i) => ({ month, block_start: month, status: 'posting', label: 'Posting',
        target: { category: 'core', source: { sheet: 'Postings', row: 2, column: String(order[i]) } } })),
  })
  const planned = (order: number[], status: DraftSchedule['status'] = 'edited', otherOrder = [1, 2, 3, 4]): DraftSchedule => ({
    ...original, status, residents: [row(resident, order), ...(other ? [row(other, otherOrder)] : [])],
    edit_options: Array.from({ length: 6 }, (_, index) => ({
      posting: 'Posting', institution: 'Site', category: 'core', residency_year: 'R2', label: 'Posting',
      requirement_id: 'r2.geriatric_psychiatry', source: postingEdit(july, index + 1).offering,
    })),
  })
  saved.draft!.data = planned([1, 2, 3, 4], 'feasible')
  return { saved, planned }
}

test('two LOA months show immediately without moving later postings and Undo survives a late warning', async () => {
  const { saved } = draftHistoryFixture()
  const original = saved.draft!
  const months = original.data.residents[0].months
  months[1] = { ...months[0], month: august }
  months[2].label = 'Clinic'
  months[3].label = 'Medicine'
  const person = { source: resident, postings: months.map(({ month }) => ({ month, status: 'blank', source: resident, value: null })) } as Resident
  const change = { kind: 'loa', resident, start: july, from_month: july, through: august } as const
  let current = applyDraftLoa(original, change)
  const response = Promise.withResolvers<DraftSchedule>()
  const pending = response.promise.then(data => verifyDraftLoa(current, change, data))
  const visible = () => draftPostings(person, current.data).map(({ month, value }) => [month, value])
  assert.deepEqual(visible(), [[july, 'LOA'], [august, 'LOA'], [september, 'Clinic'], [october, 'Medicine']])
  const late = current.data
  current = undoDraftEdit(current)!
  const restored = [[july, 'Posting'], [august, 'Posting'], [september, 'Clinic'], [october, 'Medicine']]
  assert.deepEqual(visible(), restored)
  response.resolve({ ...late, edit_warnings: [{ severity: 'soft', code: 'incomplete_training', message: 'Interrupted', affected: [{ source: resident, month: july }] }] })
  current = await pending ?? current
  assert.deepEqual(visible(), restored)
  assert.equal(current.data.edit_warnings, undefined)
})

test('history protects superseded edits and targets the remaining block of a swap', () => {
  const { saved, planned } = draftHistoryFixture()
  const swapped = planned([2, 1, 3, 4])
  const edited = planned([5, 1, 3, 4])
  const latest = planned([6, 1, 3, 4])
  swapped.residents[0].months[0].label = 'Original'
  edited.residents[0].months[0].label = 'First choice'
  latest.residents[0].months[0].label = 'Second choice'
  const draft = { ...saved.draft!, data: latest, undo: [saved.draft!.data, swapped, edited],
    undoChanges: [swapA, postingEdit(july, 5), postingEdit(july, 6)] }
  const entries = draftUndoHistory(draft)
  assert.deepEqual(entries.map((entry) => entry.target?.start), [july, undefined, august])
  assert.equal(entries[0].detail, 'First choice → Second choice')
  assert.equal(entries[1].detail, 'Original → First choice')
  assert.match(entries[2].detail, /Swap.*Jul.*Aug/)
  assert.equal(draftUndoHistory(undoDraftEdit(draft))[0].target?.start, july)
})

test('undo previews a reopened swap with identical labels and preserves the preceding history', async () => {
  const { saved, planned } = draftHistoryFixture()
  const first = await prepareDraftEdit(saved.draft!, swapA, planned([2, 1, 3, 4]), withoutReplay)
  saved.draft = await prepareDraftEdit(first, swapB, planned([2, 1, 4, 3]), withoutReplay)
  const reopened = parseSession(structuredClone(saved))!.draft!
  const restored = undoDraftEdit(reopened)!
  for (const current of [reopened, { ...reopened, undoChanges: undefined }]) {
    const preview = draftUndoPreview(current, restored.data)
    assert.deepEqual(preview?.positions, [july, august, october, september])
    assert.deepEqual(preview?.months, [september, october])
  }
  assert.deepEqual(restored, first)
})

test('undo previews every block affected by insertion around leave, including identical adjacent postings', () => {
  const { saved, planned } = draftHistoryFixture()
  const november = '2027-11', december = '2027-12', january = '2028-01'
  const dates = [july, august, september, october, november, december, january]
  const plan = (starts: (string | undefined)[], status: DraftSchedule['status']) => {
    const draft = planned([1, 2, 3, 4], status)
    draft.residents[0].months = dates.map((month, index) => ({
      month, block_start: starts[index], status: starts[index] ? 'posting' : 'loa', label: starts[index] ? 'Inpatient' : null,
    }))
    return draft
  }
  const original = plan([july, july, undefined, october, november, november, november], 'feasible')
  const edited = plan([july, august, undefined, august, august, december, december], 'edited')
  saved.draft = { ...saved.draft!, undo: [original], data: edited,
    undoChanges: [{ kind: 'insert', resident, start: july, destination: november, side: 'after' }] }
  const reverted = undoDraftEdit(saved.draft)!
  for (const current of [saved.draft, { ...saved.draft, undoChanges: undefined }]) {
    const preview = draftUndoPreview(current, reverted.data)
    assert.deepEqual(preview?.positions, [december, december, undefined, july, august, august, august])
    assert.deepEqual(preview?.months, dates.filter((month) => month !== september))
  }
  assert.equal(reverted.data, original)
})

test('undo previews a label change in place in current and legacy edit history', () => {
  const { saved, planned } = draftHistoryFixture()
  const original = saved.draft!.data
  const edited = planned([1, 5, 3, 4])
  edited.residents[0].months[1].label = 'New label'
  const current = { ...saved.draft!, undo: [original], data: edited }
  const change: DraftChange = { kind: 'edit', resident, start: august, posting: 'New label', institution: 'IMH', offering: { sheet: 'Postings', row: 5 } }
  for (const history of [current, { ...current, undoChanges: [change] }]) {
    const preview = draftUndoPreview(history, original)
    assert.equal(preview?.positions, null)
    assert.deepEqual(preview?.months, [august])
    assert.equal(preview?.restored[1].label, 'Posting')
  }
})

test('selective undo after reopening restores a block moved wholly past June and keeps other edits', async () => {
  const other = { sheet: 'Latest', row: 8 }
  const { saved, planned } = draftHistoryFixture(other)
  const march = '2028-03', june = '2028-06'
  const original = planned([1, 2, 3, 4], 'feasible')
  const first = original.residents[0]
  const months = ['03', '04', '05', '06'].map((date) => `2028-${date}`)
  first.months = months.map((month, i) => ({ month, status: 'posting', block_start: i === 3 ? june : march,
    label: i === 3 ? 'Elective' : 'Child' }))
  const elective = { requirement_id: 'r5.elective', institution: 'IMH', label: 'Elective', block_start: june, months: 5 }
  const child = { requirement_id: 'r5.child_adolescent_psychiatry', institution: 'NUH', label: 'Child',
    block_start: null, training_start: 6, months: 3 }
  first.carryforward = [elective]
  const inserted = structuredClone(original)
  inserted.status = 'edited'
  inserted.residents[0].months = first.months.map((month) => ({ ...month, block_start: march, label: elective.label }))
  inserted.residents[0].carryforward = [{ ...elective, block_start: march, months: 2 }, child]
  const otherEdit = { ...postingEdit(july, 6), resident: other }
  const otherEdited = planned([1, 2, 3, 4], 'edited', [6, 2, 3, 4]).residents[1]
  const later = { ...inserted, residents: [inserted.residents[0], otherEdited] }
  const move = { kind: 'insert', resident, start: june, destination: march, side: 'before' } as const
  saved.draft = { ...saved.draft!, data: later, undo: [original, inserted], undoChanges: [move, otherEdit] }
  const reopened = parseSession(structuredClone(saved))!.draft!
  const moveEntry = draftUndoHistory(reopened).at(-1)!
  assert.equal(moveEntry.target?.start, march)
  assert.match(moveEntry.detail, /Move.*Jun.*before.*Mar/)
  const reverted = await undoDraftBlock(reopened, resident, march, async (base, change) => {
    assert.deepEqual(change, otherEdit)
    assert.deepEqual(base.residents[0], first)
    return { draft: { ...base, status: 'edited', residents: [base.residents[0], otherEdited] }, issues: [] }
  })
  assert.deepEqual(reverted?.data.residents, [first, otherEdited])
  assert.deepEqual(undoDraftEdit(reverted)?.data, original)
})

test('cancels a reversed swap across a saved session and rebuilds undo for an independent later swap', async () => {
  const { saved, planned } = draftHistoryFixture()
  const generated = saved.draft!
  const afterA = await prepareDraftEdit(generated, swapA, planned([2, 1, 3, 4]), withoutReplay)
  const afterAB = await prepareDraftEdit(afterA, swapB, planned([2, 1, 4, 3]), withoutReplay)
  const restored = parseSession(structuredClone({ ...saved, draft: afterAB }))!.draft!
  const afterB = { ...planned([1, 2, 4, 3]), soft_results: { distribution_deviation: 37, ratio_deviation: 12 } }
  let replayed = 0
  const reversed = await prepareDraftEdit(restored, reverseA, planned([1, 2, 4, 3]), async (base, change) => {
    replayed++
    assert.deepEqual(base, generated.data)
    assert.deepEqual(change, swapB)
    return { draft: afterB, issues: [] }
  })
  assert.equal(replayed, 1)
  assert.equal(reversed.data, afterB)
  assert.deepEqual(reversed.undoChanges, [swapB])
  assert.deepEqual(restored, afterAB)
  const reopened = parseSession(structuredClone({ ...saved, draft: reversed }))!.draft!
  const undone = undoDraftEdit(reopened)!
  assert.deepEqual(undone.data, generated.data)
  assert.equal(undoDraftEdit(undone), null)
})

test('selective undo keeps a later edit on its posting when a swap is undone from the partner block', async () => {
  const { saved, planned } = draftHistoryFixture()
  const original = saved.draft!
  const swapped = await prepareDraftEdit(original, swapA, planned([2, 1, 3, 4]), withoutReplay)
  const edit = postingEdit(july, 5)
  const edited = await prepareDraftEdit(swapped, edit, planned([5, 1, 3, 4]), withoutReplay)
  const reopened = parseSession(structuredClone({ ...saved, draft: edited }))!.draft!
  const target = draftBlockUndoTarget(reopened, resident, august)!
  assert.deepEqual(target.change, swapA)
  assert.deepEqual(draftBlockUndoTarget(reopened, resident, july)?.change, edit)
  assert.equal(draftBlockUndoTarget(reopened, resident, september), null)
  assert.deepEqual(await undoDraftBlock(reopened, resident, july, withoutReplay), swapped)

  const retained = planned([1, 5, 3, 4])
  const result = await undoDraftBlock(reopened, resident, august, async (base, change) => {
    assert.deepEqual(base, original.data)
    assert.deepEqual(change, postingEdit(august, 5))
    return { draft: retained, issues: [] }
  })
  assert.deepEqual(draftUndoPreview(reopened, result!.data, target.change)?.positions, [august, july, september, october])
  assert.deepEqual(reopened, edited)
  const again = parseSession(structuredClone({ ...saved, draft: result }))!.draft!
  assert.deepEqual(draftBlockUndoTarget(again, resident, august)?.change, postingEdit(august, 5))
  assert.deepEqual(undoDraftEdit(again), { ...original, undo: [], undoChanges: [] })
})

test('selective undo removes an older edit and preserves independent swaps in chronological order', async () => {
  const { saved, planned } = draftHistoryFixture()
  const original = saved.draft!
  const edit = postingEdit(july, 5)
  const edited = await prepareDraftEdit(original, edit, planned([5, 2, 3, 4]), withoutReplay)
  const swapped = await prepareDraftEdit(edited, swapB, planned([5, 2, 4, 3]), withoutReplay)
  const result = await undoDraftBlock(swapped, resident, july, async (base, change) => {
    assert.equal(base, original.data)
    assert.deepEqual(change, swapB)
    return { draft: planned([1, 2, 4, 3]), issues: [] }
  })
  assert.deepEqual(result?.undoChanges, [swapB])
  assert.deepEqual(result?.undo, [original.data])
})

test('selective undo replays an edit onto a block restored from an insertion', async () => {
  const { saved, planned } = draftHistoryFixture()
  const original = saved.draft!
  const insertion = { kind: 'insert', resident, start: july, destination: october, side: 'after' } as const
  const moved = await prepareDraftEdit(original, insertion, planned([2, 3, 4, 1]), withoutReplay)
  const changed = await prepareDraftEdit(moved, postingEdit(august, 5), planned([2, 5, 4, 1]), withoutReplay)
  assert.deepEqual(draftBlockUndoTarget(changed, resident, july)?.change, insertion)
  assert.deepEqual(draftBlockUndoTarget(changed, resident, september)?.change, insertion)
  assert.deepEqual(draftBlockUndoTarget(changed, resident, october)?.change, insertion)
  const replayed = await undoDraftBlock(changed, resident, october, async (base, change) => {
    assert.equal(base, original.data)
    assert.deepEqual(change, postingEdit(september, 5))
    return { draft: planned([1, 2, 5, 4]), issues: [] }
  })
  assert.deepEqual(replayed?.undoChanges, [postingEdit(september, 5)])
})

test('selective undo leaves the insertion target unmarked when it stayed in place', async () => {
  const { saved, planned } = draftHistoryFixture()
  const edit = postingEdit(october, 5)
  const edited = await prepareDraftEdit(saved.draft!, edit, planned([1, 2, 3, 5]), withoutReplay)
  const insertion = { kind: 'insert', resident, start: july, destination: october, side: 'before' } as const
  const moved = await prepareDraftEdit(edited, insertion, planned([2, 3, 1, 5]), withoutReplay)
  assert.deepEqual(draftBlockUndoTarget(moved, resident, october)?.change, edit)
  assert.deepEqual(draftBlockUndoTarget(moved, resident, september)?.change, insertion)
  const replayed = await undoDraftBlock(moved, resident, october, async (base, change) => {
    assert.equal(base, saved.draft!.data)
    assert.deepEqual(change, insertion)
    return { draft: planned([2, 3, 1, 4]), issues: [] }
  })
  assert.deepEqual(replayed?.undoChanges, [insertion])
})

test('selective undo keeps history intact if a dependent move or replayed warning blocks it', async () => {
  const { saved, planned } = draftHistoryFixture()
  const original = saved.draft!
  const swapped = await prepareDraftEdit(original, swapA, planned([2, 1, 3, 4]), withoutReplay)
  const dependent = await prepareDraftEdit(swapped, { ...swapA, destination: october }, planned([4, 1, 3, 2]), withoutReplay)
  await assert.rejects(undoDraftBlock(dependent, resident, august, withoutReplay), /later posting move first/)
  assert.deepEqual(undoDraftEdit(dependent), swapped)

  const independent = await prepareDraftEdit(swapped, swapB, planned([2, 1, 4, 3]), withoutReplay)
  const restored = planned([1, 2, 4, 3])
  const affected = [{ source: resident, month: september }]
  await assert.rejects(undoDraftBlock(independent, resident, july, async () =>
    ({ draft: null, issues: [{ severity: 'hard', code: 'hard_constraint', affected, message: 'This posting cannot start in September.' }] })),
    /cannot start in September/)
  const warning = { severity: 'soft' as const, code: 'posting_balance', affected, message: 'Posting distribution worsened.' }
  await assert.rejects(undoDraftBlock(independent, resident, july, async () => ({ draft: restored, issues: [warning] })),
    /new draft warning/)
  assert.deepEqual(undoDraftEdit(independent), swapped)

  const accepted = { ...independent, data: { ...independent.data, edit_warnings: [warning] } }
  assert.deepEqual((await undoDraftBlock(accepted, resident, july, async () =>
    ({ draft: { ...restored, edit_warnings: [warning] }, issues: [warning] })))?.undoChanges, [swapB])
})

test('selective undo keeps an independent posting edit when its accepted warning affects fewer cells', async () => {
  const { saved, planned } = draftHistoryFixture()
  const dates = ['2027-07', '2027-08', '2027-09', '2027-10', '2027-11', '2027-12',
    '2028-01', '2028-02', '2028-03', '2028-04', '2028-05', '2028-06']
  const anchors = dates.map((month) => ({ source: resident, month }))
  const warning: DraftChangeIssue = {
    severity: 'soft', code: 'posting_balance', message: 'Monthly posting distribution is less even.', affected: anchors.slice(0, 6),
  }
  const narrower = { ...warning, affected: anchors.slice(3, 6) }
  const plan = (order: number[], status: DraftSchedule['status'], edit_warnings: DraftChangeIssue[] = []) => {
    const draft = planned(order, status)
    const [person] = draft.residents
    const months = dates.map((month, i) => {
      const block = Math.floor(i / 3)
      return { ...person.months[block], month, block_start: dates[block * 3] }
    })
    return { ...draft, residents: [{ ...person, months }], edit_warnings }
  }
  const editA = postingEdit(dates[0], 5)
  const editB = postingEdit(dates[3], 6)
  const generated = { ...saved.draft!, data: plan([1, 2, 3, 4], 'feasible') }
  const afterA = await prepareDraftEdit(generated, editA, plan([5, 2, 3, 4], 'edited',
    [{ ...warning, affected: anchors.slice(0, 3) }]), withoutReplay)
  const afterAB = await prepareDraftEdit(afterA, editB, plan([5, 6, 3, 4], 'edited', [warning]), withoutReplay)
  const reopened = parseSession(structuredClone({ ...saved, draft: afterAB }))!.draft!
  const afterB = plan([1, 6, 3, 4], 'edited', [narrower])
  const result = await undoDraftBlock(reopened, resident, editA.start, async (base, change) => {
    assert.deepEqual(base, generated.data)
    assert.deepEqual(change, editB)
    return { draft: afterB, issues: [narrower] }
  })
  const rebased = parseSession(structuredClone({ ...saved, draft: result }))!.draft!
  assert.deepEqual(rebased.data, afterB)
  assert.deepEqual(rebased.undoChanges, [editB])
  assert.deepEqual(undoDraftEdit(rebased)?.data, generated.data)
  assert.equal(undoDraftEdit(undoDraftEdit(rebased)), null)

  for (const rejected of [
    { ...warning, affected: anchors.slice(0, 7) },
    { ...narrower, affected: anchors.slice(6, 9) },
    { ...narrower, affected: narrower.affected.map((cell) => ({ ...cell, source: { ...resident, row: 3 } })) },
    { ...narrower, message: 'A different posting distribution warning.' },
    { ...narrower, code: 'inpatient_allocation' },
    { ...narrower, severity: 'hard' as const },
  ]) {
    await assert.rejects(undoDraftBlock(reopened, resident, editA.start, async () =>
      ({ draft: { ...afterB, edit_warnings: [rejected] }, issues: [] })), /new draft warning/)
  }
  const separate = { ...reopened, data: { ...reopened.data, edit_warnings: [
    { ...warning, affected: anchors.slice(0, 4) }, { ...warning, affected: anchors.slice(4, 6) },
  ] } }
  await assert.rejects(undoDraftBlock(separate, resident, editA.start, async () =>
    ({ draft: afterB, issues: [narrower] })), /new draft warning/)
  assert.deepEqual(reopened, afterAB)
})

test('preserves a later swap of the same months on a different resident row', async () => {
  const other = { ...resident, row: 3 }
  const { saved, planned } = draftHistoryFixture(other)
  const generated = saved.draft!
  const changeB = { ...swapA, resident: other }
  const afterA = await prepareDraftEdit(generated, swapA, planned([2, 1, 3, 4]), withoutReplay)
  const afterAB = await prepareDraftEdit(afterA, changeB, planned([2, 1, 3, 4], 'edited', [2, 1, 3, 4]), withoutReplay)
  const afterB = planned([1, 2, 3, 4], 'edited', [2, 1, 3, 4])
  const result = await prepareDraftEdit(afterAB, reverseA, afterB, async (base, change) => {
    assert.equal(base, generated.data)
    assert.deepEqual(change, changeB)
    return { draft: afterB, issues: [] }
  })
  assert.deepEqual(result.undoChanges, [changeB])
  assert.equal(result.data, afterB)
  const undone = undoDraftEdit(result)!
  assert.equal(undone.data, generated.data)
  assert.equal(undoDraftEdit(undone), null)
})

test('repeatedly reversing the latest swap restores the generated draft and clears undo', async () => {
  const { saved, planned } = draftHistoryFixture()
  const generated = saved.draft!.data
  for (let repeat = 0; repeat < 3; repeat++) {
    saved.draft = await prepareDraftEdit(saved.draft!, swapA, planned([2, 1, 3, 4]), withoutReplay)
    saved.draft = await prepareDraftEdit(saved.draft, reverseA, planned([1, 2, 3, 4]), withoutReplay)
    assert.equal(saved.draft.data, generated)
    assert.equal(undoDraftEdit(saved.draft), null)
  }
})

test('reversing a posting edit restores the generated draft live and after reopening an older session', async () => {
  const { saved, planned } = draftHistoryFixture()
  const generated = saved.draft!
  const edited = await prepareDraftEdit(generated, postingEdit(july, 5), planned([5, 2, 3, 4]), withoutReplay)
  const reverse = postingEdit(july, 1)
  const restored = await prepareDraftEdit(edited, reverse, planned([1, 2, 3, 4]), withoutReplay)
  assert.equal(restored.data, generated.data)
  assert.equal(undoDraftEdit(restored), null)

  const old = { ...edited, data: planned([1, 2, 3, 4]), undo: [generated.data, edited.data],
    undoChanges: [...edited.undoChanges!, reverse] }
  const reopened = parseSession(structuredClone({ ...saved, draft: old }))!.draft!
  assert.deepEqual(reopened.data, generated.data)
  assert.equal(undoDraftEdit(reopened), null)
})

test('reversing a posting edit keeps an independent intervening edit undoable after reopening', async () => {
  const { saved, planned } = draftHistoryFixture()
  const generated = saved.draft!
  const editB = postingEdit(september, 6)
  const afterA = await prepareDraftEdit(generated, postingEdit(july, 5), planned([5, 2, 3, 4]), withoutReplay)
  const afterAB = await prepareDraftEdit(afterA, editB, planned([5, 2, 6, 4]), withoutReplay)
  const afterB = planned([1, 2, 6, 4])
  let replayed = 0
  for (const current of [afterAB, { ...afterAB, undoChanges: undefined }]) {
    const reversed = await prepareDraftEdit(current, postingEdit(july, 1), afterB, async (base, change) => {
      replayed++
      assert.equal(base, generated.data)
      assert.deepEqual(change, editB)
      return { draft: afterB, issues: [] }
    })
    const reopened = parseSession(structuredClone({ ...saved, draft: reversed }))!.draft!
    assert.deepEqual(reopened.data, afterB)
    assert.deepEqual(reopened.undoChanges, [editB])
    const undone = undoDraftEdit(reopened)!
    assert.deepEqual(undone.data, generated.data)
    assert.equal(undoDraftEdit(undone), null)
  }
  assert.equal(replayed, 2)
})

test('reversing the latest edit to the same block keeps the earlier edit undoable', async () => {
  const { saved, planned } = draftHistoryFixture()
  const first = postingEdit(july, 5), second = postingEdit(july, 6), reverse = postingEdit(july, 5)
  const afterFirst = await prepareDraftEdit(saved.draft!, first, planned([5, 2, 3, 4]), withoutReplay)
  const afterSecond = await prepareDraftEdit(afterFirst, second, planned([6, 2, 3, 4]), withoutReplay)
  const returned = planned([5, 2, 3, 4])
  assert.deepEqual(await prepareDraftEdit(afterSecond, reverse, returned, withoutReplay), afterFirst)

  const old = { ...afterSecond, data: returned, undo: [...afterSecond.undo!, afterSecond.data],
    undoChanges: [...afterSecond.undoChanges!, reverse] }
  for (const draft of [old, { ...old, undoChanges: undefined }]) {
    const reopened = parseSession(structuredClone({ ...saved, draft }))!.draft!
    assert.deepEqual(reopened, afterFirst)
  }
})

test('keeps chronological undo when an intervening swap moves the edited posting', async () => {
  const { saved, planned } = draftHistoryFixture()
  const edited = await prepareDraftEdit(saved.draft!, postingEdit(july, 5), planned([5, 2, 3, 4]), withoutReplay)
  const swapped = await prepareDraftEdit(edited, swapA, planned([2, 5, 3, 4]), withoutReplay)
  let replayed = false
  const changed = await prepareDraftEdit(swapped, postingEdit(july, 1), planned([1, 5, 3, 4]), async () => {
    replayed = true
    return { draft: null, issues: [] }
  })
  assert.equal(replayed, false)
  assert.deepEqual(undoDraftEdit(parseSession(structuredClone({ ...saved, draft: changed }))!.draft!), swapped)
})

test('restores a legacy session already at the generated plan, including original diagnostics', () => {
  const { saved, planned } = draftHistoryFixture()
  const generated = saved.draft!
  const afterA = planned([2, 1, 3, 4])
  const restoredPlacement = planned([1, 2, 3, 4])
  restoredPlacement.optimisation_stages = undefined
  const record = { ...generated, data: restoredPlacement, undo: [generated.data, afterA] }
  const reopened = parseSession(structuredClone({ ...saved, draft: record }))!.draft!
  assert.deepEqual(reopened.data, generated.data)
  assert.equal(undoDraftEdit(reopened), null)

  const originalRow = restoredPlacement.residents[0]
  for (const difference of [
    { carryforward: [{ institution: 'IMH', months: 2, requirement_id: 'r1.inpatient' }] },
    { route: 'different route' },
  ]) {
    restoredPlacement.residents[0] = { ...originalRow, ...difference }
    const changedPlan = parseSession(structuredClone({ ...saved, draft: record }))!.draft!
    assert.deepEqual(changedPlan.data, restoredPlacement)
    assert.ok(undoDraftEdit(changedPlan))
  }
})

test('cancels an edge reorder and preserves an independent later change for new and legacy sessions', async () => {
  const { saved, planned } = draftHistoryFixture()
  const generated = saved.draft!
  const afterA = await prepareDraftEdit(generated, edgeA, planned([2, 1, 3, 4]), withoutReplay)
  const afterAB = await prepareDraftEdit(afterA, swapB, planned([2, 1, 4, 3]), withoutReplay)
  for (const draft of [afterAB, { ...afterAB, undoChanges: undefined }]) {
    const reopened = parseSession(structuredClone({ ...saved, draft }))!.draft!
    const afterB = planned([1, 2, 4, 3])
    const restored = await prepareDraftEdit(reopened, reverseEdgeA, afterB, async (base, action) => {
      assert.deepEqual(base, generated.data)
      assert.deepEqual(action, swapB)
      return { draft: afterB, issues: [] }
    })
    assert.deepEqual(restored.undoChanges, [swapB])
    assert.deepEqual(undoDraftEdit(restored)?.data, generated.data)
  }
})

test('returns to the generated draft after reversing an unequal insertion, including legacy snapshots', async () => {
  const { saved, planned } = draftHistoryFixture()
  const generated = saved.draft!
  generated.data.residents[0].months[1] = { ...generated.data.residents[0].months[0], month: august }
  const moved = planned([3, 1, 1, 4])
  moved.residents[0].months[2].block_start = august
  const restored = await prepareDraftEdit({ ...generated, data: moved, undo: [generated.data] },
    edgeA, { ...generated.data, status: 'edited' }, withoutReplay)
  assert.equal(restored.data, generated.data)
  assert.equal(undoDraftEdit(restored), null)
})

test('keeps chronological undo after a later change touches either swap block', async () => {
  const { saved, planned } = draftHistoryFixture()
  const afterA = await prepareDraftEdit(saved.draft!, swapA, planned([2, 1, 3, 4]), withoutReplay)
  const edit = { kind: 'edit', start: july, resident, posting: 'Posting', institution: 'Site', offering: { sheet: 'Postings', row: 2 } } as const
  const insert = { kind: 'insert', start: july, destination: october, side: 'after', resident } as const
  for (const [change, next, reversed] of [[edit, [5, 1, 3, 4], [1, 5, 3, 4]], [insert, [1, 3, 4, 2], [3, 1, 4, 2]]] as const) {
    const modified = await prepareDraftEdit(afterA, change, planned([...next]), withoutReplay)
    let replayed = false
    const result = await prepareDraftEdit(modified, reverseA, planned([...reversed]), async () => {
      replayed = true
      return { draft: null, issues: [] }
    })
    assert.equal(replayed, false)
    assert.deepEqual(undoDraftEdit(result), modified)
  }
})

test('falls back to chronological undo if replay fails or alters a block boundary', async () => {
  const { saved, planned } = draftHistoryFixture()
  const afterA = await prepareDraftEdit(saved.draft!, swapA, planned([2, 1, 3, 4]), withoutReplay)
  const afterAB = await prepareDraftEdit(afterA, swapB, planned([2, 1, 4, 3]), withoutReplay)
  const reversed = planned([1, 2, 4, 3])
  const differentBoundary = structuredClone(reversed)
  differentBoundary.residents[0].months[3].block_start = september
  for (const badDraft of [null, differentBoundary]) {
    const result = await prepareDraftEdit(afterAB, reverseA, reversed, async (_, change: DraftChange) => {
      assert.deepEqual(change, swapB)
      return { draft: badDraft, issues: [] }
    })
    assert.equal(result.data, reversed)
    assert.deepEqual(undoDraftEdit(result), afterAB)
  }
})

test('recovers R1 Medicine boundaries from undo history after a saved swap and later edit', () => {
  const saved = session()
  const [july, aug, sep, oct, nov, dec, jan] = ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12', '2027-01']
  type DraftMonth = DraftSchedule['residents'][number]['months'][number]
  const medical = (month: string, block_start: string, neurology = false): DraftMonth => ({
    month, block_start, status: 'posting', label: neurology ? 'SGH Neurology' : 'SGH General Medicine',
    target: { category: 'core', requirement_id: neurology ? 'r1.neurology' : 'r1.general_medicine' },
  })
  const leave: DraftMonth = { month: oct, status: 'loa', label: null }
  const split = { source: { sheet: 'Latest', row: 2 }, name: 'Split Medicine', mcr: null, carryforward: [],
    months: [medical(july, july), medical(aug, july), medical(sep, sep, true), leave,
      medical(nov, sep, true), medical(dec, dec), medical(jan, dec)] }
  const merged = [medical(july, july, true), medical(aug, july, true), medical(sep, sep), leave,
    medical(nov, sep), medical(dec, sep), medical(jan, sep)]
  const continuous = { ...split, source: { sheet: 'Latest', row: 3 }, months: merged }
  const original = { ...saved.draft!.data, residents: [split, continuous] }
  const swapped = { ...original, status: 'edited' as const, residents: [{ ...split, months: merged }, continuous] }
  const later = { ...swapped, residents: [swapped.residents[0], { ...continuous, name: 'Other resident' }] }
  saved.draft = { ...saved.draft!, undo: [original, swapped], data: later }

  const restored = parseSession(structuredClone(saved))!.draft!
  const repaired = [july, july, sep, undefined, sep, dec, dec]
  assert.deepEqual(restored.data.residents[0].months.map((month) => month.block_start), repaired)
  assert.deepEqual(restored.undo?.[1].residents[0].months.map((month) => month.block_start), repaired)
  assert.deepEqual(restored.data.residents[1], later.residents[1])
  assert.deepEqual(restored.undo?.[0], original)
  assert.deepEqual(parseSession(structuredClone({ ...saved, draft: restored }))?.draft, restored)
  assert.deepEqual(parseSession({ ...saved, draft: { ...saved.draft, undo: [] } })?.draft?.data, later)
  const malformed = { ...swapped, residents: [null, { ...split, months: [null] }] }
  assert.deepEqual(parseSession({ ...saved, draft: { ...saved.draft, undo: [original, malformed] } })?.draft?.data, later)
})

test('review signatures ignore equivalent ordering but change with actual decisions', () => {
  const first = { kind: 'alias', context: { label: 'Old label', recorded_year: 'R2', category: 'core' },
    target: { key: 'target', signature: 'catalogue' } } as const
  const second = { ...first, context: { ...first.context, label: 'Another label' } }
  const store = { version: 1, decisions: [first, second] } as ReviewStore
  assert.equal(reviewSignature(store), reviewSignature({ ...store, decisions: [second, first] }))
  assert.notEqual(reviewSignature(store), reviewSignature({ ...store, decisions: [first] }))
  assert.notEqual(reviewSignature(store), reviewSignature({ ...store, decisions: [{ ...first, target: { ...first.target, signature: 'changed' } }, second] }))
})
