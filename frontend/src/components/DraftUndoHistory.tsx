import { useEffect, useId, useRef, useState } from 'react'
import type { DraftUndoEntry } from '../lib/draft-edit-history'

function BlockedUndo() {
  const description = useId()
  const trigger = useRef<HTMLSpanElement>(null)
  const tooltip = useRef<HTMLSpanElement>(null)

  function position(anchor: HTMLSpanElement, tip: HTMLSpanElement) {
    const rect = anchor.getBoundingClientRect()
    tip.style.left = `${Math.max(8, rect.right - tip.offsetWidth)}px`
    tip.style.top = `${rect.top >= tip.offsetHeight + 8 ? rect.top - tip.offsetHeight : rect.bottom}px`
  }

  function show() {
    const anchor = trigger.current!
    const tip = tooltip.current!
    const open = anchor.closest('.draft-history')?.querySelector<HTMLElement>('.draft-history-blocked [role=tooltip]:popover-open')
    if (open !== tip) open?.hidePopover()
    if (!tip.matches(':popover-open')) tip.showPopover()
    position(anchor, tip)
  }

  useEffect(() => {
    const tip = tooltip.current!
    function dismiss(event: KeyboardEvent) {
      if (event.key === 'Escape' && !event.defaultPrevented && tip.matches(':popover-open')) {
        event.preventDefault()
        tip.hidePopover()
      }
    }
    function update() {
      if (!tip.matches(':popover-open')) return
      const anchor = trigger.current!
      const rect = anchor.getBoundingClientRect()
      const list = anchor.closest('.draft-history-list')?.getBoundingClientRect()
      if (anchor.matches(':focus-visible') && list && rect.bottom > list.top && rect.top < list.bottom) position(anchor, tip)
      else tip.hidePopover()
    }
    document.addEventListener('keydown', dismiss)
    document.addEventListener('scroll', update, true)
    window.addEventListener('resize', update)
    return () => {
      document.removeEventListener('keydown', dismiss)
      document.removeEventListener('scroll', update, true)
      window.removeEventListener('resize', update)
    }
  }, [])

  return <span ref={trigger} className="draft-history-blocked" tabIndex={0} aria-describedby={description}
    onPointerEnter={show} onFocus={show}
    onPointerLeave={event => { if (!event.currentTarget.matches(':focus-visible')) tooltip.current?.hidePopover() }}
    onBlur={event => { if (!event.currentTarget.matches(':hover')) tooltip.current?.hidePopover() }}>
    Can’t undo<span ref={tooltip} id={description} role="tooltip" popover="manual">A newer change affects some of the same months.</span>
  </span>
}

export default function DraftUndoHistory({ entries, hidden, disabled, latestOnly, status, onUndo }: {
  entries: DraftUndoEntry[]; hidden: boolean; disabled: boolean; latestOnly: boolean; status?: string; onUndo: (entry: DraftUndoEntry) => void
}) {
  const [view, setView] = useState<'latest' | 'expanded' | 'dismissed'>('latest')
  const [count, setCount] = useState(entries.length)
  if (count !== entries.length) {
    setCount(entries.length)
    if (entries.length > count || (entries.length === 1 && view === 'expanded')) setView('latest')
  }
  const expanded = view === 'expanded'
  const summary = `${count} ${count === 1 ? 'change' : 'changes'}`
  const panel = useRef<HTMLElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)

  function dismiss() {
    setView('dismissed')
    requestAnimationFrame(() => panel.current?.querySelector('button')?.focus({ preventScroll: true }))
  }

  useEffect(() => {
    const element = panel.current
    if (!expanded || hidden || !element) return
    let startedOutside = false
    const pointerDown = (event: PointerEvent) => {
      startedOutside = !event.composedPath().includes(element)
    }
    const click = (event: MouseEvent) => {
      if (startedOutside && event.detail && !event.composedPath().includes(element)) setView('latest')
    }
    document.addEventListener('pointerdown', pointerDown, true)
    document.addEventListener('click', click, true)
    return () => {
      document.removeEventListener('pointerdown', pointerDown, true)
      document.removeEventListener('click', click, true)
    }
  }, [expanded, hidden])

  useEffect(() => {
    if (hidden || disabled) return
    function keydown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      if (event.defaultPrevented || event.isComposing || event.shiftKey || event.altKey ||
        document.querySelector('dialog[open], [aria-modal="true"], [role="dialog"]:popover-open') ||
        (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.closest('input, textarea, select, [role="textbox"]')))) return
      if (view !== 'dismissed') {
        if (view === 'expanded') setView('latest')
        else dismiss()
      }
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [hidden, disabled, view])

  const close = <button type="button" className="draft-history-close" aria-label="Dismiss changes" onClick={dismiss}>×</button>
  function row(entry: DraftUndoEntry, index: number) {
    return <div className="draft-history-entry" key={count - index}>
      <div>{entry.name}<small>{entry.detail}</small></div>
      {index > 0 && !entry.target && entry.manualIndex === undefined
        ? entry.latestFirst ? <small>Undo newer changes first</small> : <BlockedUndo /> :
        <button type="button" aria-label={`Undo ${entry.detail} for ${entry.name}`} data-draft-undo
          disabled={disabled || (latestOnly && index > 0)} onClick={() => {
            if (expanded) toggle.current?.focus({ preventScroll: true })
            onUndo(entry)
          }}>Undo</button>}
      {!expanded && close}
    </div>
  }

  return <aside className="draft-history" aria-label="Posting changes" hidden={hidden} ref={panel}>
    {view === 'dismissed' ? <button type="button" className="draft-history-reopen" onClick={() => {
      setView('latest')
      requestAnimationFrame(() => panel.current?.querySelector('button')?.focus({ preventScroll: true }))
    }}>↶ {summary}</button> : <>
      {expanded ? <>
        <div className="draft-history-heading"><strong>Recent changes</strong>{close}</div>
        <div className="draft-history-list">{entries.map(row)}</div>
      </> : row(entries[0], 0)}
      {status && <p>{status}</p>}
      {count > 1 && <button type="button" className="draft-history-toggle" aria-expanded={expanded} ref={toggle}
        onClick={() => setView(expanded ? 'latest' : 'expanded')}>{summary}</button>}
    </>}
  </aside>
}
