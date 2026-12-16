import { useLayoutEffect, useState } from 'react'
import App from './App'
import { pageUrl, readView } from './lib/navigation'
import nhg from './assets/nhg-health.png'
import './StudioAccess.css'

const sheets = ['#44403c', '#e4b9a0', '#a6c4d5', '#ffffff']
const blocks = ['#aed6c7', '#edccbb', '#b4cde0', '#e8e5e1']
const rows = [[3, 3, 2, 4], [2, 4, 3, 3], [4, 2, 4, 2], [3, 2, 3, 4], [2, 3, 6, 1]]

function SchedulePrint() {
  return <div className="studio-print relative min-h-[490px] overflow-hidden bg-surface-strong p-9">
    <img src={nhg} alt="NHG Health" className="w-20" />
    <h1 className="mt-7 mb-40 font-display text-[66px] leading-[.91] tracking-tight">Psychiatry<br />Residency</h1>
    <div className="print-stack" aria-hidden="true"
      onPointerDown={event => {
        if (event.pointerType !== 'touch') return
        event.currentTarget.setPointerCapture(event.pointerId)
        event.currentTarget.dataset.pressed = ''
      }}
      onLostPointerCapture={event => { delete event.currentTarget.dataset.pressed }}>
      {sheets.map((color, i) =>
        <div key={color} style={{ backgroundColor: color, rotate: (i * 10 - 19) + 'deg', animationDelay: i * 110 + 'ms' }}>
          <div className="mb-2 flex items-end justify-between border-b border-current pb-1">
            <span className="font-display text-2xl">Posting schedule</span>
            <span className="text-[10px]">July – June</span>
          </div>
          {rows.map((row, j) => <div key={j} className="mb-1 grid h-5 grid-cols-12 gap-1">
            {row.map((size, k) => <span key={k} style={{ gridColumn: 'span ' + size, backgroundColor: blocks[(j + k) % blocks.length] }} />)}
          </div>)}
        </div>)}
    </div>
  </div>
}

function PasswordForm({ unlock }: { unlock: () => void }) {
  const [visible, setVisible] = useState(false)
  const [invalid, setInvalid] = useState(false)
  return <form autoComplete="off" onSubmit={event => {
    event.preventDefault()
    if (new FormData(event.currentTarget).get('password') === 'demo') unlock()
    else setInvalid(true)
  }}>
    <label htmlFor="access">Password</label>
    <div className="mt-2 grid gap-5">
      <div className="relative">
        <input id="access" type={visible ? 'text' : 'password'} required name="password"
          className="h-11 w-full rounded-lg border border-[#938c84] bg-surface pl-3 pr-16"
          aria-invalid={invalid} aria-describedby={invalid ? 'access-error' : undefined} onChange={() => setInvalid(false)} />
        <button type="button" className="absolute inset-y-0 right-0 px-3 text-[13px] font-medium text-body hover:underline"
          onClick={() => setVisible(!visible)}>{visible ? 'Hide' : 'Show'}</button>
      </div>
      <button className="button min-h-11">Continue</button>
    </div>
    {invalid && <p id="access-error" role="alert" className="mt-3 flex items-start gap-2 rounded-lg bg-[#fff0ee] px-3 py-2 text-[13px] text-[#9f352e]">
      <svg aria-hidden="true" className="mt-0.5 size-4 shrink-0" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
        <circle cx="8" cy="8" r="7" />
        <path d="M8 4v5m0 1.5V12" />
      </svg>
      Incorrect password. Try again.
    </p>}
  </form>
}

function showAccessUrl() {
  window.history.replaceState(null, '', '/')
}

// Development-only interaction. The workspace restores its session when mounted.
export default function StudioAccess() {
  const [unlocked, setUnlocked] = useState(false)
  const [destination, setDestination] = useState(() => pageUrl(readView()) + window.location.hash)
  useLayoutEffect(() => {
    if (unlocked) return
    showAccessUrl()
    window.addEventListener('popstate', showAccessUrl)
    return () => window.removeEventListener('popstate', showAccessUrl)
  }, [unlocked])

  function unlock() {
    window.history.replaceState(null, '', destination)
    setUnlocked(true)
  }

  function logout() {
    setDestination('/schedule')
    setUnlocked(false)
  }

  if (unlocked) return <App onLogout={logout} />

  return <main className="site-main grid min-h-svh place-items-center py-6" aria-label="Psychiatry Residency Scheduler access">
    <section className="workspace-panel studio-panel grid w-full max-w-[880px] grid-cols-2">
      <SchedulePrint />
      <div className="studio-form self-center p-10">
        <PasswordForm unlock={unlock} />
      </div>
    </section>
  </main>
}
