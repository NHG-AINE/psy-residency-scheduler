export const authEvents = new EventTarget()

export async function apiFetch(path: string, options: RequestInit) {
  const headers = new Headers(options.headers)
  headers.set('X-Scheduler', '1')
  let { body } = options
  if (typeof body === 'string' && body.length >= 256 * 1024 && headers.get('Content-Type') === 'application/json'
    && typeof CompressionStream !== 'undefined') {
    const compressed = new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'), { signal: options.signal ?? undefined })
    body = await new Response(compressed).blob()
    headers.set('Content-Encoding', 'gzip')
  }
  const response = await fetch(path, { ...options, body, headers, mode: 'same-origin' })
  if (response.status === 413) {
    const error = await response.clone().json().catch(() => null)
    if (typeof error?.detail === 'string' && error.detail.trim()) return response
    return Response.json({ detail: 'Workbook data is too large for this server. Try a smaller workbook.' }, { status: 413 })
  }
  if (response.status === 401 && path !== '/api/auth/login') {
    authEvents.dispatchEvent(new Event('expired'))
  }
  return response
}

export function checkSession() {
  return sessionDeadline('/api/auth/session', {})
}

export function watchSession(restore: (deadline: number) => void, logout: () => void) {
  let pending = true
  const channel = new BroadcastChannel('scheduler-access')
  channel.onmessage = () => {
    pending = false
    logout()
  }
  void checkSession().catch(() => 0).then(deadline => {
    if (pending) restore(deadline)
  })
  return () => {
    pending = false
    channel.close()
  }
}

export class LoginRateLimitError extends Error {}

export function login(password: string) {
  return sessionDeadline('/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  })
}

async function sessionDeadline(path: string, options: RequestInit) {
  const started = Date.now()
  const response = await apiFetch(path, { ...options, signal: AbortSignal.timeout(15000) })
  if (response.status === 401) return 0
  if (response.status === 429 && path === '/api/auth/login') {
    throw new LoginRateLimitError('Too many sign-in attempts. Please try again in a minute.')
  }
  if (!response.ok) throw new Error('Session unavailable')
  const { expires_in } = await response.json()
  if (!Number.isFinite(expires_in)) throw new Error('Invalid session')
  const deadline = started + expires_in * 1000
  return deadline > Date.now() ? deadline : 0
}

export async function endSession() {
  const response = await apiFetch('/api/auth/logout', { method: 'POST', signal: AbortSignal.timeout(15000) })
  if (response.status !== 204) throw new Error('Logout failed')
}
