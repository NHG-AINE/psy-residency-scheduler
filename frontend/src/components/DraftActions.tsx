import { useId, useLayoutEffect, useRef, useState } from 'react'
import type { DraftState } from '../lib/use-draft-schedule'
import type { Source, Workbook } from '../lib/workbook'
import DraftReview from './DraftReview'
import DraftSearchLimit from './DraftSearchLimit'
import DraftTimer from './DraftTimer'
import ExportMenu from './ExportMenu'
import type { ExcelExport } from './ExportMenu'

type DraftAction = 'Generate' | 'Regenerate' | 'Discard'

export function LoadingDraftActions({ state }: { state: DraftState }) {
  return <div className="draft-actions">
    <button type="button" className="button button-secondary export-trigger">Export Excel
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
    </button>
    <div className="draft-generate-controls">
      <DraftSearchLimit {...state.searchLimit} disabled />
      <button type="button" className="button">Generate draft</button>
    </div>
  </div>
}

export default function DraftActions({ state, workbook, exportSummary, yearLabel, exporting, checkingUndo, loading, onExport, onUndo, onDiscard, onFind }: {
  state: DraftState; workbook: Workbook; exportSummary?: string; yearLabel: string; exporting: ExcelExport | null; checkingUndo: boolean; loading: boolean
  onUndo: () => void; onExport: (kind: ExcelExport) => void; onDiscard: () => void; onFind: (source: Source) => void
}) {
  const actions = useRef<HTMLDivElement>(null)
  const primary = useRef<HTMLButtonElement>(null)
  const exportButton = useRef<HTMLButtonElement>(null)
  const menuButton = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const menuId = useId()
  const focusAction = useRef(false)
  const press = useRef<{ input: 'pointer' | 'keyboard'; ready: boolean } | null>(null)
  const unavailable = exporting !== null || state.pending || checkingUndo
  const latestYear = Math.max(...workbook.available_years.map(({ year }) => year))
  const includeDraft = state.savedResult?.year === latestYear
  const pendingStop = state.cancelling || state.finishing
  useLayoutEffect(() => {
    if (!focusAction.current) return
    if (document.activeElement === document.body || actions.current?.contains(document.activeElement)) {
      primary.current?.focus({ preventScroll: true })
    }
    if (!state.busy) focusAction.current = false
  }, [state.busy, state.draft])

  useLayoutEffect(() => {
    const panel = menu.current
    const trigger = menuButton.current
    if (!panel || !trigger) return
    const content = panel.firstElementChild!
    function position() {
      if (!panel?.matches(':popover-open') || !trigger) return
      const { left, width, top, bottom } = trigger.getBoundingClientRect()
      const center = left + width / 2
      const maxLeft = document.documentElement.clientWidth - panel.offsetWidth - 8
      const x = Math.max(8, Math.min(center - panel.offsetWidth / 2, maxLeft))
      const below = window.innerHeight - bottom
      const above = below < content.scrollHeight + 20 && top > below
      panel.style.left = `${x}px`
      panel.style.setProperty('--pointer-x', `${center - x - panel.clientLeft}px`)
      panel.style.top = above ? 'auto' : `${bottom + 10}px`
      panel.style.bottom = above ? `${window.innerHeight - top + 10}px` : 'auto'
      panel.style.setProperty('--menu-height', `${Math.max(0, (above ? top : below) - 20)}px`)
      panel.dataset.side = above ? 'above' : 'below'
    }
    // Opening the popover and showing validation feedback both change its size.
    const observer = new ResizeObserver(position)
    observer.observe(content)
    const dismiss = () => panel.hidePopover()
    window.addEventListener('scroll', dismiss)
    window.addEventListener('resize', dismiss)
    return () => {
      observer.disconnect()
      window.removeEventListener('scroll', dismiss)
      window.removeEventListener('resize', dismiss)
    }
  }, [state.draft, state.busy, state.canGenerate])

  const warning = useRef<HTMLDialogElement>(null)
  const [action, setAction] = useState<DraftAction>('Generate')
  const hasCorrections = !!Object.keys(state.manual.corrections[workbook.target_sheet ?? ''] ?? {}).length
  const count = Object.keys(state.remarks[workbook.target_sheet ?? ''] ?? {}).length

  function confirm(next: DraftAction) {
    menu.current?.hidePopover()
    if (!count && !(next === 'Generate' && hasCorrections)) return apply(next)
    setAction(next)
    warning.current?.showModal()
  }

  function apply(next: DraftAction) {
    focusAction.current = true
    if (next === 'Discard') onDiscard()
    else void state.generate()
  }

  const exportMenu = <ExportMenu exportSummary={exportSummary} latestYear={latestYear} hasDraft={!!state.draft} includeDraft={includeDraft}
    disabled={state.pending || !!state.savedResult?.pendingLoa || checkingUndo || loading} exporting={exporting} onExport={onExport}
    buttonRef={state.draft ? primary : exportButton} />
  const undoButton = <button type="button" className="button button-secondary" disabled={unavailable || !state.canUndo}
    data-draft-undo onClick={onUndo}>Undo last change</button>
  return <div className={state.busy ? 'draft-actions is-generating' : 'draft-actions'} ref={actions}>
    <dialog ref={warning} className="draft-block-editor" aria-labelledby="warning-title" aria-describedby="warning-body">
      <h3 id="warning-title">{action} draft?</h3>
      <p className="mt-3" id="warning-body">
        {action === 'Generate' && hasCorrections && <>Generating a draft can replace edited postings for {yearLabel}. Discard the draft to return to your edited schedule. </>}
        {count > 0 && <>{action === 'Discard' ? 'Discarding this draft' : 'Generating a new draft'} will remove {count === 1 ? '1 posting remark' : 'all ' + count + ' posting remarks'} for {yearLabel}. Remarks from previous years will stay.</>}
      </p>
      <form method="dialog"><footer className="gap-2">
        <button className="button button-secondary">Cancel</button>
        <button className="button" onClick={() => apply(action)}>{action} draft</button>
      </footer></form>
    </dialog>
    <span className="sr-only" role="status">{state.busy && !state.cancelling
      ? state.finishing ? 'Preparing draft…' : state.ready ? 'A feasible draft is ready to use.' : '' : ''}</span>
    {!state.canGenerate ? <>{state.canUndo && undoButton}{exportMenu}</> : state.busy ? <>
      <div className="draft-progress">
        <span className="draft-running" role="status"><span key={state.phase}>{state.phase}</span></span>
        <DraftTimer draft={state.draft} startedAt={state.startedAt} elapsedSeconds={state.elapsedSeconds} />
      </div>
      <button key="draft-stop" ref={primary} type="button" className={`button draft-stop${state.ready && !state.cancelling ? '' : ' button-secondary'}`} aria-disabled={pendingStop}
        onPointerDown={(event) => {
          if (event.isPrimary && event.button === 0) press.current = { input: 'pointer', ready: state.ready }
        }}
        onPointerCancel={() => { press.current = null }}
        onKeyDown={(event) => {
          if (!event.repeat && (event.key === ' ' || event.key === 'Enter')) press.current = { input: 'keyboard', ready: state.ready }
          if (event.key === 'Enter' && event.repeat) event.preventDefault()
        }}
        onBlur={() => { press.current = null }}
        onClick={(event) => {
          const input = event.detail === 0 ? 'keyboard' : 'pointer'
          const useCurrent = press.current?.input === input ? press.current.ready : state.ready
          press.current = null
          if (pendingStop) return
          if (useCurrent) void state.finishGeneration()
          else void state.cancelGeneration()
        }}>
        {state.cancelling ? 'Cancelling…' : state.finishing ? 'Preparing draft…' : state.ready ? 'Use current draft' : 'Cancel generation'}
      </button>
    </> : state.draft ? <>
      {!!state.draft.edit_options?.length && undoButton}
      <DraftReview key={workbook.target_year} draft={state.draft} workbook={workbook} yearLabel={yearLabel} onFind={onFind} />
      {exportMenu}
      <button ref={menuButton} type="button" className="button button-secondary year-arrow draft-overflow" aria-label="Draft actions" title="Draft actions"
        disabled={unavailable} popoverTarget={menuId}>
        <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="3" cy="8" r="1.2" /><circle cx="8" cy="8" r="1.2" /><circle cx="13" cy="8" r="1.2" /></svg>
      </button>
      <div className="draft-menu" id={menuId} ref={menu} popover="auto">
        <div className="draft-menu-content">
          <DraftSearchLimit {...state.searchLimit} disabled={unavailable} />
          <button type="button" disabled={unavailable || state.searchLimit.invalid} onClick={() => confirm('Regenerate')}>Regenerate draft</button>
          <button type="button" onClick={() => confirm('Discard')}>Discard draft</button>
        </div>
      </div>
    </> : <>
      {state.canUndo && undoButton}
      {exportMenu}
      <div className="draft-generate-controls">
        <DraftSearchLimit {...state.searchLimit} disabled={unavailable} />
        <button ref={primary} type="button" className="button" disabled={unavailable || state.searchLimit.invalid} onClick={() => confirm('Generate')}>Generate draft</button>
      </div>
    </>}
  </div>
}
