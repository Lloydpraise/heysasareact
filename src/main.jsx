import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App, { WorkspaceErrorBoundary } from './App.jsx'
import { AuthProvider } from './context/AuthContext.jsx'
import { ThemeProvider } from './context/ThemeContext.jsx'
import { installConnectionMonitor } from './lib/connectionMonitor'

// Before anything fetches: lets the offline screen and the "trouble connecting" banner see every request.
installConnectionMonitor()

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((error) => {
      console.error('Service worker registration failed:', error)
    })
  })
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <WorkspaceErrorBoundary>
      <AuthProvider>
        <ThemeProvider>
          <App />
        </ThemeProvider>
      </AuthProvider>
    </WorkspaceErrorBoundary>
  </StrictMode>,
)
