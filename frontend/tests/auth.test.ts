import assert from 'node:assert/strict'
import test from 'node:test'
import { apiFetch, authEvents, checkSession, endSession, login, watchSession } from '../src/lib/auth.ts'
import { workspaceDestination } from '../src/lib/navigation.ts'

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
