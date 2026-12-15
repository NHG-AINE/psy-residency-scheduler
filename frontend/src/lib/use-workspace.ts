import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { views, workspaceNavigation } from './navigation'
import type { View } from './navigation'

const navigation = workspaceNavigation(window)

export function useWorkspace(file: File | null) {
  const view = useSyncExternalStore(navigation.subscribe, navigation.current)
  const page = useRef<HTMLElement>(null)
  const previous = useRef(view)
  const positions = useRef(new Map<View, number>())
  const grid = useRef({ left: 0, top: 0 })
  const breakdownLeft = useRef(0)

  useLayoutEffect(() => {
    positions.current.clear()
    grid.current = { left: 0, top: 0 }
    breakdownLeft.current = 0
  }, [file])

  useLayoutEffect(() => {
    if (!file) return
    const original = history.scrollRestoration
    history.scrollRestoration = 'manual'
    const title = document.title
    document.title = view + ' – PSY Residency Scheduler'
    const direction = Math.sign(views.indexOf(view) - views.indexOf(previous.current))
    previous.current = view
    const top = positions.current.get(view) ?? 0
    const timetable = view === 'Timetable'
    function restore() {
      if (timetable && document.activeElement?.closest('.timetable')) return
      window.scrollTo(0, top)
      if (timetable) {
        page.current?.querySelector('.timetable')?.scrollTo(grid.current)
        page.current?.querySelector('.monthly-breakdown .table-scroll')?.scrollTo(breakdownLeft.current, 0)
      }
    }
    const pending = timetable ? page.current?.querySelector('.timetable-panel [aria-busy="true"]') : null
    const observer = pending && new MutationObserver(() => {
      if (pending.getAttribute('aria-busy') === 'true') return
      observer?.disconnect()
      restore()
    })
    if (pending && observer) observer.observe(pending, { attributes: true, attributeFilter: ['aria-busy'] })
    else restore()
    function remember(event: Event) {
      if (event.target === document) positions.current.set(view, window.scrollY)
      if (!(event.target instanceof HTMLElement)) return
      if (event.target.matches('.monthly-breakdown .table-scroll')) breakdownLeft.current = event.target.scrollLeft
      if (event.target.matches('.timetable')) {
        grid.current = { left: event.target.scrollLeft, top: event.target.scrollTop }
      }
    }
    document.addEventListener('scroll', remember, true)
    const animation = direction && !matchMedia('(prefers-reduced-motion: reduce)').matches
      ? page.current?.animate([{ opacity: .52, transform: `translateX(${direction * 12}px)` }, { opacity: 1, transform: 'none' }],
        { duration: 210, easing: 'cubic-bezier(.16,1,.3,1)' }) : undefined
    return () => {
      animation?.cancel()
      observer?.disconnect()
      document.removeEventListener('scroll', remember, true)
      history.scrollRestoration = original
      document.title = title
    }
  }, [file, view])

  function visit(destination: View, fromTop = false) {
    if (fromTop) positions.current.delete(destination)
    navigation.visit(destination)
  }
  return { view, page, visit }
}
