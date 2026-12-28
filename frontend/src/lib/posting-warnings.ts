import { reasonLabel } from './history-review'
import { monthLabel, sourceLabel } from './workbook'
import type { Resident, Source, Workbook } from './workbook'
import { groupPostings } from './posting-blocks'
import type { PostingBlock } from './posting-blocks'

export const postingWarningCategories = {
  unmatched: 'Unrecognised postings',
  ambiguous: 'Ambiguous posting matches',
  unresolved: 'Other unresolved postings',
} as const

type Category = keyof typeof postingWarningCategories
type AffectedResident = { name: string | null; mcr: string | null; periods: Set<string> }
export type PostingWarning = { label: string; reasons: Set<string>; residents: Map<string, AffectedResident> }

const identityIssues = new Set(['missing_mcr', 'missing_name', 'duplicate_mcr', 'conflicting_identity'])
const rowKey = (source: Source) => JSON.stringify([source.sheet, source.row, source.slot_id])
const labelSourceKey = (label: string, source: Source) => JSON.stringify([label, sourceLabel(source)])

function warningCategory(status: string): Category {
  return status === 'unmatched' || status === 'ambiguous' ? status : 'unresolved'
}

function annualResidents(workbook: Workbook) {
  return (workbook.annual_sheets ?? [...workbook.histories, { residents: workbook.residents }]).flatMap(sheet => sheet.residents)
}

export function postingWarnings(workbook: Workbook, edited = workbook) {
  const categories: Record<Category, Map<string, PostingWarning>> = { unmatched: new Map(), ambiguous: new Map(), unresolved: new Map() }
  const blockedRows = new Set((workbook.issues ?? []).flatMap(issue =>
    identityIssues.has(issue.code) ? (issue.records ?? []).map(record => rowKey(record.source)) : []))
  const identityKey = ({ name, mcr, source, match_status }: Resident) => {
    const normalizedName = name?.trim().replace(/\s+/g, ' ').toLowerCase()
    const normalizedMcr = mcr?.trim().replace(/\s+/g, ' ').toUpperCase()
    return normalizedName && normalizedMcr && !blockedRows.has(rowKey(source)) && (workbook.annual_sheets || match_status !== 'ambiguous')
      ? JSON.stringify([normalizedName, normalizedMcr]) : rowKey(source)
  }
  function warning(category: Category, label: string): PostingWarning {
    const group = categories[category]
    if (!group.has(label)) group.set(label, { label, reasons: new Set(), residents: new Map() })
    return group.get(label)!
  }
  // Current imports include per-cell matches on every annual sheet.
  const importIssues = workbook.annual_sheets ? [] : (workbook.issues ?? []).filter(issue => issue.code === 'unmapped_posting')
  const importedLabels = new Set(importIssues.flatMap(issue => (issue.values ?? []).map(value => value ?? '')))
  const rawReferences = new Set<string>()
  const rawLabels = new Set<string>()
  if (importedLabels.size) {
    for (const resident of annualResidents(workbook)) {
      for (const posting of resident.postings) {
        if (!posting.value || !importedLabels.has(posting.value)) continue
        rawLabels.add(posting.value)
        rawReferences.add(labelSourceKey(posting.value, posting.source))
      }
    }
  }
  for (const issue of importIssues) {
    issue.values?.forEach((value, index) => {
      const label = value ?? ''
      const source = issue.sources?.[index]
      if (source ? rawReferences.has(labelSourceKey(label, source)) : rawLabels.has(label)) return
      warning('unmatched', label).reasons.add(reasonLabel('no_catalogue_match'))
    })
  }
  const catalogue = new Map([
    ...edited.postings.core.map(row => [sourceLabel(row.source), row.posting] as const),
    ...(edited.postings.electives ?? []).map(row => [sourceLabel(row.source), `${row.institution} ${row.elective}`] as const),
  ])
  const affected = new Set<string>()
  for (const resident of annualResidents(edited)) {
    if (resident.source.kind === 'intake_placeholder') continue
    const records = new Map<PostingWarning, PostingBlock>()
    for (const posting of resident.postings) {
      const { value, status, manual_offering, manual_custom } = posting
      if (status !== 'posting' || !value || (manual_offering && catalogue.get(sourceLabel(manual_offering)) === value)) continue
      const match = manual_offering ? { status: 'needs_review', reasons: ['catalogue_reference_changed'] }
        : manual_custom ? { status: 'unmatched', reasons: ['custom_posting'] }
          : posting.catalogue_match ?? (importedLabels.has(value) ? { status: 'unmatched', reasons: ['no_catalogue_match'] } : undefined)
      if (!match || match.status === 'matched') continue
      const item = warning(warningCategory(match.status), value)
      for (const reason of match.reasons) item.reasons.add(reasonLabel(reason))
      const existing = records.get(item)
      if (existing) existing.push(posting)
      else records.set(item, [posting])
    }
    if (!records.size) continue
    const key = identityKey(resident)
    affected.add(key)
    for (const [item, postings] of records) {
      if (!item.residents.has(key)) item.residents.set(key, { name: resident.name, mcr: resident.mcr, periods: new Set() })
      const periods = item.residents.get(key)!.periods
      for (const block of groupPostings(postings)) {
        const start = monthLabel(block[0].month)
        const end = monthLabel(block.at(-1)!.month)
        periods.add(start === end ? start : `${start} – ${end}`)
      }
    }
  }
  return { categories, hasForResident: (resident: Resident) => affected.has(identityKey(resident)) }
}
