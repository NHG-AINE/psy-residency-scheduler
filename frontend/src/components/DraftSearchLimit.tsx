import { useId } from 'react'
import { MAX_SEARCH_SECONDS } from '../lib/draft-schedule'

export default function DraftSearchLimit({ value, onChange, invalid, disabled }: {
  value: string; onChange: (value: string) => void; invalid: boolean; disabled: boolean
}) {
  const errorId = useId()
  return <div className="draft-limit-field">
    <label className="draft-search-limit">Search limit (seconds)
      <input type="number" inputMode="numeric" min={1} max={MAX_SEARCH_SECONDS} step={1} required
        value={value} onChange={event => onChange(event.target.value)} disabled={disabled}
        aria-invalid={invalid} aria-describedby={invalid ? errorId : undefined} />
    </label>
    {invalid && <p id={errorId} className="draft-limit-error" role="alert">Enter 1 to {MAX_SEARCH_SECONDS} whole seconds.</p>}
  </div>
}
