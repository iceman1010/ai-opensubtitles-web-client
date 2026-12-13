const GA_ID = 'G-YL9KTEX446';
const CONSENT_KEY = 'cookie_consent';
const COUNTRY_KEY = 'cf_country';

const CONSENT_COUNTRIES = new Set([
  'AT', 'BE', 'BG', 'CH', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR',
  'GR', 'HR', 'HU', 'IE', 'IS', 'IT', 'LI', 'LT', 'LU', 'LV', 'MT', 'NL',
  'NO', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK', 'UK',
]);

let initialized = false;
let analyticsGranted = false;

function consentDefaults(granted: boolean) {
  const value = granted ? 'granted' : 'denied';
  return {
    ad_storage: value,
    ad_user_data: value,
    ad_personalization: value,
    analytics_storage: value,
  };
}

function initGA(granted: boolean): void {
  if (granted) analyticsGranted = true;
  window.dataLayer = window.dataLayer || [];
  window.gtag = function gtag() {
    // eslint-disable-next-line prefer-rest-params
    window.dataLayer!.push(arguments);
  };
  window.gtag('consent', 'default', consentDefaults(granted));
  window.gtag('js', new Date());
  window.gtag('config', GA_ID, { app_client: 'web_client' });

  const script = document.createElement('script');
  script.async = true;
  script.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(GA_ID);
  document.head.appendChild(script);
}

function storedConsent(): string | null {
  try {
    return localStorage.getItem(CONSENT_KEY);
  } catch {
    return null;
  }
}

function storedCountry(): string {
  try {
    return (localStorage.getItem(COUNTRY_KEY) || '').toUpperCase();
  } catch {
    return '';
  }
}

async function detectCountry(): Promise<string> {
  const cached = storedCountry();
  if (cached) return cached;
  if (typeof window.fetch !== 'function') return '';
  try {
    const res = await fetch('/cdn-cgi/trace');
    const text = await res.text();
    const match = /(?:^|\n)loc=([A-Za-z]{2})(?:\n|$)/.exec(text || '');
    const cc = match ? match[1].toUpperCase() : '';
    if (cc) {
      try {
        localStorage.setItem(COUNTRY_KEY, cc);
      } catch {
        // ignore storage errors
      }
    }
    return cc;
  } catch {
    return '';
  }
}

export function initAnalytics(onNeedConsent: () => void): void {
  if (initialized) return;
  initialized = true;

  detectCountry().then((cc) => {
    if (!CONSENT_COUNTRIES.has(cc)) {
      initGA(true);
      return;
    }
    const consent = storedConsent();
    if (consent === 'granted') {
      initGA(true);
      return;
    }
    initGA(false);
    if (consent === null) {
      onNeedConsent();
    }
  });
}

export function grantConsent(): void {
  try {
    localStorage.setItem(CONSENT_KEY, 'granted');
  } catch {
    // ignore storage errors
  }
  analyticsGranted = true;
  if (typeof window.gtag === 'function') {
    window.gtag('consent', 'update', consentDefaults(true));
  }
}

export function declineConsent(): void {
  try {
    localStorage.setItem(CONSENT_KEY, 'denied');
  } catch {
    // ignore storage errors
  }
}

export function track(name: string, params?: Record<string, string | number | boolean | undefined>): void {
  if (!analyticsGranted || typeof window.gtag !== 'function') return;
  window.gtag('event', name, params || {});
}

export function trackPageView(pagePath: string): void {
  track('page_view', { page_path: pagePath });
}

export function fileExtension(fileName: string): string {
  const dot = fileName.lastIndexOf('.');
  return dot >= 0 ? fileName.slice(dot + 1).toLowerCase() : '';
}
