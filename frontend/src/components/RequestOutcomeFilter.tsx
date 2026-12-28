import { requestStatusLabels, requestTotals } from '../lib/draft-schedule'
import type { DraftSchedule, RequestStatus } from '../lib/draft-schedule'

export default function RequestOutcomeFilter({ draft, selected, onChange, disabled }: {
  draft: DraftSchedule | null; selected: RequestStatus | null; onChange: (status: RequestStatus | null) => void; disabled: boolean
}) {
  const { met, not_met, pending } = requestTotals(draft)
  const total = met + not_met + pending
  if (!total && !selected) return null
  return <label className="request-outcome-filter">Request outcome
    <select value={selected ?? ''} disabled={disabled} onChange={(event) => onChange((event.target.value || null) as RequestStatus | null)}>
      <option value="">All request outcomes ({total})</option>
      <option value="met">{requestStatusLabels.met} ({met})</option>
      <option value="not_met">{requestStatusLabels.not_met} ({not_met})</option>
      {(pending > 0 || selected === 'pending') && <option value="pending">{requestStatusLabels.pending} ({pending})</option>}
    </select>
  </label>
}
