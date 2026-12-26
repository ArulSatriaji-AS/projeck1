import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import {initClipaPwaInstall, registerClipaServiceWorker} from './lib/pwa';

initClipaPwaInstall();
registerClipaServiceWorker();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
