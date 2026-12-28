import { useId, useState } from 'react'
import { postingWarningCategories } from '../lib/posting-warnings'
import type { PostingWarning, postingWarnings } from '../lib/posting-warnings'
import type { Workbook } from '../lib/workbook'
import ImportIssues, { IssueCategory, IssueChevron } from './ImportIssues'
import SearchField from './SearchField'

function WarningCategory({ title, warnings, initialQuery, open }: {
  title: string; warnings: PostingWarning[]; initialQuery: string; open: boolean
}) {
  const searchId = useId()
  const [query, setQuery] = useState(initialQuery)
  const [page, setPage] = useState(0)
  const search = query.trim().toLowerCase()
  const found = warnings.filter(({ label, residents }) => !search || label.toLowerCase().includes(search)
    || [...residents.values()].some(({ name, mcr }) => `${name ?? ''} ${mcr ?? ''}`.toLowerCase().includes(search)))
  const pages = Math.max(1, Math.ceil(found.length / 25))
  const currentPage = Math.min(page, pages - 1)
  const visible = found.slice(currentPage * 25, (currentPage + 1) * 25)
  return <IssueCategory title={title} count={warnings.length} open={open}>
    {(warnings.length > 12 || initialQuery) && <div className="posting-filters">
      <SearchField id={searchId} label={`Search ${title.toLowerCase()}`} placeholder="Resident, MCR or original label" value={query}
        onChange={value => { setQuery(value); setPage(0) }} />
    </div>}
    {visible.length ? <div className="table-scroll"><table className="history-warning-table">
      <caption className="sr-only">{title}</caption>
      <thead><tr><th scope="col">Recorded posting</th><th scope="col">Reason</th><th scope="col">Affected residents</th></tr></thead>
      <tbody>{visible.map(({ label, reasons, residents }) => <tr key={label}>
        <th scope="row" className="history-original">{label || 'Missing'}</th>
        <td><ul>{[...reasons].map(reason => <li key={reason}>{reason}</li>)}</ul></td>
        <td>{residents.size ? <details className="posting-source-locations affected-residents">
          <summary><span>{residents.size} {residents.size === 1 ? 'resident' : 'residents'}</span><IssueChevron /></summary>
          <ul className="issue-list">{[...residents].map(([key, { name, mcr, periods }]) => <li key={key}>
            <strong>{name || 'Name missing'}</strong><small>{mcr || 'MCR missing'}</small>
            <small>{[...periods].join(', ')}</small>
          </li>)}</ul>
        </details> : '?'}</td>
      </tr>)}</tbody>
    </table></div> : <p className="muted">No posting warnings match this search.</p>}
    {pages > 1 && <div className="history-pagination">
      <p>{found.length} labels · Page {currentPage + 1} of {pages}</p>
      <div><button className="button button-secondary" type="button" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Previous</button>
        <button className="button button-secondary" type="button" disabled={currentPage + 1 === pages} onClick={() => setPage(currentPage + 1)}>Next</button></div>
    </div>}
  </IssueCategory>
}

export default function HistoricalPostingWarnings({ workbook, groups, initialQuery, initiallyOpen }: {
  workbook: Workbook; groups: ReturnType<typeof postingWarnings>['categories']; initialQuery: string; initiallyOpen: boolean
}) {
  const hasIssues = Object.values(groups).some(category => category.size) || workbook.issues?.some(issue => issue.code !== 'unmapped_posting') || workbook.warnings.length
  return <>
    {Object.entries(postingWarningCategories).map(([category, title]) =>
      <WarningCategory key={category} title={title} warnings={[...groups[category as keyof typeof groups].values()]}
        initialQuery={initialQuery} open={initiallyOpen} />)}
    <ImportIssues issues={workbook.issues ?? []} warnings={workbook.warnings} />
    {!hasIssues && <p className="muted">No issues found.</p>}
  </>
}
