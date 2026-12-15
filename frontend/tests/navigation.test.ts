import assert from 'node:assert/strict'
import test from 'node:test'
import { pageUrl, readView, workspaceNavigation } from '../src/lib/navigation.ts'

test('workbook links open the requested view without leaking the previous anchor', () => {
  const address = 'https://example.org/scheduler/?lang=en&view=residents#main'
  const link = pageUrl('History review', address)
  assert.equal(link, 'https://example.org/scheduler/?lang=en&view=history-review')
  assert.equal(readView(link), 'History review')
  assert.equal(readView('https://example.org/?view=unknown'), 'Timetable')
})

test('Back and Forward restore each visited page and skip repeated selections', () => {
  const entries = ['https://example.org/']
  let index = 0
  const browser = Object.assign(new EventTarget(), {
    history: {
      pushState(_state: unknown, _title: string, url: string) {
        entries.splice(++index, Infinity, url)
      },
    },
  })
  Object.defineProperty(browser, 'location', { get: () => ({ href: entries[index] }) })
  const pages = workspaceNavigation(browser as unknown as Window)
  const seen: string[] = []
  const unsubscribe = pages.subscribe(() => seen.push(pages.current()))
  pages.visit('Requests')
  pages.visit('Requests')
  pages.visit('Issues')
  index--
  browser.dispatchEvent(new Event('popstate'))
  index++
  browser.dispatchEvent(new Event('popstate'))
  unsubscribe()
  assert.deepEqual(seen, ['Requests', 'Issues', 'Requests', 'Issues'])
})
