import assert from 'node:assert/strict'
import test from 'node:test'
import { groupIssuePostings, importWorkbook, matchesPostingReference, postingReferenceYears, sameSource, sourceLabel, workbookError } from '../src/lib/workbook.ts'

test('validates one nonempty XLSX at the exact 10 MiB boundary', () => {
  assert.match(workbookError([]), /one workbook/)
  assert.match(workbookError([{ name: 'a.xlsx', size: 1 }, { name: 'b.xlsx', size: 1 }]), /one workbook/)
  assert.match(workbookError([{ name: 'a.xls', size: 1 }]), /\.xlsx/)
  assert.match(workbookError([{ name: 'a.xlsx', size: 0 }]), /empty/)
  assert.match(workbookError([{ name: 'a.xlsx', size: 10 * 1024 * 1024 + 1 }]), /10 MB/)
  assert.equal(workbookError([{ name: 'a.XLSX', size: 10 * 1024 * 1024 }]), '')
})

test('uploads the file and target year as multipart without overriding its boundary', async (t) => {
  const file = new File(['workbook'], 'programme.xlsx')
  const result = { target_year: 2027, target_sheet: 'Jul 27 - Jun 28', residents: [], available_years: [], months: [], histories: [], requests: [], warnings: [], postings: { core: [], rows: [] } }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/import')
    assert.equal(init.method, 'POST')
    assert.equal(new Headers(init.headers).has('Content-Type'), false)
    assert.ok(init.signal instanceof AbortSignal)
    assert.equal(init.signal.aborted, false)
    const body = init.body as FormData
    assert.equal((body.get('file') as File).name, file.name)
    assert.equal(body.get('target_year'), '2027')
    return Response.json(result)
  })
  assert.deepEqual(await importWorkbook(file, 2027), result)
})

test('omits the planning year for new and replacement uploads', async (t) => {
  const result = { target_year: 2030, target_sheet: 'Jul latest', residents: [], available_years: [], months: [], histories: [], requests: [], warnings: [], postings: { core: [], rows: [] } }
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = init.body as FormData
    assert.equal(body.has('target_year'), false)
    assert.ok(body.get('file') instanceof File)
    return Response.json(result)
  })
  assert.deepEqual(await importWorkbook(new File(['first'], 'first.xlsx')), result)
  assert.deepEqual(await importWorkbook(new File(['replacement'], 'replacement.xlsx')), result)
})

test('rejects an otherwise valid import for a different planning year', async (t) => {
  const result = { target_year: 2028, target_sheet: 'Later', residents: [], available_years: [], months: [], histories: [], requests: [], warnings: [], postings: { core: [], rows: [] } }
  t.mock.method(globalThis, 'fetch', async () => Response.json(result))
  await assert.rejects(importWorkbook(new File(['workbook'], 'programme.xlsx'), 2027), /different planning year/)
})

test('relays cancellation to an in-flight workbook import', async (t) => {
  const controller = new AbortController()
  t.mock.method(globalThis, 'fetch', async (_url: string, { signal }: RequestInit) => new Promise<Response>((_, reject) => {
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  const importResult = importWorkbook(new File(['workbook'], 'programme.xlsx'), 2027, controller.signal)
  controller.abort()
  await assert.rejects(importResult, { name: 'AbortError' })
})

test('reports server validation, unreachable backend and non-JSON responses', async (t) => {
  const file = new File(['workbook'], 'programme.xlsx')
  t.mock.method(globalThis, 'fetch', async () => Response.json({ detail: 'Missing required worksheet.' }, { status: 400 }))
  await assert.rejects(importWorkbook(file, 2027), /Missing required worksheet/)
  t.mock.method(globalThis, 'fetch', async () => new Response('Too Many Requests', { status: 429 }))
  await assert.rejects(importWorkbook(file, 2027), /workbook imports.*minute/)
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError('Failed to fetch') })
  await assert.rejects(importWorkbook(file, 2027), /Could not reach/)
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>Vite fallback</html>'))
  await assert.rejects(importWorkbook(file, 2027), /valid JSON/)
  t.mock.method(globalThis, 'fetch', async () => Response.json({ status: 'ok' }))
  await assert.rejects(importWorkbook(file, 2027), /unexpected workbook/)
  t.mock.method(globalThis, 'fetch', async () => Response.json({ residents: [], available_years: [] }))
  await assert.rejects(importWorkbook(file, 2027), /unexpected workbook/)
  t.mock.method(globalThis, 'fetch', async () => { throw new DOMException('timeout', 'TimeoutError') })
  await assert.rejects(importWorkbook(file, 2027), /timed out/)
})

test('groups repeated issue labels without losing distinct source locations', () => {
  const first = { sheet: 'Year', row: 3, column: 'H' }
  const second = { sheet: 'Year', row: 4, column: 'I' }
  const groups = groupIssuePostings({ code: 'unmapped_posting', severity: 'info', message: '', source: first,
    values: ['Posting A', 'Posting A', 'Posting B', 'Posting A'], sources: [first, second, first, first] })
  assert.deepEqual(groups, [{ value: 'Posting A', sources: [first, second] }, { value: 'Posting B', sources: [first] }])
})

test('accepts elective catalogues and rejects malformed optional catalogue responses', async (t) => {
  const result = { target_year: 2027, target_sheet: 'Year', residents: [], available_years: [], months: [], histories: [], requests: [], warnings: [], postings: { core: [], rows: [], electives: [] } }
  t.mock.method(globalThis, 'fetch', async () => Response.json(result))
  assert.deepEqual(await importWorkbook(new File(['x'], 'demo.xlsx'), 2027), result)
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ...result, postings: { ...result.postings, electives: {} } }))
  await assert.rejects(importWorkbook(new File(['x'], 'demo.xlsx'), 2027), /unexpected workbook/)
})

test('posting reference filters combine year and live name search without changing records', () => {
  const rows = [
    { residency_year: ' R1 ', posting: 'SITEA General Medicine', remarks: 'Psychiatry in remarks only' },
    { residency_year: 'R2', posting: 'SITEB Psychiatry' },
    { residency_year: 'R2', posting: 'SITEA Psychiatry' },
    { residency_year: null, posting: null },
  ]
  const filter = (year: string, query: string) => rows.filter((row) => matchesPostingReference(row, year, query))
  assert.deepEqual(filter('', ''), rows)
  assert.deepEqual(filter('R2', 'sitea'), [rows[2]])
  assert.deepEqual(filter('R1', '  GENERAL medICINE '), [rows[0]])
  assert.deepEqual(filter('R1', 'Psychiatry'), [])
  assert.deepEqual(filter('', 'SITEB'), [rows[1]])
  // Each new query is evaluated directly, including removal of typed characters.
  assert.equal(filter('R2', 'SITEA Psychiatry').length, 1)
  assert.equal(filter('R2', 'SITEA Psychiatryx').length, 0)
  assert.equal(filter('R2', 'SITEA Psychiatr').length, 1)
  assert.equal(rows[0].residency_year, ' R1 ')
  assert.deepEqual(postingReferenceYears(rows), ['R1', 'R2'])
})

test('elective search includes institution and department while year options stay within the selected category', () => {
  const electives = [
    { residency_year: 'R2', institution: 'SITEA', elective: 'Department of Psychiatry' },
    { residency_year: 'R5', institution: 'SITEB', elective: 'Department of Psychiatry' },
  ]
  for (const row of [{ posting: 'NUH Inpatient Psychiatry' }, electives[1]]) {
    assert.ok(matchesPostingReference({ ...row, department: 'Psychological Medicine' }, '', 'psychological'))
  }
  assert.deepEqual(electives.filter((row) => matchesPostingReference(row, 'R5', 'siteb department')), [electives[1]])
  assert.deepEqual(electives.filter((row) => matchesPostingReference(row, 'R2', 'siteb')), [])
  assert.deepEqual(postingReferenceYears(electives), ['R2', 'R5'])
  assert.equal(postingReferenceYears(electives).includes('R1'), false)
  assert.equal(postingReferenceYears(electives).includes('R2'), true)
  assert.deepEqual(postingReferenceYears([]), [])
})


test('accepts optional all-year review data and rejects a malformed annual-sheet field', async (t) => {
  const result = { target_year: 2027, target_sheet: 'Current', residents: [], available_years: [], months: [], histories: [], annual_sheets: [{ year: 2028, sheet: 'Later', months: [], residents: [] }], requests: [], warnings: [], postings: { core: [], rows: [] } }
  t.mock.method(globalThis, 'fetch', async () => Response.json(result))
  assert.deepEqual(await importWorkbook(new File(['x'], 'example.xlsx'), 2027), result)
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ...result, annual_sheets: {} }))
  await assert.rejects(importWorkbook(new File(['x'], 'example.xlsx'), 2027), /unexpected workbook/)
})


test('app placeholder sources stay distinct from workbook rows and other intake slots', () => {
  const first = { kind: 'intake_placeholder' as const, slot_id: 'intake-2027-slot-01' }
  const second = { kind: 'intake_placeholder' as const, slot_id: 'intake-2027-slot-02' }
  assert.equal(sameSource(first, { ...first }), true)
  assert.equal(sameSource(first, second), false)
  assert.equal(sameSource(first, { sheet: 'Year', row: 1 }), false)
  assert.equal(sameSource(first, null), false)
  assert.equal(sameSource({ sheet: 'Year', row: 1 }, { sheet: 'Year', row: 1 }), true)
  assert.match(sourceLabel(first), /App placeholder.*intake-2027-slot-01/)
})
