import { groupPostings } from '../lib/posting-blocks'
import { monthLabel, sameSource, type AnnualSheet, type Source } from '../lib/workbook'

export default function ResidentHistory({ histories, residentSource }: { histories: AnnualSheet[]; residentSource: Source }) {
  const matched = histories
    .map(history => ({ ...history, residents: history.residents.filter(person => sameSource(residentSource, person.matched_resident_source)) }))
    .filter(history => history.residents.length > 0)
    .sort((a, b) => b.year - a.year)

  if (!matched.length) return <p className="muted">No matching history.</p>

  return <div className="resident-year-groups">
    {matched.map(({ year, sheet, residents }) => <details className="resident-year-group disclosure-panel" key={sheet}>
      <summary>{year}–{year + 1}</summary>
      <table className="resident-history-table">
        <caption className="sr-only">Posting history for {year}–{year + 1}</caption>
        <thead><tr><th scope="col">Period</th><th scope="col">Posting</th><th scope="col">Duration (months)</th></tr></thead>
        {residents.map(person => <tbody key={person.source.row}>
          {groupPostings(person.postings.toSorted((a, b) => a.month.localeCompare(b.month)), undefined, 'all').map(([first, ...continuation], periodIndex) => {
            const last = continuation.at(-1)
            const label = first.status === 'loa' ? 'LOA' : first.status === 'blank' ? 'No entry' : first.value
            return <tr key={periodIndex}>
              <td>{monthLabel(first.month)}{last && ` – ${monthLabel(last.month)}`}</td>
              <th scope="row" className="history-posting">
                {first.status === 'loa' ? <span className="posting-value loa">{label}</span> : label}
              </th>
              <td>{continuation.length + 1}</td>
            </tr>
          })}
          {person.remarks && <tr><td colSpan={3} className="history-remarks">{person.remarks}</td></tr>}
        </tbody>)}
      </table>
    </details>)}
  </div>
}
