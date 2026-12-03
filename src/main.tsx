import './index.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './app.tsx'
import {installCrashReporting, reportError} from './lib/crashlytics.ts'

installCrashReporting();

const root = document.getElementById('root');
if (!root) throw new Error("Missing #root element");

createRoot(root, {
  // No error boundaries - React hands render errors to these instead (no-op outside device builds)
  // (setting them replaces React's own console logging, so log here too)
  onUncaughtError: (error, info) => {
    console.error(error);
    reportError(error, 'reactUncaught', {componentStack: info.componentStack?.slice(0, 500)});
  },
  onCaughtError: error => {
    console.error(error);
    reportError(error, 'reactCaught');
  },
}).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
