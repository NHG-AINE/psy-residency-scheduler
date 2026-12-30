import { monthIndex, postingRemarkKey, sameSource } from './workbook.ts'
import type { Resident, Source } from './workbook.ts'
import type { CatalogueEntry, HistoryEntry } from './history-review.ts'
import { resolvedCatalogueTarget } from './history-review.ts'

export type PostingBlock = Resident['postings']

export function groupPostings(postings: Resident['postings'], remarks?: Record<string, string>, valueMode: 'posting' | 'all' = 'posting'): PostingBlock[] {
  const blocks: PostingBlock[] = []
  for (const posting of postings) {
    const block = blocks[blocks.length - 1]
    const previous = block?.[block.length - 1]
    if (previous && !remarks?.[postingRemarkKey(posting.source, posting.month)]
      && previous.status === posting.status && previous.draft === posting.draft && previous.draftCategory === posting.draftCategory && previous.unresolvedDraft === posting.unresolvedDraft
      && (previous.draftBlockStart === posting.draftBlockStart || (posting.status === 'loa' && previous.draftBlockStart && posting.draftBlockStart))
      && (previous.value === posting.value || (valueMode === 'posting' && posting.status !== 'posting'))
      && monthIndex(posting.month) === monthIndex(previous.month) + 1) {
      block.push(posting)
    } else {
      blocks.push([posting])
    }
  }
  return blocks
}

export function postingHistoryEntry(posting: Resident['postings'][number], entries: HistoryEntry[]) {
  return entries.find((candidate) => candidate.months.some((month, index) => {
      const source = candidate.sources[index]
      return month.month === posting.month && month.value === posting.value
        && source?.sheet === posting.source.sheet && source.row === posting.source.row && source.column === posting.source.column
    }))
}

type PostingDisplay = {
  label: string; catalogueSource?: Source; canonical: boolean; unresolvedDraft?: boolean; markers: string[]
}

export function postingDisplay(block: PostingBlock, entries?: HistoryEntry[], catalogue?: CatalogueEntry[]): PostingDisplay {
  return resolvePostingBlock(block, entries, catalogue).display
}

export function resolvePostingBlock(block: PostingBlock, entries: HistoryEntry[] = [], catalogue?: CatalogueEntry[]): {
  display: PostingDisplay; target?: CatalogueEntry
} {
  if (block[0].unresolvedDraft) return { display: { label: 'Unresolved', canonical: false, unresolvedDraft: true, markers: [] } }
  const status = block[0].status
  if (status === 'requirements_completed') return { display: { label: 'Requirements completed', canonical: false, markers: [] } }
  const original = status === 'loa' ? 'LOA' : status === 'blank' ? 'Unallocated' : block[0].value || 'Unallocated'
  if (block.every((posting) => posting.draft)) {
    return { display: { label: original, catalogueSource: block[0].draftSource, canonical: true,
      markers: block[0].draftCategory === 'elective' ? ['Elective'] : [] } }
  }
  if (status !== 'posting') return { display: { label: original, canonical: false, markers: [] } }
  const manualOffering = block.find(posting => posting.manual_offering)?.manual_offering ?? undefined
  const targets = block.map((posting) => {
    if (posting.manual_custom) return null
    const entry = postingHistoryEntry(posting, entries)
    const target = entry ? resolvedCatalogueTarget(entry.review) : null
    const offering = posting.manual_offering
    if (!offering || (target && sameSource(offering, target.source) && offering.column === target.source.column)) return target
    return catalogue?.find(item => sameSource(offering, item.source) && offering.column === item.source.column)
  })
  const target = targets[0]
  if (!target || targets.some((candidate) => candidate?.key !== target.key || candidate.signature !== target.signature)) {
    return { display: { label: original, ...(manualOffering ? { catalogueSource: manualOffering } : {}), canonical: false, markers: [] } }
  }
  const markers = []
  if (target.category === 'elective') markers.push('Elective')
  if (/\bremediation\b/i.test(block[0].value || '')) markers.push('Remediation')
  return { display: { label: target.label, catalogueSource: target.source, canonical: true, markers }, target }
}

export function postingCategory(display: PostingDisplay, status: Resident['postings'][number]['status']) {
  if (display.unresolvedDraft) return 'unresolved'
  if (status === 'loa') return 'loa'
  if (status === 'blank') return 'unallocated'
  if (status === 'requirements_completed') return 'requirements_completed'
  if (!display.canonical) return 'unresolved'
  return display.markers.includes('Elective') ? 'elective' : 'core'
}
