'use strict';

/* Shared site behaviour: footer year, cookie notice and ad consent. */

const CONSENT_KEY = 'fastmediadl:consent';
const LEGACY_CONSENT_KEY = 'tokgrab:consent';

function readConsent() {
  try {
    const value =
      localStorage.getItem(CONSENT_KEY) ||
      localStorage.getItem(LEGACY_CONSENT_KEY);
    return value === 'accepted' || value === 'declined' ? value : null;
  } catch {
    return null;
  }
}

function writeConsent(value) {
  try {
    localStorage.setItem(CONSENT_KEY, value);
  } catch {
    /* storage may be unavailable */
  }
}

function applyConsent(granted) {
  if (typeof window.gtag !== 'function') return;
  window.gtag('consent', 'update', {
    ad_storage: granted ? 'granted' : 'denied',
    ad_user_data: granted ? 'granted' : 'denied',
    ad_personalization: granted ? 'granted' : 'denied',
    analytics_storage: 'denied',
  });
}

function cookieBanner() {
  return document.getElementById('cookieBanner');
}

function showCookieBanner() {
  const banner = cookieBanner();
  if (!banner) return;
  banner.hidden = false;
  const accept = banner.querySelector('#cookieAccept');
  if (accept) accept.focus({ preventScroll: true });
}

function hideCookieBanner() {
  const banner = cookieBanner();
  if (banner) banner.hidden = true;
}

function initCookieBanner() {
  const banner = cookieBanner();
  if (!banner) return;

  const saved = readConsent();
  if (!saved) {
    showCookieBanner();
  } else {
    applyConsent(saved === 'accepted');
  }

  const accept = banner.querySelector('#cookieAccept');
  const decline = banner.querySelector('#cookieDecline');

  if (accept) {
    accept.addEventListener('click', () => {
      writeConsent('accepted');
      applyConsent(true);
      hideCookieBanner();
    });
  }

  if (decline) {
    decline.addEventListener('click', () => {
      writeConsent('declined');
      applyConsent(false);
      hideCookieBanner();
    });
  }

  document.querySelectorAll('[data-cookie-settings]').forEach((button) => {
    button.addEventListener('click', (event) => {
      event.preventDefault();
      showCookieBanner();
    });
  });
}

function initYear() {
  const year = document.getElementById('year');
  if (year) year.textContent = String(new Date().getFullYear());
}

function initNavScroll() {
  const links = document.querySelector('.nav-links');
  if (!links) return;
  if (links.scrollWidth <= links.clientWidth + 1) return;
  const current = links.querySelector('a[aria-current="page"]');
  if (!current) return;
  links.scrollLeft = Math.max(
    0,
    current.offsetLeft - (links.clientWidth - current.offsetWidth) / 2
  );
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    initYear();
    initCookieBanner();
    initNavScroll();
  });
} else {
  initYear();
  initCookieBanner();
  initNavScroll();
}

window.addEventListener('load', initNavScroll);
