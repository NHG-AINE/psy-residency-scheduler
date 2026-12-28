import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { ToggleEvent } from 'react'

export function useDetailsPopover({ maxWidth, align, anchorTransformOrigin = false }: {
  maxWidth: number; align: 'left' | 'right'; anchorTransformOrigin?: boolean
}) {
  const id = useId()
  const panel = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (!open) return
    const close = (event: Event) => {
      if (event.target instanceof Node && panel.current?.contains(event.target)) return
      panel.current?.hidePopover()
    }
    window.addEventListener('resize', close)
    document.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('resize', close)
      document.removeEventListener('scroll', close, true)
    }
  }, [open])
  const position = useCallback(() => {
    if (!panel.current || !trigger.current) return
    const rect = trigger.current.getBoundingClientRect()
    const below = window.innerHeight - rect.bottom - 16
    const above = rect.top - 16
    const width = Math.min(maxWidth, window.innerWidth - 32)
    const alignedLeft = align === 'left' ? rect.left : rect.right - width
    const left = Math.max(16, Math.min(alignedLeft, window.innerWidth - width - 16))
    const placeBelow = below >= above
    Object.assign(panel.current.style, {
      left: `${left}px`,
      top: placeBelow ? `${rect.bottom + 8}px` : 'auto',
      bottom: placeBelow ? 'auto' : `${window.innerHeight - rect.top + 8}px`,
      maxHeight: `${Math.max(80, Math.max(above, below))}px`,
    })
    if (anchorTransformOrigin) {
      const center = Math.max(0, Math.min(width, rect.left + rect.width / 2 - left))
      panel.current.style.transformOrigin = `${center}px ${placeBelow ? 'top' : 'bottom'}`
    }
  }, [maxWidth, align, anchorTransformOrigin])
  function onToggle(event: ToggleEvent<HTMLDivElement>) {
    const opening = event.newState === 'open'
    setOpen(opening)
    if (opening) event.currentTarget.querySelector('button')?.focus({ preventScroll: true })
  }
  return { id, panel, trigger, open, position, onToggle }
}
