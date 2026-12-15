import assert from 'node:assert/strict'
import test from 'node:test'
import { pageUrl, readView, workspaceNavigation } from '../src/lib/navigation.ts'

test('workbook links open the requested view without leaking the previous anchor', () => {
  const address = 'https://example.org/scheduler/?lang=en&view=residents#main'
  const link = pageUrl('History review', address)
  assert.equal(link, 'https://example.org/scheduler/history-review?lang=en')
  assert.equal(readView(link), 'History review')
  assert.equal(pageUrl('Requests', 'https://example.org/scheduler/history-review/?lang=en#main'), 'https://example.org/scheduler/requests?lang=en')
  assert.equal(readView('https://example.org/residents/'), 'Residents')
  assert.equal(readView('https://example.org/'), 'Timetable')
  assert.equal(readView('https://example.org/?view=unknown'), 'Timetable')
})

test('legacy links are replaced in place, then Back and Forward restore each distinct page', () => {
  const entries = ['https://example.org/?view=postings&lang=en']
  let index = 0
  const browser = Object.assign(new EventTarget(), {
    history: {
      replaceState(_state: unknown, _title: string, url: string) {
        entries[index] = url
      },
      pushState(_state: unknown, _title: string, url: string) {
        entries.splice(++index, Infinity, url)
      },
    },
  })
  Object.defineProperty(browser, 'location', { get: () => ({ href: entries[index] }) })
  const pages = workspaceNavigation(browser as unknown as Window)
  assert.equal(pages.current(), 'Postings')
  const seen: string[] = []
  const unsubscribe = pages.subscribe(() => seen.push(pages.current()))
  pages.visit('Requests')
  pages.visit('Requests')
  pages.visit('Issues')
  assert.deepEqual(entries, ['https://example.org/postings?lang=en', 'https://example.org/requests?lang=en', 'https://example.org/issues?lang=en'])
  index--
  browser.dispatchEvent(new Event('popstate'))
  index++
  browser.dispatchEvent(new Event('popstate'))
  unsubscribe()
  assert.deepEqual(seen, ['Requests', 'Issues', 'Requests', 'Issues'])
})
