import React from 'react';
import ReactDOM from 'react-dom/client';
import '@xyflow/react/dist/style.css';
import './styles/tokens.css';
import './styles/base.css';
import './styles/layout.css';
import './styles/pages.css';
import './styles/topology.css';
import './styles/bootstrap.css';
import App from './App';
import { isTauriRuntime } from './api/client';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);

// Load web fonts asynchronously after mount so an unreachable font CDN never
// blocks the entry splash. Production Tauri blocks external fonts via CSP anyway.
if (import.meta.env.DEV || !isTauriRuntime()) {
  const fontLink = document.createElement('link');
  fontLink.rel = 'stylesheet';
  fontLink.href =
    'https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@500;600;700&family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans:wght@400;500;600;700&family=Noto+Sans+SC:wght@400;500;600;700&display=swap';
  document.head.appendChild(fontLink);
}
