import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

const StudioAccess = import.meta.env.DEV ? lazy(() => import('./StudioAccess.tsx')) : null

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {StudioAccess ? <Suspense><StudioAccess /></Suspense> : <App />}
  </StrictMode>,
)
