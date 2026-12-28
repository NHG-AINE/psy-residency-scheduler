import type { DraftSchedule } from '../lib/draft-schedule'
import { draftTiming } from '../lib/draft-timing'
import { useDetailsPopover } from '../lib/use-details-popover'

export default function DraftTimingDetails({ draft, elapsedSeconds, duration }: {
  draft: DraftSchedule; elapsedSeconds: number; duration: string
}) {
  const { id, panel, trigger, open, position, onToggle } = useDetailsPopover({ maxWidth: 430, align: 'right' })
  const phases = draftTiming(draft)
  return <>
    <span className="draft-timer">Generated in <button ref={trigger} type="button" className="draft-timing-trigger" popoverTarget={id}
      aria-haspopup="dialog" aria-expanded={open} aria-label={`Generated in ${duration}. View generation timing`}
      onClick={position}>{duration}</button></span>
    <div ref={panel} id={id} popover="auto" role="dialog" aria-labelledby={`${id}-title`}
      className="request-popover draft-timing" onToggle={onToggle}>
      <header><h3 id={`${id}-title`}>Generation timing</h3>
        <button type="button" className="request-close" popoverTarget={id} popoverTargetAction="hide" aria-label="Close generation timing">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" /></svg>
        </button>
      </header>
      <div className="timing-total"><div><strong>{elapsedSeconds.toFixed(1)}<span> s</span></strong><small>total elapsed</small></div>
        {draft.wall_time_seconds !== undefined && <small>{draft.wall_time_seconds.toFixed(1)} s solver time</small>}
      </div>
      <div className="timing-bar" aria-hidden="true">{phases.map((phase, index) => <span key={phase.id}
        className={phase.complete ? '' : 'timing-limited'}
        style={{ flexGrow: phase.seconds, animationDelay: `${index * 35}ms` }} />)}</div>
      <ol className="timing-stages">{phases.map((phase) => <li key={phase.id} className={phase.complete ? '' : 'timing-limited'}>
        <span>{phase.label}</span><span>{phase.seconds.toFixed(1)} s</span>
      </li>)}</ol>
    </div>
  </>
}
