import { postingRemarkKey, type Resident } from './workbook.ts'
import type { HistoryEntry } from './history-review.ts'
import { resolvedCatalogueTarget } from './history-review.ts'

export type PostingBlock = Resident['postings']
const monthIndex = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7))

export function groupPostings(postings: Resident['postings'], remarks?: Record<string, string>): PostingBlock[] {
  const blocks: PostingBlock[] = []
  for (const posting of postings) {
    const block = blocks[blocks.length - 1]
    const previous = block?.[block.length - 1]
    if (previous && !remarks?.[postingRemarkKey(posting.source, posting.month)]
      && previous.status === posting.status && previous.draft === posting.draft && previous.draftCategory === posting.draftCategory && previous.draftBlockStart === posting.draftBlockStart && previous.unresolvedDraft === posting.unresolvedDraft
      && (posting.status !== 'posting' || previous.value === posting.value)
      && monthIndex(posting.month) === monthIndex(previous.month) + 1) {
      block.push(posting)
    } else {
      blocks.push([posting])
    }
  }
  return blocks
}

export type PostingLabelMode = 'original' | 'catalogue'
export const DEFAULT_POSTING_LABEL_MODE: PostingLabelMode = 'catalogue'

export function postingHistoryEntry(posting: Resident['postings'][number], entries: HistoryEntry[]) {
  return entries.find((candidate) => candidate.months.some((month, index) => {
      const source = candidate.sources[index]
      return month.month === posting.month && month.value === posting.value
        && source?.sheet === posting.source.sheet && source.row === posting.source.row && source.column === posting.source.column
    }))
}

export function postingDisplay(block: PostingBlock, mode: PostingLabelMode = DEFAULT_POSTING_LABEL_MODE, entries: HistoryEntry[] = []) {
  if (block[0].unresolvedDraft) return { label: 'Unresolved', canonical: false, unresolvedDraft: true, markers: [] as string[] }
  const status = block[0].status
  if (status === 'requirements_completed') return { label: 'Requirements completed', canonical: false, markers: [] as string[] }
  const original = status === 'loa' ? 'LOA' : status === 'blank' ? 'Unallocated' : block[0].value || 'Unallocated'
  if (block.every((posting) => posting.draft)) return { label: original, catalogueSource: block[0].draftSource, canonical: true, markers: block[0].draftCategory === 'elective' ? ['Elective'] : [] as string[] }
  if (mode === 'original' || status !== 'posting') return { label: original, canonical: false, markers: [] as string[] }
  const targets = block.map((posting) => {
    const entry = postingHistoryEntry(posting, entries)
    return entry ? resolvedCatalogueTarget(entry.review) : null
  })
  const target = targets[0]
  if (!target || targets.some((candidate) => candidate?.key !== target.key || candidate.signature !== target.signature)) {
    return { label: original, canonical: false, markers: [] as string[] }
  }
  const markers = []
  if (target.category === 'elective') markers.push('Elective')
  if (/\bremediation\b/i.test(block[0].value || '')) markers.push('Remediation')
  return { label: target.label, catalogueSource: target.source, canonical: true, markers }
}

export function postingCategory(display: ReturnType<typeof postingDisplay>, status: Resident['postings'][number]['status']) {
  if (display.unresolvedDraft) return 'unresolved'
  if (status === 'loa') return 'loa'
  if (status === 'blank') return 'unallocated'
  if (status === 'requirements_completed') return 'requirements_completed'
  if (!display.canonical) return 'unresolved'
  return display.markers.includes('Elective') ? 'elective' : 'core'
}
