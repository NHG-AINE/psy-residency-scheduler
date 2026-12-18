import { draftPostings, type DraftSchedule } from './draft-schedule.ts'
import type { HistoryReview } from './history-review.ts'
import { groupPostings, postingDisplay } from './posting-blocks.ts'
import type { Resident, Workbook } from './workbook.ts'

export const leaveFilter = 'LOA (Leave of absence)'
export type PostingMatcher = (label: string, status: Resident['postings'][number]['status']) => boolean

export function scheduleChoices(catalogue: Workbook['postings'] | undefined, institution: string, posting: string) {
  const institutions = new Set<string>()
  const postings = new Set([leaveFilter])
  const labels = new Set<string>()
  function offer(site: string, name: string, label: string) {
    const matchesName = !posting || posting === name
    const matchesSite = !institution || institution === site
    if (matchesName && matchesSite) labels.add(label)
    if (matchesName) institutions.add(site)
    if (matchesSite) postings.add(name)
  }
  for (const row of catalogue?.core ?? []) {
    // Legacy elective summaries describe a requirement, not an institution.
    if (!row.posting?.trim() || /^electives?$/i.test(row.posting.trim())) continue
    const [site, ...words] = row.posting.trim().split(/\s+/)
    offer(site, words.join(' ') || site, row.posting)
  }
  for (const row of catalogue?.electives ?? []) offer(row.institution, row.elective, `${row.institution} ${row.elective}`)
  const matchesPosting: PostingMatcher | undefined = institution || posting ? (label, status) =>
    posting === leaveFilter ? status === 'loa' : status === 'posting' && labels.has(label) : undefined
  return { institutions: [...institutions].sort(), postings: [...postings].sort(), matchesPosting }
}

export function filterAssignedResidents(residents: Resident[], draft: DraftSchedule | null, review?: HistoryReview, matches?: PostingMatcher) {
  if (!matches) return residents
  return residents.filter(resident => groupPostings(draftPostings(resident, draft, review?.completed_months)).some(block =>
    matches(postingDisplay(block, 'catalogue', review?.entries).label, block[0].status)))
}
