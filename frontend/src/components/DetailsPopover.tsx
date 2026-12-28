import { useEffect } from 'react'
import type { ReactNode } from 'react'
import { scrollToPosition } from '../lib/scroll'
import { useDetailsPopover } from '../lib/use-details-popover'

const REVEAL_PAUSE_MS = 350

export default function DetailsPopover({ name, hint, className, children, details, openRequest = 0 }: {
  name: string; hint: string; className: string; children: ReactNode; details: ReactNode; openRequest?: number
}) {
  const { id, panel, trigger, open, position, onToggle } = useDetailsPopover({ maxWidth: 384, align: 'left', anchorTransformOrigin: true })
  useEffect(() => {
    if (!openRequest) return
    const rect = trigger.current?.getBoundingClientRect()
    if (!rect) return
    panel.current?.hidePopover()
    let frame = 0
    let timer = 0
    let cancelScroll: (() => void) | undefined
    const interruptions = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'resize']
    const cancel = () => {
      cancelScroll?.()
      clearTimeout(timer)
      cancelAnimationFrame(frame)
      interruptions.forEach((event) => window.removeEventListener(event, cancel))
    }
    const show = () => {
      const delay = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : REVEAL_PAUSE_MS
      timer = window.setTimeout(() => {
        frame = requestAnimationFrame(() => {
          position()
          panel.current?.showPopover()
          cancel()
        })
      }, delay)
    }
    // Reveal the institution first, then let its cell settle before
    // opening the popup. A new interaction cancels the pending reveal.
    interruptions.forEach((event) => window.addEventListener(event, cancel, { passive: true }))
    const offset = rect.top < 24 ? rect.top - 24 : rect.bottom > window.innerHeight - 24 ? rect.bottom - window.innerHeight + 24 : 0
    if (offset) cancelScroll = scrollToPosition(window.scrollY + offset, show)
    else show()
    return cancel
  }, [openRequest, panel, trigger, position])
  return <>
    <button ref={trigger} type="button" className={className} popoverTarget={id}
      aria-haspopup="dialog" aria-expanded={open} aria-label={`${name}: ${hint}`} title={hint}
      onClick={position}>{children}</button>
    <div ref={panel} id={id} popover="auto" role="dialog" aria-labelledby={`${id}-title`}
      className="request-popover" onToggle={onToggle}>
      <header><h3 id={`${id}-title`}>{name}</h3>
        <button type="button" className="request-close" popoverTarget={id} popoverTargetAction="hide" aria-label="Close details">
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" /></svg>
        </button>
      </header>
      {details}
    </div>
  </>
}
