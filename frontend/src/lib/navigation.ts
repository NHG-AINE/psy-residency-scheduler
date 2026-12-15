export const views = ['Timetable', 'Residents', 'Requests', 'Postings', 'History review', 'Issues'] as const
export type View = typeof views[number]

const slug = (view: View) => view.toLowerCase().replaceAll(' ', '-')

export function pageUrl(view: View, address = window.location.href) {
  const url = new URL(address)
  url.hash = ''
  url.searchParams.set('view', slug(view))
  return url.href
}

export function readView(address = window.location.href) {
  const key = new URL(address).searchParams.get('view')
  return views.find(view => slug(view) === key) ?? 'Timetable'
}

export function workspaceNavigation(browser: Window) {
  const current = () => readView(browser.location.href)
  return {
    current,
    subscribe(changed: () => void) {
      browser.addEventListener('popstate', changed)
      browser.addEventListener('workspacechange', changed)
      return () => {
        browser.removeEventListener('popstate', changed)
        browser.removeEventListener('workspacechange', changed)
      }
    },
    visit(view: View) {
      if (current() === view) return
      browser.history.pushState(null, '', pageUrl(view, browser.location.href))
      browser.dispatchEvent(new Event('workspacechange'))
    },
  }
}
