import type { ImportIssue } from '../lib/workbook'
import { sourceLabel } from '../lib/workbook'
import type { ReactNode } from 'react'

export function IssueChevron() {
  return <svg className="issue-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
}

function IssueList({ issues }: { issues: ImportIssue[] }) {
  return <ul className="issue-list">{issues.map((issue, index) => <li key={index}>
    <details className="import-issue">
      <summary><span className="issue-copy"><strong>{issue.title || 'Import issue'}</strong><span>{issue.message}</span></span><IssueChevron /></summary>
      {issue.records ? <div className="table-scroll"><table className="issue-table"><caption className="sr-only">{issue.title || 'Recorded identities'}</caption><thead><tr><th scope="col">Recorded name</th><th scope="col">MCR</th><th scope="col">Source</th></tr></thead><tbody>{issue.records.map((record, row) => <tr key={row}><td>{record.name?.trim() ? record.name : 'Missing'}</td><td>{record.mcr?.trim() ? record.mcr : 'Missing'}</td><td>{sourceLabel(record.source)}</td></tr>)}</tbody></table></div>
        : <p className="source">{sourceLabel(issue.source)}</p>}
    </details>
  </li>)}</ul>
}

export function IssueCategory({ title, count, open, children }: { title: string; count: number; open?: boolean; children: ReactNode }) {
  if (!count) return null
  return <details className="workspace-panel issue-panel disclosure-panel" open={open}>
    <summary>{title} <span className="issue-panel-count">{count}</span></summary>
    <div className="review-content">{children}</div>
  </details>
}

const importCategories = {
  missing_mcr: 'Missing MCR numbers',
  missing_name: 'Missing resident names',
  duplicate_mcr: 'Duplicate MCR numbers',
  conflicting_identity: 'Conflicting resident identities',
  duplicate_intake_placeholder: 'Duplicate intake placeholders',
  unclear_intake: 'Incoming residents',
  excess_intake: 'Intake above programme limit',
  unmatched_request: 'Unmatched requests',
} as Record<string, string>

export default function ImportIssues({ issues, warnings }: { issues: ImportIssue[]; warnings: string[] }) {
  const grouped = new Map<string, ImportIssue[]>()
  for (const issue of issues) {
    if (issue.code === 'unmapped_posting') continue
    const title = importCategories[issue.code] ?? 'Workbook warnings'
    const group = grouped.get(title)
    if (group) group.push(issue)
    else grouped.set(title, [issue])
  }
  if (warnings.length) grouped.set('Workbook warnings', grouped.get('Workbook warnings') ?? [])
  return [...grouped].map(([title, records]) => <IssueCategory key={title} title={title} count={records.length + (title === 'Workbook warnings' ? warnings.length : 0)}>
    <IssueList issues={records} />
    {title === 'Workbook warnings' && warnings.length > 0 && <ul className="issue-list">{warnings.map((warning, index) => <li className="workbook-warning" key={index}>{warning}</li>)}</ul>}
  </IssueCategory>)
}
