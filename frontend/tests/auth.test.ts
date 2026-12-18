import assert from 'node:assert/strict'
import test from 'node:test'
import { apiFetch, authEvents, checkSession, endSession, login, LoginRateLimitError, watchSession } from '../src/lib/auth.ts'
import { workspaceDestination } from '../src/lib/navigation.ts'
import { evaluateHistory } from '../src/lib/history-review.ts'
import type { Workbook } from '../src/lib/workbook.ts'

test('history review explains hosting size errors and preserves backend guidance', async t => {
  const responses = [
    new Response('Payload Too Large', { status: 413 }),
    Response.json({ error: { code: 'FUNCTION_PAYLOAD_TOO_LARGE' } }, { status: 413 }),
    Response.json({ detail: 'Workbook exceeds the decoded limit.' }, { status: 413 }),
  ]
  t.mock.method(globalThis, 'fetch', async () => responses.shift())
  const review = () => evaluateHistory({} as Workbook, { version: 1, decisions: [] })
  await assert.rejects(review, /too large.*smaller/i)
  await assert.rejects(review, /too large.*smaller/i)
  await assert.rejects(review, /decoded limit/i)
})

test('large workbook requests fit the hosting limit, preserve history and forward the abort signal', async t => {
  const signal = new AbortController().signal
  const body = JSON.stringify({ workbook: { histories: Array(100000).fill({ month: '2025-06', value: 'Community Psychiatry' }) } })
  assert.ok(body.length > 4_500_000)
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    assert.equal(headers.get('Content-Encoding'), 'gzip')
    assert.equal(headers.get('X-Scheduler'), '1')
    assert.equal(init.signal, signal)
    const bytes = await new Response(init.body).blob()
    assert.ok(bytes.size < 4_500_000)
    const decoded = await new Response(bytes.stream().pipeThrough(new DecompressionStream('gzip'))).text()
    assert.ok(decoded === body)
    return new Response(null, { status: 200 })
  })
  await apiFetch('/api/history-review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal })
})

test('login sends password only in the same-origin POST and measures expiry from request start', async t => {
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/auth/login')
    assert.equal(init.method, 'POST')
    assert.equal(init.mode, 'same-origin')
    const headers = new Headers(init.headers)
    assert.equal(headers.get('X-Scheduler'), '1')
    assert.equal(headers.get('Content-Type'), 'application/json')
    assert.deepEqual(JSON.parse(String(init.body)), { password: 'example' })
    return Response.json({ expires_in: 28800 })
  })
  const before = Date.now()
  const expiry = await login('example')
  assert.ok(expiry >= before + 28800000 && expiry <= Date.now() + 28800000)
})

test('login explains when to retry after a plain-text rate limit response', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('Too Many Requests', { status: 429 }))
  await assert.rejects(login('example'), error =>
    error instanceof LoginRateLimitError && /sign-in attempts.*minute/.test(error.message))
})

test('only an unauthorized workspace response emits the expiry event', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 401 }))
  let destination: string | undefined
  authEvents.addEventListener('expired', () => {
    destination = workspaceDestination('https://example.org/residents/?lang=en#main')
  }, { once: true })
  assert.equal(await login('wrong'), 0)
  assert.equal(destination, undefined)
  await apiFetch('/api/import', { method: 'POST' })
  assert.equal(destination, 'https://example.org/residents?lang=en#main')
})

test('a logout from another tab overrides an outstanding session check', async t => {
  const response = Promise.withResolvers<Response>()
  t.mock.method(globalThis, 'fetch', () => response.promise)
  const loggedOut = Promise.withResolvers<void>()
  const restored: number[] = []
  const stop = watchSession(deadline => restored.push(deadline), () => loggedOut.resolve())
  const otherTab = new BroadcastChannel('scheduler-access')
  t.after(() => { stop(); otherTab.close() })
  otherTab.postMessage('logout')
  await loggedOut.promise
  response.resolve(Response.json({ expires_in: 3600 }))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(restored, [])
})

test('expired sessions stay locked and an unsuccessful logout reports failure', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ expires_in: 0 }))
  assert.equal(await checkSession(), 0)
  await assert.rejects(endSession(), /Logout failed/)
})
