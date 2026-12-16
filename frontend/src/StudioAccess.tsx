import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { authEvents, endSession, login, watchSession } from './lib/auth'
import App from './App'
import { workspaceDestination } from './lib/navigation'
import nhg from './assets/nhg-health.png'
import './StudioAccess.css'

const sheets = ['#44403c', '#e4b9a0', '#a6c4d5', '#ffffff']
const blocks = ['#aed6c7', '#edccbb', '#b4cde0', '#e8e5e1']
const rows = [[3, 3, 2, 4], [2, 4, 3, 3], [4, 2, 4, 2], [3, 2, 3, 4], [2, 3, 6, 1]]

function SchedulePrint() {
  return <div className="studio-print relative min-h-[490px] overflow-hidden bg-surface-strong p-9">
    <img src={nhg} alt="NHG Health" className="w-20" />
    <h1 className="mt-7 mb-40 font-display text-[66px] leading-[.91] tracking-tight">Residency<br />Scheduler</h1>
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

function PasswordForm({ unlock }: { unlock: (deadline: number) => void }) {
  const [visible, setVisible] = useState(false)
  const [error, setError] = useState<'credentials' | 'unavailable'>()
  const [pending, setPending] = useState(false)
  return <form onSubmit={async event => {
    event.preventDefault()
    if (pending) return
    const password = String(new FormData(event.currentTarget).get('password'))
    setPending(true)
    setError(undefined)
    try {
      const deadline = await login(password)
      if (deadline) unlock(deadline)
      else setError('credentials')
    } catch {
      setError('unavailable')
    } finally {
      setPending(false)
    }
  }}>
    <label htmlFor="access">Password</label>
    <div className="mt-2 grid gap-5">
      <div className="relative">
        <input id="access" type={visible ? 'text' : 'password'} required name="password"
          className="h-11 w-full rounded-lg border border-[#938c84] bg-surface pl-3 pr-16"
          autoComplete="current-password" disabled={pending}
          aria-invalid={error === 'credentials'} aria-describedby={error ? 'access-error' : undefined} onChange={() => setError(undefined)} />
        <button type="button" className="absolute inset-y-0 right-0 px-3 text-[13px] font-medium text-body hover:underline"
          onClick={() => setVisible(!visible)}>{visible ? 'Hide' : 'Show'}</button>
      </div>
      <button className="button min-h-11" disabled={pending}>{pending ? 'Signing in…' : 'Continue'}</button>
    </div>
    {error && <AccessError message={error === 'credentials'
      ? 'Incorrect password. Try again.'
      : 'Sign-in is temporarily unavailable. Check your connection and try again.'} />}
  </form>
}

function AccessError({ message }: { message: string }) {
  return <p id="access-error" role="alert" className="mt-3 flex items-start gap-2 rounded-lg bg-[#fff0ee] px-3 py-2 text-[13px] text-[#9f352e]">
    <svg aria-hidden="true" className="mt-0.5 size-4 shrink-0" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
      <circle cx="8" cy="8" r="7" />
      <path d="M8 4v5m0 1.5V12" />
    </svg>
    {message}
  </p>
}

function showAccessUrl() {
  window.history.replaceState(null, '', '/')
}

export default function StudioAccess() {
  const [deadline, setDeadline] = useState<number>()
  const [loggingOut, setLoggingOut] = useState(false)
  const [logoutFailed, setLogoutFailed] = useState(false)
  const destination = useRef(workspaceDestination())

  useEffect(() => watchSession(unlock, lock), [])

  useLayoutEffect(() => {
    if (deadline !== 0) return
    showAccessUrl()
    window.addEventListener('popstate', showAccessUrl)
    return () => window.removeEventListener('popstate', showAccessUrl)
  }, [deadline])

  function unlock(expiry: number) {
    if (expiry) window.history.replaceState(null, '', destination.current)
    setDeadline(expiry)
  }

  function lock(next = '/schedule') {
    destination.current = next
    setDeadline(0)
  }

  useEffect(() => {
    if (!deadline) return
    const expire = () => lock(workspaceDestination())
    const timer = window.setTimeout(expire, deadline - Date.now())
    const checkExpiry = () => { if (Date.now() >= deadline) expire() }
    window.addEventListener('pageshow', checkExpiry)
    document.addEventListener('visibilitychange', checkExpiry)
    authEvents.addEventListener('expired', expire)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pageshow', checkExpiry)
      document.removeEventListener('visibilitychange', checkExpiry)
      authEvents.removeEventListener('expired', expire)
    }
  }, [deadline])

  async function logout() {
    setLoggingOut(true)
    lock()
    try {
      await endSession()
      const channel = new BroadcastChannel('scheduler-access')
      channel.postMessage('logout')
      channel.close()
      setLogoutFailed(false)
    } catch {
      setLogoutFailed(true)
    } finally {
      setLoggingOut(false)
    }
  }

  if (deadline === undefined || loggingOut) return <main className="grid min-h-svh place-items-center" role="status">
    {loggingOut ? 'Signing out…' : 'Checking access…'}
  </main>
  if (deadline) return <App onLogout={logout} />

  return <main className="site-main grid min-h-svh place-items-center py-6" aria-label="Residency Scheduler access">
    <section className="workspace-panel studio-panel grid w-full max-w-[880px] grid-cols-2">
      <SchedulePrint />
      <div className="studio-form self-center p-10">
        {logoutFailed ? <div>
          <AccessError message="Sign out failed. Your session may still be active." />
          <button className="button mt-5 min-h-11" onClick={logout}>Retry sign out</button>
        </div> : <PasswordForm unlock={unlock} />}
      </div>
    </section>
  </main>
}
