/// <reference types="vite/client" />

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

declare global {
  interface Window {
    __clipaDeferredInstallPrompt?: BeforeInstallPromptEvent | null;
    __clipaPwaInitialized?: boolean;
    __clipaTriggerPwaInstall?: () => Promise<'accepted' | 'dismissed' | 'unavailable'>;
    __clipaGetPwaState?: () => {
      isStandalone: boolean;
      isIOS: boolean;
      canInstall: boolean;
    };
  }
}

export function isClipaStandaloneMode(): boolean {
  if (typeof window === 'undefined') return false;
  const mq =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(display-mode: standalone)').matches;
  const iosStandalone =
    (window.navigator as unknown as { standalone?: boolean }).standalone === true;
  return Boolean(mq || iosStandalone);
}

export function isClipaIOSDevice(): boolean {
  if (typeof window === 'undefined') return false;
  const ua = window.navigator.userAgent.toLowerCase();
  const isIPhoneOrIPad = /iphone|ipad|ipod/.test(ua);
  const isIPadOS =
    window.navigator.platform === 'MacIntel' &&
    typeof window.navigator.maxTouchPoints === 'number' &&
    window.navigator.maxTouchPoints > 1;
  return isIPhoneOrIPad || isIPadOS;
}

function dispatchPwaStateChange() {
  try {
    window.dispatchEvent(new CustomEvent('clipa-pwa-state-change'));
  } catch {
    // ignore older browsers
  }
}

export function registerClipaServiceWorker(): void {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  // Register only in production over HTTPS so Vite HMR preview is never disrupted
  const isProd = Boolean(import.meta.env && import.meta.env.PROD);
  const isHttps = window.location.protocol === 'https:';
  if (!isProd || !isHttps) return;

  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .catch((err) => {
        console.warn('[ClipA PWA] Gagal mendaftarkan Service Worker:', err);
      });
  });
}

export function initClipaPwaInstall(): void {
  if (typeof window === 'undefined' || window.__clipaPwaInitialized) return;
  window.__clipaPwaInitialized = true;
  window.__clipaDeferredInstallPrompt = null;

  window.__clipaGetPwaState = () => ({
    isStandalone: isClipaStandaloneMode(),
    isIOS: isClipaIOSDevice(),
    canInstall: Boolean(window.__clipaDeferredInstallPrompt),
  });

  window.__clipaTriggerPwaInstall = async () => {
    const promptEvent = window.__clipaDeferredInstallPrompt;
    if (!promptEvent) return 'unavailable';
    try {
      await promptEvent.prompt();
      const choice = await promptEvent.userChoice;
      if (choice.outcome === 'accepted') {
        window.__clipaDeferredInstallPrompt = null;
      }
      dispatchPwaStateChange();
      return choice.outcome;
    } catch {
      return 'unavailable';
    }
  };

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    window.__clipaDeferredInstallPrompt = event as BeforeInstallPromptEvent;
    dispatchPwaStateChange();
  });

  window.addEventListener('appinstalled', () => {
    window.__clipaDeferredInstallPrompt = null;
    dispatchPwaStateChange();
  });

  if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(display-mode: standalone)');
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', dispatchPwaStateChange);
    }
  }
}
