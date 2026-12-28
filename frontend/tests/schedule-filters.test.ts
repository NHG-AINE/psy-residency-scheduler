import assert from 'node:assert/strict'
import test from 'node:test'
import { filterAssignedResidents, scheduleChoices } from '../src/lib/schedule-filters.ts'

const catalogue = {
  core: [{ posting: 'Electives' }, { posting: 'IMH Inpatient Psychiatry' }, { posting: 'NUH Inpatient Psychiatry' }, { posting: 'NUH Neurology' }],
  electives: [{ institution: 'IMH', elective: 'Sleep' }, { institution: 'Site A', elective: 'Sleep' }],
}

test('schedule choices include unassigned offers and narrow in either order', () => {
  assert.deepEqual(scheduleChoices(catalogue, '', '').institutions, ['IMH', 'NUH', 'Site A'])
  assert.deepEqual(scheduleChoices(catalogue, 'IMH', '').postings, ['Inpatient Psychiatry', 'LOA (Leave of absence)', 'Sleep'])
  assert.deepEqual(scheduleChoices(catalogue, '', 'Sleep').institutions, ['IMH', 'Site A'])
  assert.equal(scheduleChoices(catalogue, 'Site A', 'Sleep').matchesPosting?.('Site A Sleep', 'posting'), true)
  assert.deepEqual(scheduleChoices(catalogue, '', 'Inpatient Psychiatry').institutions, ['IMH', 'NUH'])
})

test('a department spans sites but must match the same assignment as institution and posting', () => {
  const offers = {
    core: [{ posting: 'IMH Inpatient', department: 'General' }, { posting: 'NUH Inpatient', department: 'Psychological Medicine' }],
    electives: [{ institution: 'NUH', elective: 'Sleep', department: 'General' }],
  }
  assert.deepEqual(scheduleChoices(offers, '', '', 'General').institutions, ['IMH', 'NUH'])
  assert.deepEqual(scheduleChoices(offers, 'NUH', 'Inpatient').departments, ['Psychological Medicine'])
  const { matchesPosting } = scheduleChoices(offers, 'NUH', '', 'General')
  const resident = { postings: [
    { month: '2027-07', status: 'posting', value: 'IMH Inpatient' },
    { month: '2027-08', status: 'posting', value: 'NUH Inpatient' },
  ] }
  assert.deepEqual(filterAssignedResidents([resident], null, undefined, matchesPosting), [])
  resident.postings[1].value = 'NUH Sleep'
  assert.deepEqual(filterAssignedResidents([resident], null, undefined, matchesPosting), [resident])
})

test('department filters distinguish resolved assignments sharing a label and exclude ambiguous history', () => {
  const label = 'IMH Addiction Medicine'
  const core = { sheet: 'Postings', row: 2 }
  const elective = { sheet: 'Postings', row: 3 }
  const offers = {
    core: [{ posting: label, source: core, department: 'General' }],
    electives: [{ institution: 'IMH', elective: 'Addiction Medicine', source: elective, department: 'Specialist' }],
  }
  const source = { sheet: 'Schedule', row: 4 }
  const month = '2027-07'
  const resident = { source, postings: [{ month, status: 'posting', value: label, source }] }
  const review = { entries: [{ sources: [source], months: resident.postings,
    review: { status: 'automatic_match', target: { source: core, category: 'core', label } } }] }
  const draft = { status: 'edited', residents: [{ source, months: [
    { month, status: 'posting', label, target: { source: elective, category: 'elective' } },
  ] }] }
  const general = scheduleChoices(offers, '', '', 'General').matchesPosting
  const specialist = scheduleChoices(offers, '', '', 'Specialist').matchesPosting
  assert.deepEqual(filterAssignedResidents([resident], null, undefined, general), [])
  assert.deepEqual(filterAssignedResidents([resident], null, review, general), [resident])
  assert.deepEqual(filterAssignedResidents([resident], null, review, specialist), [])
  assert.deepEqual(filterAssignedResidents([resident], draft, review, general), [])
  assert.deepEqual(filterAssignedResidents([resident], draft, review, specialist), [resident])
})

test('leave matches recorded and manually interrupted months by status, independent of institution', () => {
  const source = { sheet: 'Schedule', row: 1 }
  const recorded = { source: { ...source, row: 2 }, postings: [{ month: '2027-07', status: 'loa' }] }
  const assigned = { source, postings: [{ month: '2027-07', status: 'posting', value: 'LOA' }] }
  const draft = { status: 'edited', residents: [{ source, months: [
    { month: '2027-07', status: 'loa', interrupted: { label: 'NUH Neurology' }, block_start: '2027-07' },
  ] }] }
  const { matchesPosting, institutions } = scheduleChoices(catalogue, 'IMH', 'LOA (Leave of absence)')
  assert.deepEqual(institutions, [])
  assert.deepEqual(filterAssignedResidents([recorded, assigned], null, undefined, matchesPosting), [recorded])
  assert.deepEqual(filterAssignedResidents([recorded, assigned], draft, undefined, matchesPosting), [recorded, assigned])
})

test('site and posting must occur together on a displayed assignment, including draft changes', () => {
  const source = { sheet: 'Schedule', row: 3 }
  const resident = { source, postings: [
    { month: '2027-07', status: 'posting', value: 'IMH Inpatient Psychiatry', source },
    { month: '2027-08', status: 'posting', value: 'NUH Neurology', source },
  ] }
  const months = [{ month: '2027-08', status: 'posting', label: 'IMH Neurology' }]
  const draft = { status: 'feasible', residents: [{ source, months }] }
  const { matchesPosting } = scheduleChoices({ ...catalogue, core: [...catalogue.core, { posting: 'IMH Neurology' }] }, 'IMH', 'Neurology')
  const matches = (plan: typeof draft | null) =>
    filterAssignedResidents([resident], plan, undefined, matchesPosting).length > 0
  assert.equal(matches(null), false)
  assert.equal(matches(draft), true)
  months[0].label = 'NUH Neurology'
  assert.equal(matches(draft), false)
})
