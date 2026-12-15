import { useLayoutEffect, useRef, type ComponentProps } from 'react'
import { pageUrl, primaryView, primaryViews } from '../lib/navigation'
import type { View } from '../lib/navigation'

// Displace the scrolling backdrop near the rim. The text sits above the filter.
const rim = 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="540" height="48">
  <linearGradient id="edge" x2="0" y2="1">
    <stop stop-color="#80ff80"/><stop offset=".2" stop-color="#808080"/>
    <stop offset=".8" stop-color="#808080"/><stop offset="1" stop-color="#800080"/>
  </linearGradient><rect width="100%" height="100%" fill="url(#edge)"/></svg>`)

export function WorkspaceLink({ view, visit, ...props }: ComponentProps<'a'> & {
  view: View; visit?: (page: View) => void
}) {
  return <a {...props} href={visit ? pageUrl(view) : '/'} onClick={event => {
    if (!visit || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    visit(view)
  }} />
}

export default function GlassNavigation({ current, visit }: {
  current: View; visit: (page: View) => void
}) {
  const active = primaryView(current)
  const nav = useRef<HTMLElement>(null)
  // Keep the live centre and velocity when another link is clicked mid-flight.
  const motion = useRef({ x: 0, velocity: 0, width: 0 })
  useLayoutEffect(() => {
    if (!active) return
    const track = nav.current!
    const lens = track.querySelector<HTMLElement>('.nav-lens')!
    const link = track.querySelector<HTMLElement>('[aria-current]')!
    const spring = motion.current
    const reduced = matchMedia('(prefers-reduced-motion: reduce)')
    let frame = 0
    function move() {
      cancelAnimationFrame(frame)
      const width = link.offsetWidth
      const target = link.offsetLeft + width / 2
      const animate = !!spring.width && !reduced.matches
      track.scrollTo({ left: target - track.clientWidth / 2, behavior: animate ? 'smooth' : 'instant' })
      let last = performance.now()
      function step(now: number) {
        const dt = Math.max(0, Math.min((now - last) / 1000, .032))
        last = now
        const distance = target - spring.x
        const settle = !animate || reduced.matches ||
          (Math.abs(distance) < .1 && Math.abs(spring.velocity) < 2 && Math.abs(spring.width - width) < .1)
        if (settle) Object.assign(spring, { x: target, velocity: 0, width })
        else {
          // Damped spring, integrated in short steps even after a slow paint.
          for (let t = dt; t > 0; t -= .006) {
            const h = Math.min(.006, t)
            spring.velocity += ((target - spring.x) * 640 - spring.velocity * 42) * h
            spring.x += spring.velocity * h
          }
          spring.width += (width - spring.width) * (1 - Math.exp(-22 * dt))
          frame = requestAnimationFrame(step)
        }
        const stretch = Math.min(1, Math.abs(spring.velocity) / 1800)
        lens.style.width = `${spring.width + stretch * 28}px`
        lens.style.transform = `translateX(${spring.x}px) translateX(-50%) scaleY(${1 - stretch * .12})`
        lens.style.setProperty('--shine', `${50 - Math.sign(spring.velocity) * stretch * 42}%`)
      }
      step(last)
    }
    const observer = new ResizeObserver(move)
    observer.observe(track)
    observer.observe(link)
    move()
    return () => { observer.disconnect(); cancelAnimationFrame(frame) }
  }, [active])
  return <nav className="view-nav glass-nav" ref={nav} aria-label="Workbook views"
    onPointerMove={event => {
      const track = event.currentTarget
      const rect = track.getBoundingClientRect()
      track.style.setProperty('--light-x', `${event.clientX - rect.left}px`)
      track.style.setProperty('--light-y', `${event.clientY - rect.top}px`)
    }}
    onPointerLeave={event => { event.currentTarget.style.removeProperty('--light-x'); event.currentTarget.style.removeProperty('--light-y') }}
    onKeyDown={event => {
      const links = [...event.currentTarget.querySelectorAll('a')]
      const i = links.indexOf(event.target as HTMLAnchorElement)
      const index = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: links.length - 1 }[event.key]
      if (index === undefined || event.altKey || event.metaKey || event.ctrlKey) return
      event.preventDefault()
      links[(index + links.length) % links.length].focus()
    }}>
    <svg width="0" height="0" className="absolute" aria-hidden="true">
      <filter id="nav-rim" x="0" y="0" width="100%" height="100%" colorInterpolationFilters="sRGB">
        <feImage href={rim} preserveAspectRatio="none" result="edge" />
        <feDisplacementMap in="SourceGraphic" in2="edge" scale="24" xChannelSelector="R" yChannelSelector="G" />
      </filter>
    </svg>
    {active && <span className="nav-lens" aria-hidden="true" />}
    {primaryViews.map(view => <WorkspaceLink key={view} view={view} visit={visit} aria-current={current === view ? 'page' : active === view ? 'true' : undefined}>
      {view}
    </WorkspaceLink>)}
  </nav>
}
