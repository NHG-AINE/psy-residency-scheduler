import assert from 'node:assert/strict'
import test from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
import { evaluateRequirements, visibleRequirements } from '../src/lib/requirement-ledger.ts'
import type { Requirement, ResidentLedger } from '../src/lib/requirement-ledger.ts'
import type { Workbook } from '../src/lib/workbook.ts'

const person = (): ResidentLedger => ({
  name: 'Alex Example', mcr: 'M001', recorded_year: 'R3', source: { sheet: 'Planning', row: 3 }, identity_safe: true, warnings: [],
  months: [{ month: '2026-01', status: 'expected', requirement_id: 'r3.continuity_clinic', reasons: [],
    evidence: [{ value: 'IMH Continuity Clinic', status: 'posting', recorded_year: 'R3', source: { sheet: 'Earlier', row: 3, column: 'C' }, resident_source: { sheet: 'Earlier', row: 3 } }] },
    { month: '2026-02', status: 'pending', reasons: ['requirement_year_unconfirmed'], evidence: [{ value: 'Original wording', status: 'posting', recorded_year: 'R3', source: { sheet: 'Earlier', row: 3, column: 'D' }, resident_source: { sheet: 'Earlier', row: 3 } }] }],
  requirements: [
    { requirement_id: 'r1.general_medicine', requirement_year: 'R1', posting: 'General Medicine', required_months: 4, expected_months: 0, remaining_months: 4, evidence_status: 'not_evidenced' },
    { requirement_id: 'r1.neurology', requirement_year: 'R1', posting: 'Neurology', required_months: 2, expected_months: 0, remaining_months: 2, evidence_status: 'not_evidenced' },
    { requirement_id: 'r1.medicine_neurology', requirement_year: 'R1', posting: 'Medicine & Neurology', required_months: 6, expected_months: 6, remaining_months: 0, evidence_status: 'supported' },
    { requirement_id: 'r1.inpatient_psychiatry', requirement_year: 'R1', posting: 'Inpatient Psychiatry', required_months: 6, expected_months: 6, remaining_months: 0, evidence_status: 'supported' },
    { requirement_id: 'r3.continuity_clinic', requirement_year: 'R3', posting: 'Continuity Clinic', required_months: 12, expected_months: 6, remaining_months: 6, evidence_status: 'partial', continuity_groups: [{ institution: 'IMH', posting: 'Continuity Clinic', start: '2025-07', end: '2025-12', expected_months: 6 }, { institution: 'TTSH', posting: 'Continuity Clinic', start: '2026-07', end: '2026-12', expected_months: 6 }] },
    { requirement_id: 'r5.elective', requirement_year: 'R5', posting: 'Elective', required_months: 6, expected_months: 0, remaining_months: 6, evidence_status: 'not_evidenced' },
  ],
  r1_routes: [{ requirement_ids: ['r1.general_medicine', 'r1.neurology', 'r1.inpatient_psychiatry'], evidence_status: 'partial' }, { requirement_ids: ['r1.medicine_neurology', 'r1.inpatient_psychiatry'], evidence_status: 'supported' }],
})

test('Requirements groups tables by year, highlights missing months and shows pending records when present', async () => {
  // Vite transforms the existing TSX for server rendering; no listening server or DOM dependency.
  const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom' })
  try {
    const { default: Loader, RequirementContent } = await vite.ssrLoadModule('/src/components/ResidentRequirements.tsx')
    const withMixed = { ...person(), mixed_progress: [{ label: 'IMH Child and EPIP', start: '2027-04', end: '2027-06', months: 3 }] }
    const html = renderToStaticMarkup(createElement(RequirementContent, { ledger: withMixed, cutoff: '2027-06', planningStart: '2027-07', onHistoryReview: () => {} }))
    assert.match(html, /IMH Child and EPIP.*3 of 6 months completed/)
    assert.match(html, /Core and elective credit is awarded when the block is complete/)
    assert.match(html, /<caption class="sr-only">R1 scheduled requirement progress in months through Jun 2027 for planning year 2027\/28<\/caption>/)
    const yearDisclosures = [...html.matchAll(/<details([^>]*)>\s*<summary>(R[1-5])<\/summary>/g)]
    assert.deepEqual(yearDisclosures.map(match => match[2]), ['R1', 'R3', 'R5'])
    yearDisclosures.forEach(match => assert.doesNotMatch(match[1], /\sopen(?:\s|=|$)/))
    assert.equal((html.match(/<table>/g) || []).length, 3)
    assert.match(html, />Counted</)
    assert.doesNotMatch(html, /Monthly evidence|>Status<|longest same-posting|General Medicine|>Neurology</)
    assert.equal((html.match(/>Inpatient Psychiatry</g) || []).length, 1)
    assert.match(html, /<td class="requirement-missing">6<\/td>/)
    assert.match(html, /Earlier.*D3/)
    assert.match(html, /Open historical posting warnings/)
    assert.match(html, /option value="all" selected=""/)
    const empty = person(); empty.months = []; empty.r1_routes.forEach((route) => { route.evidence_status = 'not_evidenced' }); empty.requirements.forEach((item) => { item.expected_months = 0; item.remaining_months = item.required_months; item.evidence_status = 'not_evidenced' })
    const noHistory = renderToStaticMarkup(createElement(RequirementContent, { ledger: empty, cutoff: '2027-06', planningStart: '2027-07', onHistoryReview: () => {} }))
    assert.match(noHistory, /No safely matched history before this planning period/)
    assert.doesNotMatch(noHistory, /Unknown/)
    assert.match(noHistory, /General Medicine.*?<td>4<\/td><td>0<\/td><td class="requirement-missing">4<\/td>/)
    assert.match(noHistory, /General Medicine/)
    assert.match(noHistory, /Alternative: combined route/)
    assert.doesNotMatch(noHistory, /Pending records|Show pending records|Open historical posting warnings/)
    const unsafe = person(); unsafe.identity_safe = false; unsafe.warnings = ['unsafe_identity']
    const blocked = renderToStaticMarkup(createElement(RequirementContent, { ledger: unsafe, cutoff: '2026-06', planningStart: '2026-07', onHistoryReview: () => {} }))
    assert.match(blocked, /identity issues are resolved/)
    assert.doesNotMatch(blocked, /<table/)
    const loading = renderToStaticMarkup(createElement(Loader, { resident: {}, workbook: {}, onHistoryReview: () => {} }))
    assert.match(loading, /aria-busy="true"/)
    assert.match(loading, /Loading requirements/)
    assert.match(loading, /requirements-table/)
    assert.doesNotMatch(loading, /resident-column/)
  } finally { await vite.close() }
})

test('client sends each supplied workbook with cancellation and actionable failures', async () => {
  const original = globalThis.fetch
  const controller = new AbortController()
  const requests: { body: unknown; signal: AbortSignal | null | undefined }[] = []
  globalThis.fetch = async (_input, init) => {
    requests.push({ body: JSON.parse(String(init?.body)), signal: init?.signal })
    return new Response(JSON.stringify({ basis: 'projected_expected_not_certified', cutoff: '2027-06', planning_start: '2027-07', residents: [] }))
  }
  try {
    const workbook = { target_year: 2027 } as Workbook
    await evaluateRequirements(workbook, controller.signal)
    const nextWorkbook = { target_year: 2026 } as Workbook
    await evaluateRequirements(nextWorkbook, controller.signal)
    assert.deepEqual(requests.map((request) => request.body), [{ workbook }, { workbook: nextWorkbook }])
    assert.equal(requests[0].signal, controller.signal)
    globalThis.fetch = async () => new Response(JSON.stringify({ detail: 'Import the workbook again for the selected planning year.' }), { status: 422 })
    await assert.rejects(evaluateRequirements(workbook), /selected planning year/)
    globalThis.fetch = async () => { throw new Error('offline') }
    await assert.rejects(evaluateRequirements(workbook), /Check the connection and retry/)
  } finally { globalThis.fetch = original }
})

test('requirement filters exclude the unused R1 route and distinguish completed from missing', () => {
  const resident = person()
  assert.deepEqual(visibleRequirements(resident, 'completed').map((row) => row.requirement_id), ['r1.medicine_neurology', 'r1.inpatient_psychiatry'])
  assert.deepEqual(visibleRequirements(resident, 'missing').map((row) => row.requirement_id), ['r3.continuity_clinic', 'r5.elective'])
  resident.requirements.push({ requirement_id: 'r5.child_geriatric_psychiatry', requirement_year: 'R5',
    posting: 'Child and Geriatric Psychiatry', required_months: 3, expected_months: 0,
    remaining_months: 3, evidence_status: 'not_evidenced', alternative: true })
  // The combined route credits the two core rows; it is not a third obligation.
  assert.equal(visibleRequirements(resident, 'all').length, 4)
  resident.r1_routes.forEach((route) => { route.evidence_status = 'partial' })
  assert.equal(visibleRequirements(resident, 'all').length, 6)
  assert.equal(visibleRequirements(resident, 'missing').length, 4)
  resident.requirements.forEach((row) => { row.evidence_status = 'supported' })
  assert.deepEqual(visibleRequirements(resident, 'missing'), [])
})

test('Historical notes use a native collapsed disclosure and disappear when there are no notes', async () => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom' })
  try {
    const { HistoricalNotes, RequirementContent } = await vite.ssrLoadModule('/src/components/ResidentRequirements.tsx')
    assert.equal(renderToStaticMarkup(createElement(HistoricalNotes, { notes: [] })), '')
    const resident = person()
    resident.historical_notes = [{ code: 'historical_r1_timing_exception', posting: 'IMH Inpatient Psychiatry',
      start: '2027-01', end: '2027-06', months: 6, sources: [{ sheet: 'History', row: 81, column: 'L' }, { sheet: 'History', row: 81, column: 'M' }] }]
    const html = renderToStaticMarkup(createElement(RequirementContent, { ledger: resident, cutoff: '2027-06', planningStart: '2027-07', onHistoryReview: () => {} }))
    // Native details provides keyboard activation, expanded state and content visibility.
    assert.match(html, /<details class="historical-notes"><summary>/)
    assert.doesNotMatch(html, /<details class="historical-notes"[^>]*open/)
    assert.match(html, /Historical notes \u00b7 1/)
    assert.match(html, /<summary>.*?<\/summary><div class="historical-notes-content">/)
    assert.match(html, /Historical warning/)
    assert.match(html, /IMH Inpatient Psychiatry \u00b7 Jan 2027 \u2013 Jun 2027 \u00b7 6 months/)
    assert.match(html, /History.*row 81/)
    assert.equal((html.match(/row 81/g) || []).length, 1)
    assert.doesNotMatch(html, /These months still count/)
    assert.doesNotMatch(html, /Acknowledge|role="alert"/)
  } finally { await vite.close() }
})


test('R5 combined history shows one six-month alternative instead of duplicate core obligations', () => {
  const resident = person()
  const credits = ['r5.child_adolescent_psychiatry', 'r5.geriatric_psychiatry']
  resident.requirements = credits.map((requirement_id) => ({ requirement_id, requirement_year: 'R5',
    posting: requirement_id, required_months: 3, expected_months: 0, remaining_months: 3, evidence_status: 'not_evidenced' }))
  const combined: Requirement = { requirement_id: 'r5.child_geriatric_psychiatry', requirement_year: 'R5',
    posting: 'Child and Geriatric Psychiatry', required_months: 6, expected_months: 2,
    remaining_months: 4, evidence_status: 'partial', alternative: true, credits }
  resident.requirements.push(combined)
  assert.deepEqual(visibleRequirements(resident, 'missing'), [combined])
  combined.expected_months = 6
  combined.remaining_months = 0
  combined.evidence_status = 'supported'
  assert.deepEqual(visibleRequirements(resident, 'completed'), [combined])
  assert.deepEqual(visibleRequirements(resident, 'missing'), [])
})
