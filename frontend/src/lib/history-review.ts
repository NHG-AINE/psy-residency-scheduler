import { apiFetch } from './auth.ts'
import { isWorkbook } from './workbook.ts'
import type { Source, Workbook } from './workbook'

export type CatalogueEntry = {
  key: string; signature: string; source: Source; category: 'core' | 'elective'
  residency_year: string | null; label: string
}
export type MonthValue = { month: string; value: string }
export type HistoryEntry = {
  id: string; name: string | null; mcr: string | null; recorded_year: string | null
  months: MonthValue[]; sources: Source[]
  match: { status: string; reasons: string[]; candidates: (CatalogueEntry & { year_context: string })[]; selected_candidate?: CatalogueEntry | null }
  review: { status: string; reasons: string[]; target: CatalogueEntry | null; requirement_year: string | null }
}
export type RecordedCompletion = { source: Source; months: string[] }
export type HistoryReview = { entries: HistoryEntry[]; catalogue: CatalogueEntry[]; completed_months?: RecordedCompletion[] }
export type ScheduleLabels = { data: HistoryReview }
export type DisplayedScheduleLabels = ScheduleLabels & { workbook: Workbook; revision: Workbook }

export function scheduleLabelState(labels: DisplayedScheduleLabels | undefined, workbook: Workbook | null,
  revision: Workbook | null) {
  const display = labels?.workbook === workbook ? labels.data : undefined
  return { display, current: labels?.revision === revision ? display : undefined }
}

export async function evaluateHistory(workbook: Workbook, signal?: AbortSignal, scope: 'history' | 'schedule' = 'history'): Promise<HistoryReview> {
  let response: Response
  try { response = await apiFetch('/api/history-review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ workbook, scope }), signal }) } catch {
    throw new Error('Could not reach the backend for historical posting matching. Check the connection and retry.')
  }
  const data = await response.json().catch(() => null)
  if (!response.ok || !isHistoryReview(data)) {
    throw new Error(typeof data?.detail === 'string' ? data.detail : 'Historical posting matching failed. Re-import the workbook or retry.')
  }
  return data
}

function isHistoryReview(data: HistoryReview | null): data is HistoryReview {
  return !!data && [data.entries, data.catalogue].every(Array.isArray)
    && (data.completed_months === undefined || Array.isArray(data.completed_months))
}

const computedImportFields = new Set(['match_status', 'matched_resident_source', 'catalogue_match', 'is_intake_placeholder', 'slot_id'])

export async function prepareYear(workbook: Workbook, target_year: number, signal: AbortSignal): Promise<{ workbook: Workbook; labels: HistoryReview }> {
  const { annual_sheets, requests, postings } = workbook
  let response: Response
  try {
    response = await apiFetch('/api/prepare-year', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target_year, annual_sheets, requests, postings },
        (key, value) => computedImportFields.has(key) ? undefined : value),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    })
  } catch {
    signal.throwIfAborted()
    throw new Error('Could not prepare the planning year. Check the backend connection and try again.')
  }
  const data = await response.json().catch(() => null)
  if (!response.ok || !isWorkbook(data?.workbook) || data.workbook.target_year !== target_year || !isHistoryReview(data.labels)) {
    throw new Error(typeof data?.detail === 'string' ? data.detail : 'The backend returned unexpected planning year data. Please try again.')
  }
  return data
}

export const reviewReasons: Record<string, string> = {
  explicit_elective: 'Explicit elective label', mixed_recorded_years: 'Recorded R-years do not identify one preferred match',
  recorded_year_unknown: 'Recorded R-year missing', catalogue_year_unknown: 'Catalogue year missing', mixed_catalogue_years: 'More than one catalogue requirement year',
  core_elective_ambiguity: 'Could be core or elective', requirement_year_review: 'Catalogue year differs from recorded R-year',
  catalogue_alternatives: 'Other catalogue alternatives retained',
  earlier_year_fallback: 'Recognized in an earlier catalogue year',
  no_catalogue_match: 'No exact catalogue label', multiple_catalogue_candidates: 'Several catalogue matches',
  custom_posting: 'Custom posting without a catalogue match',
  catalogue_reference_changed: 'Selected catalogue reference is missing or changed',
  remediation_credit_review: 'Remediation posting',
  no_earlier_year_context: 'No earlier residency year is available for remediation matching',
}
export const reasonLabel = (reason: string) => reviewReasons[reason] || reason.replaceAll('_', ' ')

export function resolvedCatalogueTarget(review: HistoryEntry['review']): CatalogueEntry | null {
  return ['automatic_match', 'credit_review_required'].includes(review.status) ? review.target : null
}
