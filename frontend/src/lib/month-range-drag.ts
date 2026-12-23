import type { PointerEvent } from 'react'

type MonthPoint = { month: string; x: number; y?: number }
export type MonthSelection = [string, string]
export type HeldMonthControl = { anchor: string; edge?: 'first' | 'last' }

// A grip pins the opposite boundary, while the brush includes its starting month.
export function gripRange(dates: string[], edge: 'first' | 'last', anchor: string, month: string): MonthSelection {
  const fixed = dates.indexOf(anchor) + (edge === 'first' ? 1 : 0)
  return dates.indexOf(month) < fixed ? [month, dates[fixed - 1]] : [dates[fixed], month]
}

export function createMonthSelection(range: MonthSelection) {
  let current: { range: MonthSelection; held: HeldMonthControl | null } = { range, held: null }
  let stop: (() => void) | undefined
  const listeners = new Set<() => void>()
  function publish(next: typeof current) {
    current = next
    for (const listener of listeners) listener()
  }
  return {
    snapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    select(next: MonthSelection) {
      if (next[0] !== current.range[0] || next[1] !== current.range[1]) publish({ ...current, range: next })
    },
    hold(held: HeldMonthControl | null) {
      if (held !== current.held) publish({ ...current, held })
    },
    trackDrag(cancel?: () => void) { stop = cancel },
    cancelDrag() { stop?.() },
  }
}

export type MonthSelectionStore = ReturnType<typeof createMonthSelection>

export function nearestMonth(points: MonthPoint[], x: number, y = 0) {
  let nearest: string | undefined
  let distance = Infinity
  for (const point of points) {
    const next = (point.x - x) ** 2 + ((point.y ?? y) - y) ** 2
    if (next < distance) {
      nearest = point.month
      distance = next
    }
  }
  return nearest
}

export function gripMonthAt(points: MonthPoint[], edge: 'first' | 'last', initial: MonthPoint, anchor: MonthPoint,
  startX: number, pointerX: number) {
  if (pointerX === startX) return initial.month
  const crossed = edge === 'first' ? pointerX > anchor.x : pointerX < anchor.x
  const offsetX = initial.x + pointerX - startX
  const x = crossed ? pointerX : edge === 'first' ? Math.min(offsetX, anchor.x) : Math.max(offsetX, anchor.x)
  return nearestMonth(points, x)
}

export function dragMonthRange(event: PointerEvent<HTMLElement>, capture: HTMLElement, options: {
  monthAt: (x: number, y: number) => string | undefined
  update: (month: string) => void
  onDrag: (active: boolean) => void
  onCancel?: () => void
  initial?: string
}) {
  if (!event.isPrimary || event.button !== 0) return
  event.preventDefault()
  const pointer = event.pointerId
  const owner = capture.ownerDocument?.defaultView
  capture.setPointerCapture(pointer)
  options.onDrag(true)

  let frame = 0
  let active = true
  let pending: globalThis.PointerEvent | undefined
  let last: string | undefined
  function update(month: string | undefined) {
    if (!month || month === last) return
    last = month
    options.update(month)
  }
  function apply(point: globalThis.PointerEvent) {
    update(options.monthAt(point.clientX, point.clientY))
  }
  function move(point: globalThis.PointerEvent) {
    if (point.pointerId !== pointer) return
    pending = point
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0
      if (pending) apply(pending)
    })
  }
  function stop(cancelled: boolean) {
    if (!active) return
    active = false
    cancelAnimationFrame(frame)
    capture.removeEventListener('pointermove', move)
    capture.removeEventListener('pointerup', finish)
    capture.removeEventListener('pointercancel', cancel)
    capture.removeEventListener('lostpointercapture', cancel)
    owner?.removeEventListener('blur', abort)
    owner?.removeEventListener('keydown', escape, { capture: true })
    if (capture.hasPointerCapture?.(pointer)) capture.releasePointerCapture(pointer)
    if (cancelled) options.onCancel?.()
    options.onDrag(false)
  }
  function abort() { stop(true) }
  function escape(event: KeyboardEvent) {
    if (!active || event.key !== 'Escape') return
    event.preventDefault()
    abort()
  }
  function finish(point: globalThis.PointerEvent) {
    if (point.pointerId !== pointer) return
    apply(point)
    stop(false)
  }
  function cancel(point: globalThis.PointerEvent) {
    if (point.pointerId === pointer) abort()
  }
  capture.addEventListener('pointermove', move)
  capture.addEventListener('pointerup', finish)
  capture.addEventListener('pointercancel', cancel)
  capture.addEventListener('lostpointercapture', cancel)
  owner?.addEventListener('blur', abort)
  owner?.addEventListener('keydown', escape, { capture: true })
  if (options.initial) update(options.initial)
  return abort
}
