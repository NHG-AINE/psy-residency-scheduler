import assert from 'node:assert/strict'
import test from 'node:test'
import { evaluateHistory, prepareYear, scheduleLabelState } from '../src/lib/history-review.ts'
import type { Workbook } from '../src/lib/workbook.ts'

test('a new edit revision keeps the same workbook labels on screen without treating them as fresh', () => {
  const workbook = { target_year: 2027 } as Workbook
  const edited = { ...workbook }
  const otherYear = { ...workbook, target_year: 2026 }
  const data = { entries: [], catalogue: [] }
  const shown = { workbook, revision: workbook, data }
  assert.deepEqual(scheduleLabelState(shown, workbook, edited), { display: data, current: undefined })
  assert.deepEqual(scheduleLabelState({ ...shown, revision: edited }, workbook, edited), { display: data, current: data })
  assert.equal(scheduleLabelState(shown, otherYear, otherYear).display, undefined)
  assert.equal(scheduleLabelState(shown, { ...workbook }, edited).display, undefined)
})

test('review API sends workbook data and surfaces malformed or unavailable responses', async (t) => {
  const workbook = { histories: [], postings: { core: [], electives: [] } } as unknown as Workbook
  const result = { entries: [], catalogue: [] }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/history-review')
    assert.equal(init.method, 'POST')
    assert.deepEqual(JSON.parse(String(init.body)), { workbook, scope: 'history' })
    return Response.json(result)
  })
  assert.deepEqual(await evaluateHistory(workbook), result)
  t.mock.method(globalThis, 'fetch', async () => Response.json({ detail: 'Import the workbook again.' }, { status: 422 }))
  await assert.rejects(evaluateHistory(workbook), /Import the workbook again/)
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('Network') })
  await assert.rejects(evaluateHistory(workbook), /Could not reach/)
})

test('year preparation sends parsed evidence and rejects a different year', async (t) => {
  const source = { sheet: 'Jul earlier', row: 4, column: 'G' }
  const posting = { month: '2026-07', value: 'Original label', status: 'posting', source }
  const annual = { year: 2026, sheet: source.sheet, months: [], residents: [{ source, postings: [posting] }] }
  const prepared = { target_year: 2026, target_sheet: source.sheet, residents: [], available_years: [],
    months: [], histories: [], requests: [], warnings: [], postings: { core: [], rows: [] } }
  const workbook = { ...prepared, target_year: 2027, annual_sheets: [{ ...annual, residents: [{
    ...annual.residents[0], match_status: 'matched', matched_resident_source: source, slot_id: 'stale',
    postings: [{ ...posting, catalogue_match: { status: 'matched' } }],
  }] }] } as unknown as Workbook
  const labels = { entries: [], catalogue: [] }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/prepare-year')
    assert.equal(init.method, 'POST')
    assert.ok(init.signal instanceof AbortSignal)
    assert.deepEqual(JSON.parse(String(init.body)), { target_year: 2026,
      annual_sheets: [annual], requests: [], postings: prepared.postings })
    return Response.json({ workbook: prepared, labels })
  })
  assert.deepEqual(await prepareYear(workbook, 2026, new AbortController().signal), { workbook: prepared, labels })
  t.mock.method(globalThis, 'fetch', async () => Response.json({ workbook, labels }))
  await assert.rejects(prepareYear(workbook, 2026, new AbortController().signal), /unexpected planning year data/)
})
