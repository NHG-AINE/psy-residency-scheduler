import { useEffect, useRef, useState, type RefObject } from 'react'
import { scrollToPosition } from '../lib/scroll'

type ScheduleRef = RefObject<HTMLDivElement | null>

function scheduleTable(schedule?: ScheduleRef) {
  return schedule?.current?.querySelector<HTMLElement>('.schedule') ?? undefined
}

export default function ScrollToTop({ schedule }: { schedule?: ScheduleRef }) {
  const [visible, setVisible] = useState(false)
  const cancelScroll = useRef<(() => void) | undefined>(undefined)
  useEffect(() => {
    const update = () => {
      const table = scheduleTable(schedule)
      setVisible(window.scrollY + (table?.scrollTop ?? 0) > window.innerHeight)
    }
    update()
    window.addEventListener('scroll', update, { passive: true, capture: !!schedule })
    window.addEventListener('resize', update)
    const observer = schedule?.current && new ResizeObserver(update)
    if (observer && schedule.current) {
      observer.observe(schedule.current)
      observer.observe(document.documentElement)
    }
    return () => {
      window.removeEventListener('scroll', update, !!schedule)
      window.removeEventListener('resize', update)
      observer?.disconnect()
      cancelScroll.current?.()
    }
  }, [schedule])

  function goToTop() {
    // Move keyboard focus out of the control before it disappears near the top.
    document.querySelector<HTMLElement>('main')?.focus({ preventScroll: true })
    cancelScroll.current = scrollToPosition(0, undefined, scheduleTable(schedule))
  }

  return <div className={`scroll-to-top${schedule ? ' schedule-scroll-to-top' : ''}${visible ? ' is-visible' : ''}`} inert={!visible}>
    <button type="button" aria-label="Scroll to top" onClick={goToTop}>
      <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 16V4M4.5 9.5 10 4l5.5 5.5" /></svg>
      {!schedule && <span>Top</span>}
    </button>
  </div>
}
