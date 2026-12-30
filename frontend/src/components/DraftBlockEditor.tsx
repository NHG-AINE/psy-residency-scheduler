import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { dragMonthRange, gripMonthAt, gripRange, nearestMonth } from '../lib/month-range-drag'
import type { HeldMonthControl, MonthSelectionStore } from '../lib/month-range-drag'
import './ScheduleEditor.css'
import { draftPostingChoices, draftSwapOutcome, monthRanges } from '../lib/draft-schedule'
import type { DraftChangeIssue, DraftChangeResult, DraftEditOption, DraftSchedule } from '../lib/draft-schedule'
import type { ManualChange, ManualReview } from '../lib/manual-schedule'
import { clearPostingMonths, rangeRemarkEdit } from '../lib/manual-schedule'
import type { DraftBlock } from '../lib/use-draft-block-editing'
import { monthLabel, sameSource } from '../lib/workbook'
import type { Source } from '../lib/workbook'
import { draftWarningLines } from '../lib/draft-warning-copy'

function positionPanel(panel: HTMLElement, anchor: HTMLElement) {
  const { clientWidth: width, clientHeight: height } = document.documentElement
  const rect = anchor.getBoundingClientRect()
  const box = panel.getBoundingClientRect()
  const below = height - rect.bottom
  const above = rect.top
  const top = below >= box.height + 8 || below >= above ? rect.bottom + 8 : rect.top - box.height - 8
  panel.style.top = `${Math.max(12, Math.min(top, height - box.height - 12))}px`
  panel.style.left = `${Math.max(12, Math.min(rect.left, width - box.width - 12))}px`
}

function DraftIssueMessages({ issues }: { issues: DraftChangeIssue[] }) {
  if (!issues.length) return null
  const lines = draftWarningLines(issues)
  const text = ({ title, description }: typeof lines[number]) => <>{title && <strong>{title}: </strong>}{description}</>
  if (lines.length === 1) return <p className={lines[0].severity}>{text(lines[0])}</p>
  return <ul className="draft-issue-list">
    {lines.map((line, index) => <li key={index} className={line.severity}>{text(line)}</li>)}
  </ul>
}

function EditorWarnings({ issues }: { issues: DraftChangeIssue[] }) {
  const training = issues.filter(issue => issue.code === 'incomplete_training')
  const capacity = issues.filter(issue => issue.code === 'capacity_overflow')
  const other = issues.filter(issue => issue.code !== 'incomplete_training' && issue.code !== 'capacity_overflow')
  return [
    { title: 'Training gaps', items: training },
    { title: 'Capacity exceeded', items: capacity },
    { title: 'Other effects', items: other },
  ].map(({ title, items }) => items.length > 0 && <div className="schedule-editor-warning" key={title}>
    <strong>{title}</strong>
    <DraftIssueMessages issues={items.slice(0, 1)} />
    {items.length > 1 && <details>
      <summary>{items.length - 1} more</summary>
      <DraftIssueMessages issues={items.slice(1)} />
    </details>}
  </div>)
}

export function DraftMoveFeedback({ anchor, kind, checking, preview, proposal, crossesCutoff, onApply, onDismiss }: {
  anchor: HTMLElement; kind: 'swap' | 'insert'; checking: boolean; preview: DraftChangeResult | null; proposal?: string; crossesCutoff?: boolean
  onApply: () => void; onDismiss: () => void
}) {
  const id = useId()
  const panel = useRef<HTMLDivElement>(null)
  const dismissButton = useRef<HTMLButtonElement>(null)
  const issues = preview?.issues ?? []
  const blocked = !checking && (!preview || draftSwapOutcome(preview) !== 'warning')
  const action = kind === 'swap' ? 'swap' : 'move'
  const title = checking ? `Checking the ${action}…`
    : blocked ? (kind === 'swap' ? 'Swap blocked' : 'Move blocked') : `Review ${action} warning${issues.length > 1 ? 's' : ''}`
  useLayoutEffect(() => {
    const popup = panel.current
    if (!popup || !anchor.isConnected) return
    popup.showPopover()
    const position = () => positionPanel(popup, anchor)
    position()
    const observer = new ResizeObserver(position)
    observer.observe(popup)
    window.addEventListener('resize', position)
    document.addEventListener('scroll', position, true)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
      document.removeEventListener('scroll', position, true)
      popup.hidePopover()
    }
  }, [anchor])
  useLayoutEffect(() => {
    if (!checking) dismissButton.current?.focus({ preventScroll: true })
  }, [checking])
  useLayoutEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      onDismiss()
    }
    document.addEventListener('keydown', handleEscape)
    return () => document.removeEventListener('keydown', handleEscape)
  }, [onDismiss])
  return <div ref={panel} popover="manual" role="dialog" className={`draft-block-editor draft-swap-feedback${blocked ? ' hard' : ''}`}
    aria-labelledby={`${id}-title`} aria-describedby={`${id}-details`}>
    <h3 id={`${id}-title`}>{title}</h3>
    <div id={`${id}-details`} className="draft-editor-feedback">
      {proposal && <p className={crossesCutoff ? 'draft-move-proposal' : 'sr-only'}>Proposed arrangement. {proposal}</p>}
      {checking ? null : issues.length ? <DraftIssueMessages issues={issues} /> : <p>Could not apply this {action}. Try again.</p>}
    </div>
    <footer>
      <button type="button" ref={dismissButton} className="button button-secondary" onClick={onDismiss}>{blocked ? 'Dismiss' : 'Cancel'}</button>
      {!checking && !blocked && <button type="button" className="button" onClick={onApply}>Apply {action}</button>}
    </footer>
  </div>
}

export function ScheduleRangeSelection({ selection, dates, months, onHold }: {
  selection: MonthSelectionStore; dates: string[]; months: string[]; onHold: (held: HeldMonthControl | null) => void
}) {
  const { range, held } = useSyncExternalStore(selection.subscribe, selection.snapshot)
  const included = months.filter(month => month >= range[0] && month <= range[1])
  if (!included.length) return null
  const first = included.includes(range[0])
  const last = included.includes(range[1])
  const heldEdge = held?.edge && (range[0] < held.anchor ? 'first' : range[1] > held.anchor ? 'last' : held.edge)
  return <div className="schedule-edit-selection" data-first={first} data-last={last}
    data-flipped={heldEdge !== held?.edge || undefined} data-year-end={range[1] === dates.at(-1) || undefined} style={{
    left: `${months.indexOf(included[0]) / months.length * 100}%`,
    right: `${(months.length - months.indexOf(included.at(-1)!) - 1) / months.length * 100}%`,
  }}>{(['first', 'last'] as const).map(edge => (edge === 'first' ? first : last) &&
    <button key={edge} type="button" className={`schedule-edit-grip ${edge}`} data-held={heldEdge === edge || undefined}
      aria-label={edge === 'first' ? 'Adjust first month' : 'Adjust last month'}
      onPointerDown={event => {
        const row = event.currentTarget.closest('tr')
        if (!row) return
        // Keep the month boundaries fixed if the grip is grabbed during entry.
        for (const animation of row.closest('.schedule-editor-layout')?.getAnimations() ?? []) animation.finish()
        const cells = [...row.querySelectorAll<HTMLTableCellElement>('[data-posting-month]')]
        const points = cells.flatMap(cell => {
          const rect = cell.getBoundingClientRect()
          const start = dates.indexOf(cell.dataset.postingMonth!)
          return dates.slice(start, start + cell.colSpan).map((month, index) => ({
            month, x: rect.left + rect.width * (index + .5) / cell.colSpan,
          }))
        })
        const initial = points.find(point => point.month === range[edge === 'first' ? 0 : 1])
        const anchor = range[edge === 'first' ? 1 : 0]
        const fixed = points.find(point => point.month === anchor)
        if (!initial || !fixed) return
        const grid = row.closest('.schedule')
        const scrollLeft = grid?.scrollLeft ?? 0
        const startX = event.clientX
        const cancel = dragMonthRange(event, row, {
          monthAt: x => gripMonthAt(points, edge, initial, fixed, startX, x + (grid?.scrollLeft ?? 0) - scrollLeft),
          update: month => selection.select(gripRange(dates, edge, anchor, month)),
          onDrag: active => onHold(active ? { edge, anchor } : null),
          onCancel: () => selection.select(range),
        })
        if (cancel) selection.trackDrag(cancel)
      }}
      onKeyDown={event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        const index = edge === 'first' ? 0 : 1
        const next = dates[dates.indexOf(range[index]) + (event.key === 'ArrowLeft' ? -1 : 1)]
        if (!next) return
        const grip = event.currentTarget
        const row = grip.closest('tr')
        const anchor = range[1 - index]
        const movedEdge = next < anchor ? 'first' : next > anchor ? 'last' : edge
        selection.select(gripRange(dates, edge, anchor, next))
        requestAnimationFrame(() => {
          const focused = document.activeElement
          if ((!grip.isConnected && focused === document.body) || (movedEdge !== edge && focused === grip)) {
            row?.querySelector<HTMLButtonElement>(`.schedule-edit-grip.${movedEdge}`)?.focus({ preventScroll: true })
          }
        })
      }} />
  )}</div>
}

export default function DraftBlockEditor({ block, months, reviewedMonths, blankMonths, selection, onHold, options, current, years, checking, preview, error,
  remarkAt, onReview, onRemark, onApply, onClose }: {
  block: DraftBlock; months: string[]; selection: MonthSelectionStore; onHold: (held: HeldMonthControl | null) => void
  blankMonths: string[]
  reviewedMonths: DraftSchedule['residents'][number]['months']
  options: DraftEditOption[]; current?: Source; years: string; checking: boolean; preview: ManualReview | null; error: string
  remarkAt: (month: string) => string | undefined; onRemark: (remarks: Record<string, string>) => void
  onReview: (change: ManualChange) => void; onApply: (change: ManualChange, remarks: Record<string, string>, review: ManualReview) => void; onClose: () => void
}) {
  const id = useId()
  const panel = useRef<HTMLDialogElement>(null)
  const choices = draftPostingChoices(options, years)
  const original = choices.find(choice => choice.offers.some(offer => sameSource(offer.source, current) && offer.source.column === current?.column))
  const initialSite = original ? JSON.stringify(current) : ''
  const [action, setAction] = useState<ManualChange['action']>('remarks')
  const mode = action === 'remarks' ? block.leave ? 'loa' : 'posting' : action === 'custom' || action === 'restore' ? 'posting' : action
  const [posting, setPosting] = useState<string | null>(null)
  const [site, setSite] = useState<string | null>(null)
  const [custom, setCustom] = useState('')
  const [remarkDrafts, setRemarkDrafts] = useState<Record<string, string>>({})
  const keyboardAnchor = useRef<string | null>(null)
  const { range: [first, last], held } = useSyncExternalStore(selection.subscribe, selection.snapshot)
  const interrupted = [...new Set(reviewedMonths.flatMap(({ month, interrupted }) =>
    interrupted && month >= first && month <= last ? [interrupted.label] : []))]
  const dragging = held !== null
  const brushEnd = held && !held.edge ? (first === held.anchor ? last : first) : null
  const selectedPosting = posting ?? original?.key ?? ''
  const selectedSite = site ?? initialSite
  const offers = choices.find(choice => choice.key === selectedPosting)?.offers ?? []
  const option = offers.find(offer => JSON.stringify(offer.source) === selectedSite)
  const change: ManualChange = { resident: block.source, start: first, through: last, action, offering: option?.source, custom: custom.trim() }
  if (action === 'clear') {
    const clearMonths = clearPostingMonths(months, first, last, blankMonths)
    if (clearMonths.length) {
      change.start = clearMonths[0]
      change.through = clearMonths.at(-1)!
      change.clear_months = clearMonths
    } else change.action = 'remarks'
  }
  const changedRange = first !== block.visibleMonths[0] || last !== block.visibleMonths.at(-1)
  if (action === 'remarks' && changedRange) {
    if (block.leave) change.action = 'loa'
    else if (option) change.action = 'posting'
  }
  const remarkOnly = change.action === 'remarks'
  const remark = rangeRemarkEdit(first, last, block.visibleMonths[0], !remarkOnly && action !== 'clear', remarkAt, remarkDrafts)
  const ready = (remarkOnly ? Object.keys(remark.updates).length > 0
    : change.action === 'posting' ? !!option : change.action === 'custom' ? !!change.custom : change.action !== 'restore' || interrupted.length > 0)
  const signature = ready && !remarkOnly && !dragging ? JSON.stringify(change) : ''
  const submit = useRef(onReview)
  useLayoutEffect(() => { submit.current = onReview })
  useEffect(() => {
    if (!signature) return
    const timer = window.setTimeout(() => submit.current(JSON.parse(signature)), 170)
    return () => clearTimeout(timer)
  }, [signature])
  useLayoutEffect(() => {
    const dialog = panel.current!
    const compact = window.matchMedia('(max-width: 760px)')
    function open() {
      dialog.close()
      if (compact.matches) dialog.showModal()
      else dialog.show()
      dialog.focus({ preventScroll: true })
    }
    open()
    compact.addEventListener('change', open)
    return () => {
      compact.removeEventListener('change', open)
      dialog.close()
    }
  }, [])
  const close = useRef(onClose)
  useLayoutEffect(() => { close.current = onClose })
  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); close.current() }
    }
    document.addEventListener('keydown', handleEscape)
    return () => document.removeEventListener('keydown', handleEscape)
  }, [])
  const verified = !!signature && preview?.signature === signature
  const issues = verified ? preview.issues : []

  return <dialog className="schedule-editor" ref={panel} aria-labelledby={id}>
    <header>
      <div><h3 id={id}>Edit schedule</h3><p>{block.name} &#183; {monthRanges(months.filter(month => month >= first && month <= last))}</p></div>
      <button type="button" className="draft-editor-close" aria-label="Close posting editor" onClick={onClose}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" /></svg>
      </button>
    </header>
    <div className="schedule-month-brush" role="group" aria-label="Select months" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) keyboardAnchor.current = null
    }}>
      {months.map(month => <button type="button" key={month} data-month={month} data-held={month === brushEnd || undefined}
        aria-label={monthLabel(month)} aria-pressed={month >= first && month <= last}
        onClick={event => {
          if (event.detail !== 0) return
          const anchor = event.shiftKey ? (keyboardAnchor.current ??= first) : (keyboardAnchor.current = month)
          selection.select(anchor <= month ? [anchor, month] : [month, anchor])
        }}
        onPointerDown={event => {
          // Measure the brush at its resting position even if it is grabbed mid-entry.
          for (const animation of panel.current?.getAnimations() ?? []) animation.finish()
          const brush = event.currentTarget.parentElement!
          const points = [...brush.querySelectorAll<HTMLElement>('[data-month]')].map(button => {
            const rect = button.getBoundingClientRect()
            return { month: button.dataset.month!, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
          })
          const scroller = panel.current
          const scrollTop = scroller?.scrollTop ?? 0
          const priorAnchor = keyboardAnchor.current
          const cancel = dragMonthRange(event, brush, {
            initial: month, onDrag: active => onHold(active ? { anchor: month } : null),
            monthAt: (x, y) => nearestMonth(points, x, y + (scroller?.scrollTop ?? 0) - scrollTop),
            update: end => selection.select(month <= end ? [month, end] : [end, month]),
            onCancel: () => { keyboardAnchor.current = priorAnchor; selection.select([first, last]) },
          })
          if (cancel) { keyboardAnchor.current = month; selection.trackDrag(cancel) }
        }}>{monthLabel(month).split(' ')[0]}</button>)}
    </div>
    <form onSubmit={event => {
      event.preventDefault()
      if (dragging) return
      if (remarkOnly && ready) onRemark(remark.updates)
      else if (verified && preview.draft && !checking) onApply(change, remark.updates, preview)
    }}>
      <div className="schedule-editor-types" role="group" aria-label="Assignment type">
        {(['posting', 'loa', 'clear'] as const).map(type => <button type="button" key={type}
          aria-pressed={mode === type} onClick={() => {
            setAction(type)
            if (type === 'posting') { setPosting(''); setSite('') }
          }}>{type === 'loa' ? 'LOA' : type === 'clear' ? 'Clear' : 'Posting'}</button>)}
      </div>
      {mode === 'posting' && <>
        {action === 'restore' ? <p className="text-sm">{interrupted.join(', ') || 'The selected months have no interrupted postings.'}</p> : <>
          <label>Posting<select value={selectedPosting} onChange={event => {
            setPosting(event.target.value); setSite(''); setAction(event.target.value === 'custom' ? 'custom' : 'posting')
          }}>
            <option value="">Choose a posting</option>
            {choices.map(choice => <option key={choice.key} value={choice.key}>{choice.label}</option>)}
            <option value="custom">Custom posting…</option>
          </select></label>
          {selectedPosting === 'custom' && <label>Posting label<input value={custom} onChange={event => setCustom(event.target.value)} maxLength={255} /></label>}
          {!!offers.length && <label>Institution<select value={selectedSite} onChange={event => { setSite(event.target.value); setAction('posting') }}>
            <option value="">Choose an institution</option>
            {offers.map(offer => <option key={JSON.stringify(offer.source)} value={JSON.stringify(offer.source)}>
              {offer.institution}{offers.filter(other => other.institution === offer.institution).length > 1 ? ` (${offer.residency_year})` : ''}
            </option>)}
          </select></label>}
        </>}
      </>}
      {mode === 'loa' && interrupted.length > 0 && <button type="button" className="button button-secondary" onClick={() => setAction('restore')}>
        Restore interrupted {interrupted.length === 1 ? 'posting' : 'postings'}
      </button>}
      <label>Remarks<textarea rows={4} placeholder="Add a remark…" value={remark.text}
        onChange={event => { const text = event.target.value; setRemarkDrafts(drafts => ({ ...drafts, [remark.month]: text })) }} /></label>
      <div className="draft-editor-feedback" role="status">
        {!dragging && (remarkOnly
          ? action === 'clear' && !ready && <p>{first === last ? 'The selected month is already blank.' : 'The selected months are already blank.'}</p>
          : checking ? <p>Checking this change…</p> : error ? <p className="hard">{error}</p> : <EditorWarnings issues={issues} />)}
      </div>
      <footer><button type="button" className="button button-secondary" onClick={onClose}>Cancel</button>
        <button type="submit" className="button" disabled={dragging || (remarkOnly ? !ready : !verified || checking || !preview.draft)}>{issues.length ? 'Save anyway' : 'Save changes'}</button></footer>
    </form>
  </dialog>
}

export function DraftBlockFlagIcon() {
  return <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2 15 14H1Z" /><path d="M8 6v4m0 2v.5" /></svg>
}

export function DraftWarningDetails({ issues }: { issues: DraftChangeIssue[] }) {
  const blocked = issues.some((issue) => issue.severity === 'hard')
  const title = blocked ? 'Change blocked' : issues.length > 1 ? 'Draft warnings' : 'Draft warning'
  return <div><strong>{title}</strong><DraftIssueMessages issues={issues} /></div>
}
