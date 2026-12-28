export const primaryViews = ['Schedule', 'Residents', 'Requests', 'Postings'] as const
export const views = [...primaryViews, 'History review', 'Issues', 'Workbook'] as const
export type View = typeof views[number]

export function primaryView(view: View) {
  if (view === 'Issues' || view === 'Workbook') return undefined
  return view === 'History review' ? 'Residents' : view
}

const slug = (view: View) => view.toLowerCase().replaceAll(' ', '-')

function pathView(url: URL) {
  const segment = url.pathname.split('/').filter(Boolean).at(-1)
  if (segment === 'timetable') return 'Schedule'
  return views.find(view => slug(view) === segment)
}

export function pageUrl(view: View, address = window.location.href) {
  const url = new URL(address)
  // A trailing slash on a view still denotes a page, not a new base directory.
  if (pathView(url)) url.pathname = url.pathname.replace(/\/+$/, '')
  url.pathname = new URL(slug(view), url).pathname
  url.hash = ''
  if (url.searchParams.has('view')) url.searchParams.delete('view')
  return url.href
}

export function readView(address = window.location.href) {
  const url = new URL(address)
  const legacy = url.searchParams.get('view')
  return pathView(url) ?? views.find(view => slug(view) === legacy) ?? 'Schedule'
}

export function workspaceDestination(address = window.location.href) {
  return pageUrl(readView(address), address) + new URL(address).hash
}

export function workspaceNavigation(browser: Window) {
  const current = () => readView(browser.location.href)
  const initial = new URL(browser.location.href)
  if (initial.searchParams.has('view') || /\/timetable\/*$/.test(initial.pathname)) {
    browser.history.replaceState(browser.history.state, '', workspaceDestination(initial.href))
  }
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
