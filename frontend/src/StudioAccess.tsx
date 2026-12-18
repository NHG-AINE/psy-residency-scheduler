import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { authEvents, endSession, login, LoginRateLimitError, watchSession } from './lib/auth'
import App from './App'
import { workspaceDestination } from './lib/navigation'
import nhg from './assets/nhg-health.png'
import './StudioAccess.css'

const sheets = ['#44403c', '#e4b9a0', '#a6c4d5', '#ffffff']
const blocks = ['#aed6c7', '#edccbb', '#b4cde0', '#e8e5e1']
const rows = [[3, 3, 2, 4], [2, 4, 3, 3], [4, 2, 4, 2], [3, 2, 3, 4], [2, 3, 6, 1]]

function SchedulePrint() {
  const [font, setFont] = useState<'loading' | 'ready' | 'fallback'>('loading')
  useEffect(() => {
    // Keep the fallback for this visit if the font arrives too late.
    let pending = true
    function finish(loaded: boolean) {
      if (!pending) return
      pending = false
      window.clearTimeout(timer)
      setFont(loaded ? 'ready' : 'fallback')
    }
    const timer = window.setTimeout(() => finish(false), 1500)
    void document.fonts.load('400 1em "Instrument Serif"').then(faces => finish(faces.length > 0), () => finish(false))
    return () => { pending = false; window.clearTimeout(timer) }
  }, [])

  return <div className="studio-print relative min-h-[490px] overflow-hidden bg-surface-strong p-9">
    <img src={nhg} alt="NHG Health" className="w-20" />
    <h1 data-font={font} className="mt-7 mb-40 font-display text-[66px] leading-[.91] tracking-tight">
      <span className="block">Residency</span>{' '}
      <span className="block">Scheduler</span>
    </h1>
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
  const [error, setError] = useState<{ message: string; invalidPassword?: boolean }>()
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
      else setError({ message: 'Incorrect password. Try again.', invalidPassword: true })
    } catch (cause) {
      setError({ message: cause instanceof LoginRateLimitError
        ? cause.message
        : 'Sign-in is temporarily unavailable. Check your connection and try again.' })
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
          aria-invalid={error?.invalidPassword} aria-describedby={error ? 'access-error' : undefined} onChange={() => setError(undefined)} />
        <button type="button" className="absolute inset-y-0 right-0 px-3 text-[13px] font-medium text-body hover:underline"
          onClick={() => setVisible(!visible)}>{visible ? 'Hide' : 'Show'}</button>
      </div>
      <button className="button min-h-11" disabled={pending}>{pending ? 'Signing in…' : 'Continue'}</button>
    </div>
    {error && <AccessError message={error.message} />}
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

type Reveal = 'pending' | 'paper' | 'title' | 'fading'

function AccessLoader({ stage, loggingOut }: { stage: Reveal; loggingOut: boolean }) {
  return <main className="grid min-h-svh place-items-center text-primary" role="status">
    <span className="sr-only">{loggingOut ? 'Signing out…' : 'Checking access…'}</span>
    {stage !== 'pending' && <div aria-hidden="true" className="access-loader" data-stage={stage}>
      <svg width="88" height="88" viewBox="-5 -5 46 46">
        <g>
          <rect x="5" y="5" width="21" height="27" rx="3" transform="rotate(-16 15.5 18.5)" fill="#e4b9a0" />
        </g>
        <rect x="8" y="4" width="22" height="28" rx="3" fill="#a6c4d5" />
        <g>
          <g transform="rotate(13 21 20)" strokeLinecap="round">
            <rect x="11" y="6" width="22" height="28" rx="3" fill="#292524" />
            <path stroke="#fff" strokeWidth="2.2" d="M16 12h12" />
            <path stroke="#aed6c7" strokeWidth="3.5" d="M15 18h8m1.8 0H29M15 24h4m1.8 0H29" />
          </g>
        </g>
      </svg>
      {stage !== 'paper' && <LoadingTitle />}
    </div>}
  </main>
}

function LoadingTitle() {
  const [ready] = useState(() => document.fonts.check('400 1em "Instrument Serif"'))
  return <div className={ready ? 'font-display' : 'font-serif'}>Residency Scheduler</div>
}

function startReveal(setReveal: (stage: Reveal) => void) {
  const start = performance.now()
  setReveal('pending')
  const paper = window.setTimeout(() => {
    setReveal('paper')
    void document.fonts.load('400 1em "Instrument Serif"').catch(() => {})
  }, 300)
  const title = window.setTimeout(() => setReveal('title'), 600)
  let timer: number
  let cancelled = false
  function cancel() {
    cancelled = true
    window.clearTimeout(paper)
    window.clearTimeout(title)
    window.clearTimeout(timer)
  }
  function finish(done: () => void) {
    if (cancelled) return
    const elapsed = performance.now() - start
    if (elapsed < 300) {
      cancel()
      done()
      return
    }
    timer = window.setTimeout(() => {
      setReveal('fading')
      timer = window.setTimeout(done, 300)
    }, Math.max(0, 1400 - elapsed))
  }
  return { cancel, finish }
}

export default function StudioAccess() {
  const [deadline, setDeadline] = useState<number>()
  const [loggingOut, setLoggingOut] = useState(false)
  const [logoutFailed, setLogoutFailed] = useState(false)
  const destination = useRef(workspaceDestination())

  const [reveal, setReveal] = useState<Reveal>('pending')
  const cancelLogoutReveal = useRef<() => void>(undefined)
  useEffect(() => {
    const check = startReveal(setReveal)
    const stop = watchSession(expiry => {
      check.finish(() => unlock(expiry > Date.now() ? expiry : 0))
    }, () => {
      check.cancel()
      lock()
    })
    return () => { check.cancel(); cancelLogoutReveal.current?.(); stop() }
  }, [])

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
    const transition = startReveal(setReveal)
    cancelLogoutReveal.current = transition.cancel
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
      transition.finish(() => setLoggingOut(false))
    }
  }

  if (deadline === undefined || loggingOut) return <AccessLoader stage={reveal} loggingOut={loggingOut} />

  const screen = deadline ? <App onLogout={logout} /> : <main className="site-main grid min-h-svh place-items-center py-6" aria-label="Residency Scheduler access">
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
  return reveal === 'fading' ? <div className="access-arrival">{screen}</div> : screen
}
