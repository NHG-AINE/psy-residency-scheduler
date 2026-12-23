import type { ScheduleCorrections } from './manual-schedule'
import { apiFetch } from './auth.ts'
import { draftPostings, type DraftSchedule } from './draft-schedule.ts'
import { groupPostings, postingDisplay } from './posting-blocks.ts'
import type { PostingMatcher } from './schedule-filters.ts'
import { monthlyBreakdown } from './monthly-breakdown.ts'
import type { PostingRemarks, Workbook } from './workbook'
import type { HistoryReview, ReviewStore } from './history-review'

async function requestExport(path: string, form: FormData, signal?: AbortSignal) {
  let response: Response
  try {
    const timeout = AbortSignal.timeout(60_000)
    response = await apiFetch(path, { method: 'POST', body: form, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
  } catch {
    throw new Error('Could not export Excel. Check the connection and retry.')
  }
  if (!response.ok) {
    const data = await response.json().catch(() => null)
    throw new Error(typeof data?.detail === 'string' ? data.detail : 'Excel export failed. Retry.')
  }
  return response
}

function exportForm(file: File, targetYear: number, draft: DraftSchedule | null, remarks?: PostingRemarks, corrections?: ScheduleCorrections) {
  const form = new FormData()
  form.append('originalFile', file)
  form.append('target_year', String(targetYear))
  if (remarks) form.append('remarks', JSON.stringify(remarks))
  if (corrections && Object.keys(corrections).length) form.append('corrections', JSON.stringify(corrections))
  if (draft) form.append('draft', JSON.stringify({ ...draft, edit_baseline: undefined }))
  return form
}

export async function exportCurrentWorkbook(file: File, workbook: Workbook, draft: DraftSchedule | null,
  labels: Pick<HistoryReview, 'entries' | 'completed_months'>, signal?: AbortSignal, remarks?: PostingRemarks,
  rowFilter?: { sheet: string; rows: number[] },
  filter?: { workbook: Workbook; draft: DraftSchedule | null; labels: HistoryReview; matchesPosting: PostingMatcher; hide: boolean },
  corrections?: ScheduleCorrections
): Promise<{ blob: Blob; retainedResidents: string[] }> {
  // The selected year can differ from the latest year that receives the draft.
  const selected = filter ?? { workbook, draft, labels }
  const hidden = filter?.hide ? filter.workbook.residents.flatMap(resident =>
    groupPostings(draftPostings(resident, filter.draft, filter.labels.completed_months),
      remarks?.[filter.workbook.target_sheet ?? '']).flatMap(block => {
      const display = postingDisplay(block, 'catalogue', filter.labels.entries)
      return filter.matchesPosting(display.label, block[0].status, display.catalogueSource)
        ? [] : block.map(({ month }) => `${resident.source.row}:${month}`)
    })) : undefined
  const breakdown = Object.fromEntries(['R1', 'R2', 'R3', 'R4', 'R5'].map(year => [
    year, monthlyBreakdown(selected.workbook, selected.draft, selected.labels.entries, year,
      selected.labels.completed_months, filter?.matchesPosting).map(group => ({
      label: group.label, counts: group.counts,
      institutions: group.institutions.map(site => ({
        label: site.label, counts: site.counts,
        overflows: site.overflows.map(({ month, assigned, max }) => ({ month, assigned, max })),
      })),
    })),
  ]))
  const form = exportForm(file, workbook.target_year, draft, remarks, corrections)
  form.append('breakdown', JSON.stringify(breakdown))
  if (rowFilter) form.append('row_filter', JSON.stringify({ ...rowFilter, hidden, filteredBreakdown: !!filter }))
  const response = await requestExport('/api/export', form, signal)
  const retained: unknown = JSON.parse(response.headers.get('X-Export-Retained-Residents') || '[]')
  if (!Array.isArray(retained) || !retained.every((name) => typeof name === 'string')) throw new Error('Excel export warnings could not be read. Retry.')
  return { blob: await response.blob(), retainedResidents: retained }
}

export async function prepareNextWorkbook(file: File, targetYear: number, store: ReviewStore, draft: DraftSchedule | null, signal?: AbortSignal, remarks?: PostingRemarks, corrections?: ScheduleCorrections) {
  const form = exportForm(file, targetYear, draft, remarks, corrections)
  form.append('store', JSON.stringify(store))
  const response = await requestExport('/api/export/prepare-next-year', form, signal)
  return response.blob()
}

export function downloadWorkbook(blob: Blob, originalName: string, targetYear?: number, kind: 'Draft' | 'Current' | 'Prepared' = 'Draft') {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = targetYear === undefined ? originalName : `${originalName.replace(/\.xlsx$/i, '')} - ${kind} ${targetYear}-${targetYear + 1}.xlsx`
  try {
    document.body.append(link)
    link.click()
  } finally {
    link.remove()
    // Let the browser consume the object URL before releasing it.
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
}
