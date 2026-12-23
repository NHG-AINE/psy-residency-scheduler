import { apiFetch } from './auth.ts'
export type WorkbookSource = { sheet: string; row: number; column?: string; kind?: never; slot_id?: never }
export type Source = WorkbookSource | { kind: 'intake_placeholder'; slot_id: string; sheet?: never; row?: never; column?: never }
export type Month = { month: string; date_range_text: string | null; source: Source }
export type Resident = {
  name: string | null; mcr: string | null; residency_year: string | null
  intake: string | null; mom_number: string | null; email: string | null
  remarks: string | null; source: Source
  is_intake_placeholder?: boolean; slot_id?: string
  match_status?: 'matched' | 'unmatched' | 'ambiguous'; matched_resident_source?: Source | null
  postings: { month: string; value: string | null; status: 'posting' | 'loa' | 'blank' | 'requirements_completed'; source: Source; draft?: true; unresolvedDraft?: true; draftSource?: Source; draftCategory?: 'core' | 'elective'; draftBlockStart?: string; manual_offering?: Source | null; manual_custom?: boolean }[]
}
export type Request = {
  name: string | null; mcr: string | null; email: string | null; intake: string | null
  residency_year: string | null; posting_request: string | null; period: string | null
  remarks: string | null; source: Source
  match_status?: 'matched' | 'unmatched' | 'ambiguous'; matched_resident_source?: Source | null
}
export type ImportIssue = {
  code: string; severity: 'warning' | 'info'; title?: string; message: string; source: Source
  records?: { name: string | null; mcr: string | null; source: Source }[]
  values?: string[]; sources?: Source[]
}
export type AnnualSheet = { year: number; sheet: string; months: Month[]; residents: Resident[] }
export type PostingRemarks = Record<string, Record<string, string>>

export function postingRemarkKey(source: Source, month: string) {
  return `${source.row}:${month}`
}

export type Workbook = {
  remarks?: PostingRemarks
  target_year: number; available_years: { year: number; sheet: string }[]
  target_sheet: string | null; months: Month[]; residents: Resident[]
  histories: AnnualSheet[]
  annual_sheets?: AnnualSheet[]
  incoming_intake?: { year: number; expected_size: number; total_count: number
    named_count: number; placeholder_count: number; resident_sources: Source[] }
  requests: Request[]
  postings: {
    core: { institution?: string; department?: string | null; residency_year: string | null; posting: string | null; duration_months: string | null; max: string | null; remarks: string | null; source: Source }[]
    electives?: { department?: string | null; residency_year: string; institution: string; elective: string
      remarks: { text: string; source: WorkbookSource }[]; source: WorkbookSource
      residency_year_source: WorkbookSource; institution_source: WorkbookSource }[]
    rows: { source: Source; cells: Record<string, string | null> }[]
  }
  warnings: string[]
  issues?: ImportIssue[]
}

export function workbookError(files: Pick<File, 'name' | 'size'>[]): string {
  if (files.length !== 1) return 'Choose one workbook at a time.'
  if (!/\.xlsx$/i.test(files[0].name)) return 'Choose an Excel workbook ending in .xlsx.'
  if (!files[0].size) return 'This file is empty. Choose a workbook with content.'
  if (files[0].size > 10 * 1024 * 1024) return 'Choose a workbook of 10 MB or smaller.'
  return ''
}

export async function importWorkbook(file: File, year?: number, signal?: AbortSignal): Promise<Workbook> {
  const body = new FormData()
  body.append('file', file)
  if (year !== undefined) body.append('target_year', String(year))
  let response: Response
  try {
    const timeout = AbortSignal.timeout(30_000)
    response = await apiFetch('/api/import', { method: 'POST', body, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  } catch (error: unknown) {
    signal?.throwIfAborted()
    if (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new Error('Workbook import timed out. Check the backend connection and try again.')
    }
    throw new Error('Could not reach the backend. Check the connection and try again.')
  }
  if (response.status === 429) throw new Error('Too many workbook imports. Please try again in a minute.')
  let result: unknown
  try { result = await response.json() } catch {
    throw new Error('The backend did not return valid JSON. Check the connection and try again.')
  }
  if (!response.ok) {
    const detail = (result as { detail?: unknown })?.detail
    throw new Error(typeof detail === 'string' ? detail : `Workbook import failed (HTTP ${response.status}). Choose a supported workbook and try again.`)
  }
  if (!isWorkbook(result)) throw new Error('The backend returned an unexpected workbook response. Check the connection and try again.')
  if (year !== undefined && result.target_year !== year) throw new Error('The backend returned data for a different planning year. Please try again.')
  return result
}

export function isWorkbook(value: unknown): value is Workbook {
  const workbook = value as Workbook | null
  return !(!workbook || typeof workbook !== 'object' || !Number.isInteger(workbook.target_year)
    || (workbook.annual_sheets !== undefined && !Array.isArray(workbook.annual_sheets))
    || (workbook.postings?.electives !== undefined && !Array.isArray(workbook.postings.electives))
    || ![workbook.residents, workbook.available_years, workbook.months, workbook.histories, workbook.requests, workbook.warnings, workbook.postings?.core, workbook.postings?.rows].every(Array.isArray))
}

export function sameSource(a: Source, b: Source | null | undefined): boolean {
  if (!b) return false
  if (a.kind || b.kind) return a.kind === b.kind && a.slot_id === b.slot_id
  return a.sheet === b.sheet && a.row === b.row
}

export function sourceLabel(source: Source): string {
  if (source.kind === 'intake_placeholder') return `App placeholder - ${source.slot_id}`
  return `${source.sheet} · ${source.column ? `${source.column}${source.row}` : `row ${source.row}`}`
}

const monthFormatter = new Intl.DateTimeFormat('en-SG', { month: 'short', year: '2-digit', timeZone: 'UTC' })

export function monthLabel(month: string): string {
  return monthFormatter.format(new Date(`${month}-01T00:00:00Z`))
}

export function groupIssuePostings(issue: ImportIssue): { value: string; sources: Source[] }[] {
  const groups = new Map<string, Source[]>()
  issue.values?.forEach((value, index) => {
    const sources = groups.get(value) || []
    const source = issue.sources?.[index] || issue.source
    if (!sources.some((existing) => existing.sheet === source.sheet && existing.row === source.row && existing.column === source.column)) sources.push(source)
    groups.set(value, sources)
  })
  return Array.from(groups, ([value, sources]) => ({ value, sources }))
}

type PostingReference = { department?: string | null; residency_year: string | null; posting?: string | null; elective?: string; institution?: string }

export function corePostingParts(row: PostingReference) {
  const label = row.posting?.trim() || ''
  if (row.institution) return { institution: row.institution, name: label.slice(row.institution.length).trim() }
  const legacy = label.match(/^([A-Z][A-Z0-9-]*)\s+(.+)$/)
  return legacy ? { institution: legacy[1], name: legacy[2] } : { institution: '', name: label }
}

export function postingReferenceYears(rows: PostingReference[]): string[] {
  return [...new Set(rows.map((row) => row.residency_year?.trim()).filter((year): year is string => !!year))].sort()
}

export function matchesPostingReference(row: PostingReference, year: string, query: string): boolean {
  const name = row.elective !== undefined ? `${row.institution || ''} ${row.elective}` : row.posting || ''
  return (!year || row.residency_year?.trim() === year) && [name, row.department].some(value =>
    value?.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
}
