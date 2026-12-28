import { draftPostings } from './draft-schedule.ts'
import type { DraftSchedule } from './draft-schedule.ts'
import type { HistoryEntry, HistoryReview } from './history-review.ts'
import { groupPostings, postingDisplay } from './posting-blocks.ts'
import type { PostingBlock } from './posting-blocks.ts'
import { corePostingParts, sameSource } from './workbook.ts'
import type { Resident, Source, Workbook } from './workbook.ts'

export const leaveFilter = 'LOA (Leave of absence)'
export type PostingMatcher = (label: string, status: Resident['postings'][number]['status'], source?: Source) => boolean

export function scheduleChoices(catalogue: Workbook['postings'] | undefined, institution: string, posting: string, department = '') {
  const departments = new Set<string>()
  const institutions = new Set<string>()
  const postings = new Set([leaveFilter])
  const labels = new Map<string, Source[]>()
  const excluded = new Set<string>()
  function offer(site: string, name: string, label: string, source: Source, unit?: string | null) {
    const matchesDepartment = !department || department === unit
    const matchesName = !posting || posting === name
    const matchesSite = !institution || institution === site
    if (matchesName && matchesSite && unit) departments.add(unit)
    if (!matchesDepartment) {
      excluded.add(label)
      return
    }
    if (matchesName && matchesSite) labels.set(label, [...(labels.get(label) ?? []), source])
    if (matchesName) institutions.add(site)
    if (matchesSite) postings.add(name)
  }
  for (const row of catalogue?.core ?? []) {
    // Legacy elective summaries describe a requirement, not an institution.
    const { institution: site, name } = corePostingParts(row)
    if (site && row.posting) offer(site, name, row.posting, row.source, row.department)
  }
  for (const row of catalogue?.electives ?? []) offer(row.institution, row.elective, `${row.institution} ${row.elective}`, row.source, row.department)
  const matchesPosting: PostingMatcher | undefined = institution || department || posting ? (label, status, source) => {
    if (posting === leaveFilter) return status === 'loa'
    const offers = labels.get(label)
    if (status !== 'posting' || !offers) return false
    return !excluded.has(label) || offers.some(offer => sameSource(offer, source))
  } : undefined

  return { departments: [...departments].sort(), institutions: [...institutions].sort(), postings: [...postings].sort(), matchesPosting }
}

export function filterAssignedResidents(residents: Resident[], draft: DraftSchedule | null, review?: HistoryReview, matches?: PostingMatcher) {
  if (!matches) return residents
  return residents.filter(resident => groupPostings(draftPostings(resident, draft, review?.completed_months))
    .some(block => matchesPostingBlock(block, matches, review?.entries)))
}

export function matchesPostingBlock(block: PostingBlock, matches: PostingMatcher, entries?: HistoryEntry[]) {
  const display = postingDisplay(block, entries)
  return matches(display.label, block[0].status, display.catalogueSource)
}
