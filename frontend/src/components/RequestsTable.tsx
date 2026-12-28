import { Fragment, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { filterRequestRows, isUsableDraft, requestStatusLabels } from '../lib/draft-schedule'
import type { DraftSchedule } from '../lib/draft-schedule'
import { sameSource, sourceLabel } from '../lib/workbook'
import type { Source, Workbook } from '../lib/workbook'
import { IssueChevron } from './ImportIssues'
import { RequestOutcomeDetails } from './RequestDetails'
import SearchField from './SearchField'

function RequestRemarks({ text }: { text: string }) {
  const id = useId()
  const paragraph = useRef<HTMLParagraphElement>(null)
  const [expanded, setExpanded] = useState(false)
  const [overflowing, setOverflowing] = useState(false)

  useLayoutEffect(() => {
    const element = paragraph.current
    if (!element) return
    function measure() {
      if (!element?.clientWidth) return
      const lineHeight = parseFloat(getComputedStyle(element).lineHeight)
      setOverflowing(element.scrollHeight > Math.ceil(2 * lineHeight))
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [text])

  return <>
    <p id={id} ref={paragraph} className="request-row-remarks" data-collapsed={!expanded}>{text}</p>
    {overflowing && <button className="request-remarks-toggle" type="button" aria-expanded={expanded} aria-controls={id}
      onClick={() => setExpanded(!expanded)}>{expanded ? 'Show less' : 'Show more'}</button>}
  </>
}

export default function RequestsTable({ workbook, draft, yearPicker, onFind }: {
  workbook: Workbook; draft: DraftSchedule | null; yearPicker: ReactNode; onFind: (source: Source) => void
}) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('')
  const [expanded, setExpanded] = useState('')
  const detailId = useId()
  const hasDraft = isUsableDraft(draft)
  const outcomes = hasDraft ? draft.residents.flatMap(person => person.requests ?? []) : []
  const selected = outcomes.length ? filter : ''
  const search = query.trim().toLocaleLowerCase()
  const matching = workbook.requests.filter(request => request.posting_request?.trim()
    && [request.name, request.mcr, request.posting_request].join(' ').toLocaleLowerCase().includes(search))
  const requests = filterRequestRows(matching, outcomes, selected)

  return <>
    <div className="search-toolbar">
      {yearPicker}
      <SearchField id="Requests-search" label="Search requests" placeholder="Name, MCR or posting" value={query} onChange={setQuery} />
      {outcomes.length > 0 && <label>Request outcome<select value={selected} onChange={event => setFilter(event.target.value)}>
        <option value="">All outcomes</option>
        {Object.entries(requestStatusLabels).map(([status, label]) => <option key={status} value={status}>{label}</option>)}
      </select></label>}
      {(query || selected) && <button className="clear-filters" type="button" onClick={() => { setQuery(''); setFilter('') }}>Clear filters</button>}
      <p className="resident-count" role="status">{requests.length} {requests.length === 1 ? 'request' : 'requests'}</p>
    </div>
    {requests.length ? <div className="workspace-panel table-scroll"><table className={hasDraft ? 'requests-table' : 'requests-table requests-with-remarks'}>
      <caption className="sr-only">{hasDraft ? 'Workbook posting requests and draft outcomes' : 'Workbook posting requests and remarks'}</caption>
      <thead><tr><th scope="col">Resident</th><th scope="col">Request</th><th scope="col" className="request-period-column"><span>Period</span></th><th scope="col">{hasDraft ? 'Outcome' : 'Remarks'}</th></tr></thead>
      <tbody>{requests.map(({ request, outcome, selected: alternativeSelected }, index) => {
        const key = sourceLabel(request.source)
        const id = `${detailId}-${index}`
        const resident = request.match_status === 'matched' && workbook.residents.find(person => sameSource(person.source, request.matched_resident_source))
        const name = request.name || 'Name missing'
        const open = hasDraft && expanded === key
        const remarks = request.remarks?.trim()
        const expandable = !!(remarks || alternativeSelected !== undefined || outcome?.reason || outcome?.assigned?.length
          || (outcome?.status === 'not_met' && outcome.capacity?.length))
        const outcomeLabel = outcome && (outcome.alternatives && outcome.status !== 'met'
          ? `Group ${requestStatusLabels[outcome.status].toLowerCase()}` : requestStatusLabels[outcome.status])
        const outcomeText = outcome ? <span className={`request-status ${outcome.status}`}>{outcomeLabel}</span>
          : <span className="muted"><span aria-hidden="true">—</span><span className="sr-only">{hasDraft ? 'No draft outcome' : 'No remarks'}</span></span>
        return <Fragment key={key}>
          <tr className={open && expandable ? 'request-open' : undefined}>
            <th scope="row">
              {resident ? <button className="request-resident-link" type="button" onClick={() => onFind(resident.source)}>
                {name}<span className="sr-only">, view schedule</span>
              </button> : name}
              {request.mcr && <small>{request.mcr}</small>}
              {request.match_status !== 'matched' && <small className="request-status pending">{request.match_status === 'ambiguous' ? 'Ambiguous identity' : request.match_status === 'unmatched' ? 'Unmatched resident' : 'Identity unresolved'}</small>}
            </th>
            <td>{request.posting_request}<small className="request-period-inline">{request.period || '—'}</small></td>
            <td className="request-period-column"><span>{request.period || '—'}</span></td>
            <td>{!hasDraft ? remarks ? <RequestRemarks text={remarks} /> : outcomeText
              : expandable ? <button className="request-row-toggle" type="button" aria-expanded={open} aria-controls={open ? id : undefined}
              aria-label={`${outcomeLabel ? `${outcomeLabel}, details` : 'Remarks'} for ${request.posting_request}, ${name}`}
              onClick={() => setExpanded(open ? '' : key)}>
              {outcome ? outcomeText : 'Remarks'}<IssueChevron />
            </button> : outcomeText}</td>
          </tr>
          {open && expandable && <tr id={id}><td className="request-row-detail" colSpan={4}>
            {alternativeSelected !== undefined && outcome?.status !== 'met' && <p>{alternativeSelected ? 'Selected alternative' : 'Alternative not selected'}</p>}
            {outcome ? <RequestOutcomeDetails row={outcome} inTable remarks={request.remarks} />
              : remarks && <dl><dt>Remarks</dt><dd className="request-row-remarks">{request.remarks}</dd></dl>}
          </td></tr>}
        </Fragment>
      })}</tbody>
    </table></div> : <p className="workspace-panel empty-note">No requests match these filters.</p>}
  </>
}
