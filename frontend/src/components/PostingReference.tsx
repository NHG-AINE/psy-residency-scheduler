import { Fragment, useId, useRef, useState } from 'react'
import type { Workbook } from '../lib/workbook'
import { corePostingParts, matchesPostingReference, postingReferenceYears, sourceLabel } from '../lib/workbook'
import { IssueChevron } from './ImportIssues'
import SearchField from './SearchField'

type Category = 'Core' | 'Electives'
const categories: Category[] = ['Core', 'Electives']

function show(value: string | number | null | undefined) {
  const text = String(value ?? '').trim()
  return text && text.toLowerCase() !== 'unknown' ? text : '-'
}

export default function PostingReference({ workbook }: { workbook: Workbook }) {
  const [category, setCategory] = useState<Category>('Core')
  const [year, setYear] = useState('')
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState('')
  const id = useId()
  const tabs = useRef<HTMLDivElement>(null)
  const core = category === 'Core'
  const corePostings = workbook.postings.core.filter(posting =>
    [posting.posting, posting.duration_months, posting.max, posting.remarks].some(value => String(value ?? '').trim()))
  const electives = workbook.postings.electives ?? []
  const postings = core ? corePostings : electives
  const years = postingReferenceYears(postings)
  const selectedYear = years.includes(year) ? year : ''
  const found = postings.filter(posting => matchesPostingReference(posting, selectedYear, query))

  function selectCategory(next: Category) {
    setCategory(next)
    setExpanded('')
    setYear('')
  }

  return <div className="posting-reference">
    <div className="search-toolbar">
      <div ref={tabs} className="posting-tabs" role="tablist" aria-label="Posting type">{categories.map((item, index) =>
        <button key={item} type="button" role="tab" id={`${id}-${item}`} aria-controls={`${id}-panel`} aria-selected={category === item}
          tabIndex={category === item ? 0 : -1} onClick={() => selectCategory(item)} onKeyDown={event => {
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? categories.length - 1
              : event.key === 'ArrowRight' ? (index + 1) % categories.length
                : event.key === 'ArrowLeft' ? (index + categories.length - 1) % categories.length : -1
            if (next < 0) return
            event.preventDefault()
            selectCategory(categories[next])
            tabs.current?.querySelectorAll('button')[next]?.focus()
          }}>{item}</button>)}</div>
      <SearchField id="posting-search" label="Search postings" placeholder="Posting, institution or department" value={query} onChange={setQuery} />
      <label>Residency year<select value={selectedYear} onChange={event => setYear(event.target.value)}>
        <option value="">All years</option>{years.map(value => <option key={value} value={value}>{show(value)}</option>)}
      </select></label>
      <p className="resident-count" role="status">{found.length} {found.length === 1 ? 'posting' : 'postings'}</p>
    </div>
    <div id={`${id}-panel`} role="tabpanel" aria-labelledby={`${id}-${category}`} tabIndex={0}>
      {found.length ? <div className="workspace-panel table-scroll"><table className="posting-reference-table">
        <caption className="sr-only">{core ? 'Core posting reference' : 'Elective catalogue'}</caption>
        <thead><tr><th scope="col">Posting</th><th scope="col">Institution</th><th scope="col">Year</th>
          {core && <><th scope="col">Months</th><th scope="col">Max</th></>}
        </tr></thead>
        <tbody>{found.map((posting, index) => {
          const corePosting = 'posting' in posting ? posting : null
          const { institution, name } = 'posting' in posting ? corePostingParts(posting) : { institution: posting.institution, name: posting.elective }
          const key = sourceLabel(posting.source)
          const open = expanded === key
          const detailId = `${id}-row-${index}`
          const remarks = 'posting' in posting ? [posting.remarks] : posting.remarks.map(remark => remark.text)
          return <Fragment key={key}>
            <tr className={open ? 'posting-reference-open' : undefined}>
              <th scope="row"><button className="posting-reference-toggle" type="button" aria-expanded={open} aria-controls={open ? detailId : undefined}
                aria-label={`${show(name)} at ${show(institution)}`}
                onClick={() => setExpanded(open ? '' : key)}>{show(name)}<IssueChevron /></button></th>
              <td>{show(institution)}</td><td>{show(posting.residency_year)}</td>
              {corePosting && <><td>{show(corePosting.duration_months)}</td><td>{show(corePosting.max)}</td></>}
            </tr>
            {open && <tr id={detailId}><td colSpan={core ? 5 : 3} className="posting-reference-detail">
              <dl>
                <div><dt>Department</dt><dd>{show(posting.department)}</dd></div>
                <div><dt>Remarks</dt><dd>{remarks.length ? remarks.map((remark, index) => <p key={index}>{show(remark)}</p>) : '-'}</dd></div>
              </dl>
            </td></tr>}
          </Fragment>
        })}</tbody>
      </table></div> : <p className="workspace-panel empty-note">{postings.length ? `No ${core ? 'core postings' : 'electives'} match these filters.` : `No ${core ? 'core posting reference' : 'elective catalogue'} was found.`}</p>}
    </div>
  </div>
}
