import { useId, useLayoutEffect, useRef, useState, type MouseEvent } from 'react'
import { draftContinuationText, draftPostingChoices, draftSwapOutcome, monthRanges } from '../lib/draft-schedule'
import type { DraftChangeIssue, DraftChangeResult, DraftEditOption, RequestOutcome } from '../lib/draft-schedule'
import type { DraftBlock } from '../lib/use-draft-block-editing'
import { monthLabel, sameSource } from '../lib/workbook'
import type { Source } from '../lib/workbook'
import { RequestOutcomeDetails } from './RequestDetails'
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

function onBackdrop(event: MouseEvent<HTMLDialogElement>) {
  if (event.target !== event.currentTarget) return false
  const rect = event.currentTarget.getBoundingClientRect()
  return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom
}

export default function DraftBlockEditor({ block, options, current, years, checking, canApply, issues, onSelect, onLeave, onApply, onClose }: {
  block: DraftBlock & { request?: RequestOutcome; warnings: DraftChangeIssue[] }
  options: DraftEditOption[]; current?: Source; years: string; checking: boolean; canApply: boolean
  issues: DraftChangeIssue[]; onSelect: (option: DraftEditOption | null) => void; onApply: (text: string, change: boolean) => void; onClose: () => void
  onLeave: (from: string, through: string) => void
}) {
  const id = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const startedOnBackdrop = useRef(false)
  const choices = draftPostingChoices(options, years)
  const original = choices.find(choice => choice.offers.some(offer => sameSource(offer.source, current) && offer.source.column === current?.column))
  const [posting, setPosting] = useState(original?.key ?? '')
  const [site, setSite] = useState(original ? JSON.stringify(current) : '')
  const [remarks, setRemarks] = useState(block.remark)
  const [leave, setLeave] = useState(!!block.leave)
  const [from, setFrom] = useState(block.visibleMonths[0])
  const [through, setThrough] = useState(block.visibleMonths.at(-1)!)
  const range = block.visibleMonths.map(month => <option key={month} value={month}>{monthLabel(month)}</option>)
  const changingLeave = leave !== !!block.leave
  const changed = changingLeave || posting !== (original?.key ?? '') || site !== (original ? JSON.stringify(current) : '')
  const offers = choices.find((choice) => choice.key === posting)?.offers ?? []
  const picked = offers.find((offer) => JSON.stringify(offer.source) === site)
  const ready = changed ? (changingLeave || picked) && canApply && !checking : remarks.trim() !== block.remark
  const warning = issues.find(issue => issue.code === 'incomplete_training')
  function selectLeave(next: boolean, begin = from, end = through) {
    setLeave(next); setFrom(begin); setThrough(end)
    setPosting(original?.key ?? ''); setSite(original ? JSON.stringify(current) : '')
    if (next !== !!block.leave) onLeave(begin, end)
    else onSelect(null)
  }
  const continuation = block.continuation?.months ?? 0

  useLayoutEffect(() => {
    const panel = dialog.current
    if (!panel) return
    panel.showModal()
    panel.querySelector('textarea')?.focus({ preventScroll: true })
    return () => panel.close()
  }, [])

  return <dialog className="draft-block-editor" ref={dialog} aria-labelledby={`${id}-title`} aria-describedby={`${id}-context`}
    onCancel={(event) => { event.preventDefault(); onClose() }}
    onPointerDown={(event) => { startedOnBackdrop.current = onBackdrop(event) }}
    onClick={(event) => { if (startedOnBackdrop.current && onBackdrop(event)) onClose() }}>
    <header>
      <div><h3 id={`${id}-title`}>{block.editable ? 'Edit block' : block.label}</h3><p id={`${id}-context`}>{block.name} · {monthRanges(block.interrupted ? block.visibleMonths : block.months)}
        {continuation > 0 && !block.interrupted && !changingLeave && <><br />{block.months.length + continuation} training months. {draftContinuationText(continuation)}.</>}
      </p></div>
      <button type="button" className="draft-editor-close" aria-label="Close posting editor" onClick={onClose}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" /></svg>
      </button>
    </header>
    {(block.request || block.warnings.length > 0) && <div className="posting-status-tooltip mt-3 text-xs [@media(hover:hover)]:hidden">
      {block.request && <RequestOutcomeDetails row={block.request} />}
      {!!block.warnings.length && <DraftWarningDetails issues={block.warnings} />}
    </div>}
    <form onSubmit={(event) => { event.preventDefault(); if (ready) onApply(remarks.trim(), changed) }}>
      {block.editable && <>
      {changingLeave && <div className="grid grid-cols-2 gap-3">
        <label>From<select value={from} onChange={({ target: { value } }) => selectLeave(leave, value, value > through ? value : through)}>{range}</select></label>
        <label>Through<select value={through} onChange={({ target: { value } }) => selectLeave(leave, value < from ? value : from, value)}>{range}</select></label>
      </div>}
      <div className="mt-4 grid grid-cols-2 gap-1 rounded-full bg-stone-100 p-1" role="group" aria-label="Block type">
        {['Posting', 'LOA'].map(item => <button type="button" key={item} className="rounded-full py-2 text-sm aria-pressed:bg-stone-800 aria-pressed:text-white"
          aria-pressed={(item === 'LOA') === leave} onClick={() => { if ((item === 'LOA') !== leave) selectLeave(!leave) }}>{item}</button>)}
      </div>
      {block.interrupted && !leave ? <p className="mt-3 text-sm">{block.leave ? 'Restore' : 'Interrupted posting ·'} {block.interrupted}</p> : !leave && <>
      <label>Posting<select value={posting} onChange={(event) => {
        setPosting(event.target.value); setSite(''); onSelect(null)
      }}>
        <option value="">Choose a posting</option>
        {choices.map(({ key, label }) => <option value={key} key={key}>{label}</option>)}
      </select></label>
      {!!offers.length && <label className="draft-editor-institution">Institution<select value={site} onChange={(event) => {
        setSite(event.target.value)
        const option = offers.find((offer) => JSON.stringify(offer.source) === event.target.value)
        onSelect(option && (!sameSource(option.source, current) || option.source.column !== current?.column) ? option : null)
      }}>
        <option value="">Choose an institution</option>
        {offers.map((option) => {
          const key = JSON.stringify(option.source)
          const multiple = offers.filter((offer) => offer.institution === option.institution).length > 1
          return <option key={key} value={key}>{option.institution}{multiple ? ` (${option.residency_year})` : ''}</option>
        })}
      </select></label>}
      </>}
      {warning && <div className="draft-editor-feedback" role="status"><div className="rounded-lg bg-warning-bg p-3 text-warning">
        <strong className="flex items-center gap-2 [&_svg]:size-4 [&_svg]:fill-none [&_svg]:stroke-current [&_svg]:stroke-[1.5]"><DraftBlockFlagIcon />Incomplete training</strong>
        <p className="mt-1">{warning.message}</p><p>Other postings stay unchanged.</p>
      </div></div>}
      </>}
      <label>Remarks<textarea rows={4} placeholder="Add a remark…" value={remarks} onChange={event => setRemarks(event.target.value)} /></label>
      <div className="draft-editor-feedback" role="status">
        {checking && <p>Checking this change…</p>}
        <DraftIssueMessages issues={issues.filter(issue => issue !== warning)} />
      </div>
      <footer className="gap-2"><button type="button" className="button button-secondary" onClick={onClose}>Cancel</button>
        <button type="submit" className="button" disabled={!ready}>{changingLeave ? 'Apply change' : 'Save changes'}</button></footer>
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
