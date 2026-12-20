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

function initNavMenus() {
  const dropdowns = Array.from(document.querySelectorAll('.nav-drop'));
  if (!dropdowns.length) return;

  function close(drop, returnFocus) {
    if (!drop.open) return;
    drop.open = false;
    if (returnFocus) {
      const toggle = drop.querySelector('summary');
      if (toggle) toggle.focus();
    }
  }

  function closeOthers(current) {
    dropdowns.forEach((drop) => {
      if (drop !== current) close(drop, false);
    });
  }

  dropdowns.forEach((drop) => {
    const toggle = drop.querySelector('summary');
    if (!toggle) return;

    drop.addEventListener('toggle', () => {
      if (drop.open) closeOthers(drop);
    });

    drop.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown' || event.target !== toggle) return;
      event.preventDefault();
      drop.open = true;
      const first = drop.querySelector('.nav-drop-grid a');
      if (first) first.focus();
    });

    drop.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (target && target.closest('a')) close(drop, false);
    });

    drop.addEventListener('focusout', () => {
      requestAnimationFrame(() => {
        if (drop.open && !drop.contains(document.activeElement)) {
          close(drop, false);
        }
      });
    });
  });

  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    dropdowns.forEach((drop) => {
      if (drop.open && !drop.contains(target)) close(drop, false);
    });
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    dropdowns.forEach((drop) => {
      if (drop.open) close(drop, true);
    });
  });
}

/* Result reveal + download button feedback shared by every tool page. */
function initDownloadFx() {
  const result = document.getElementById('result');
  if (!result) return;
  const actions = result.querySelector('.actions');
  const preview = document.getElementById('preview');
  const timers = new WeakMap();
  let frame = 0;

  function clearButtonState(button) {
    const state = timers.get(button);
    if (state) {
      clearTimeout(state.busy);
      clearTimeout(state.done);
      if (state.frame) cancelAnimationFrame(state.frame);
      if (state.label) {
        state.label.removeAttribute('aria-hidden');
        if (state.original !== null) state.label.textContent = state.original;
      }
      timers.delete(button);
    }
    button.classList.remove('is-downloading', 'is-done');
    button.removeAttribute('aria-busy');
    button.removeAttribute('aria-label');
    button.style.removeProperty('--fx-progress');
  }

  function clearAllButtons() {
    if (!actions) return;
    actions.querySelectorAll('a.btn[download]').forEach(clearButtonState);
  }

  function replay(el, className) {
    if (!el) return;
    el.classList.remove(className);
    void el.offsetWidth;
    el.classList.add(className);
  }

  function animateChildren(container, className, stagger) {
    if (!container) return;
    const children = Array.from(container.children);
    children.forEach((el) => el.classList.remove(className));
    const kids = children.filter((el) => !el.hidden);
    if (!kids.length) return;
    void container.offsetWidth;
    kids.forEach((el, index) => {
      if (stagger) el.style.setProperty('--fx-i', String(index));
      el.classList.add(className);
    });
  }

  function reveal() {
    if (result.hidden) {
      clearAllButtons();
      return;
    }
    replay(result, 'fx-reveal');
    animateChildren(actions, 'fx-enter', true);
    animateChildren(preview, 'fx-media', false);
  }

  function scheduleReveal() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      reveal();
    });
  }

  if (actions) {
    new MutationObserver(() => {
      if (!result.hidden) scheduleReveal();
    }).observe(actions, {
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden'],
    });
  }

  if (preview) {
    new MutationObserver(() => {
      if (!result.hidden) scheduleReveal();
    }).observe(preview, { childList: true });
  }

  new MutationObserver(() => {
    if (result.hidden) clearAllButtons();
    else scheduleReveal();
  }).observe(result, { attributes: true, attributeFilter: ['hidden'] });

  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target ? target.closest('.actions a.btn[download]') : null;
    if (!button || button.hidden || result.hidden) return;
    const href = button.getAttribute('href');
    if (!href || href === '#') return;

    if (timers.has(button)) {
      event.preventDefault();
      return;
    }

    const label = button.querySelector('span');
    const state = {
      busy: null,
      done: null,
      frame: null,
      label,
      original: label ? label.textContent : null,
    };
    timers.set(button, state);

    button.classList.remove('is-done');
    button.classList.add('is-downloading');
    button.setAttribute('aria-busy', 'true');
    button.style.setProperty('--fx-progress', '0%');

    const finish = () => {
      state.busy = null;
      state.frame = null;
      button.style.setProperty('--fx-progress', '100%');
      button.classList.remove('is-downloading');
      button.classList.add('is-done');
      button.removeAttribute('aria-busy');
      button.removeAttribute('aria-label');
      if (label) {
        label.removeAttribute('aria-hidden');
        label.textContent = 'Download started';
      }

      state.done = setTimeout(() => {
        state.done = null;
        timers.delete(button);
        button.classList.remove('is-done');
        button.style.removeProperty('--fx-progress');
        if (label && state.original !== null) label.textContent = state.original;
      }, 1700);
    };

    const reduceMotion =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (reduceMotion) {
      if (label) label.textContent = 'Downloading…';
      button.setAttribute('aria-label', 'Downloading');
      state.busy = setTimeout(finish, 1200);
      return;
    }

    // Count 1% -> 100% on the button while the browser starts the download,
    // with a matching progress bar along the bottom edge.
    if (label) {
      label.setAttribute('aria-hidden', 'true');
      label.textContent = 'Downloading 1%';
    }
    button.setAttribute('aria-label', 'Downloading');
    const started = performance.now();
    const duration = 2800;
    let shown = 1;
    const tick = (now) => {
      const ratio = Math.min(1, Math.max(0, (now - started) / duration));
      const pct = Math.min(100, Math.max(1, Math.round(ratio * 100)));
      if (pct !== shown) {
        shown = pct;
        if (label) label.textContent = `Downloading ${pct}%`;
        button.style.setProperty('--fx-progress', `${pct}%`);
      }
      if (ratio >= 1) {
        finish();
        return;
      }
      state.frame = requestAnimationFrame(tick);
    };
    state.frame = requestAnimationFrame(tick);
  });
}

/* Fetch button feedback: the main submit CTA counts 1% -> 100% while the
   link is being resolved and lands on 100% the moment the media appears. */
function initFetchFx() {
  const button = document.getElementById('submitBtn');
  const label = document.getElementById('submitLabel');
  const result = document.getElementById('result');
  if (!button || !label || !result) return;

  const idleLabel = label.textContent.trim() || 'Download';
  const reduceMotion =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  let raf = 0;
  let holdTimer = 0;
  let mode = 'idle'; // idle | loading | finishing | done
  let startedAt = 0;
  let shown = 0;
  let fromPct = 1;
  let finishStart = 0;

  function stopFrames() {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  }

  function clearHold() {
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = 0;
    }
  }

  function resetVisual(restoreLabel) {
    stopFrames();
    clearHold();
    mode = 'idle';
    button.classList.remove('is-fetching', 'is-fetch-done');
    button.style.removeProperty('--fx-progress');
    button.removeAttribute('aria-busy');
    button.removeAttribute('aria-label');
    label.removeAttribute('aria-hidden');
    if (restoreLabel) label.textContent = idleLabel;
  }

  function tickLoading(now) {
    if (mode !== 'loading') return;
    const elapsed = Math.max(0, now - startedAt);
    // Ease toward 95% while the server works; 100% is reserved for success.
    const pct = Math.min(
      95,
      Math.max(1, Math.round(1 + 94 * (1 - Math.exp(-elapsed / 3500))))
    );
    const text = `Fetching ${pct}%`;
    if (pct !== shown) {
      shown = pct;
      button.style.setProperty('--fx-progress', `${pct}%`);
    }
    if (label.textContent !== text) label.textContent = text;
    raf = requestAnimationFrame(tickLoading);
  }

  function startLoading() {
    stopFrames();
    clearHold();
    button.classList.remove('is-fetching', 'is-fetch-done');
    button.setAttribute('aria-busy', 'true');
    button.setAttribute('aria-label', 'Fetching download link');
    label.setAttribute('aria-hidden', 'true');
    mode = 'loading';
    startedAt = performance.now();
    shown = 1;
    button.style.setProperty('--fx-progress', '1%');
    if (reduceMotion) {
      label.textContent = 'Fetching…';
      return;
    }
    label.textContent = 'Fetching 1%';
    raf = requestAnimationFrame(tickLoading);
  }

  function showDone() {
    stopFrames();
    mode = 'done';
    shown = 100;
    button.classList.remove('is-fetching', 'loading');
    button.classList.add('is-fetch-done');
    button.removeAttribute('aria-busy');
    button.setAttribute('aria-label', 'Ready to download');
    button.style.setProperty('--fx-progress', '100%');
    label.textContent = '100% — Ready';
    holdTimer = setTimeout(() => {
      holdTimer = 0;
      if (mode === 'done') resetVisual(true);
    }, 1400);
  }

  function tickFinish(now) {
    if (mode !== 'finishing') return;
    const ratio = Math.min(1, Math.max(0, (now - finishStart) / 340));
    const eased = 1 - Math.pow(1 - ratio, 2);
    const pct = Math.min(100, Math.round(fromPct + (100 - fromPct) * eased));
    if (pct !== shown) {
      shown = pct;
      button.style.setProperty('--fx-progress', `${pct}%`);
      label.textContent = `Fetching ${pct}%`;
    }
    if (ratio >= 1) {
      showDone();
      return;
    }
    raf = requestAnimationFrame(tickFinish);
  }

  function finishSuccess() {
    clearHold();
    if (reduceMotion) {
      shown = 100;
      showDone();
      return;
    }
    mode = 'finishing';
    fromPct = Math.min(100, Math.max(1, shown));
    shown = fromPct;
    finishStart = performance.now();
    // Paint the current percentage immediately so the label never flickers
    // back to "Download" between the response arriving and the first frame.
    button.style.setProperty('--fx-progress', `${fromPct}%`);
    label.textContent = `Fetching ${fromPct}%`;
    button.classList.add('is-fetching');
    raf = requestAnimationFrame(tickFinish);
  }

  function sync() {
    const loadingNow = button.classList.contains('loading') || button.disabled;
    if (loadingNow) {
      if (mode !== 'loading') startLoading();
      return;
    }
    if (mode === 'loading') {
      stopFrames();
      if (!result.hidden) {
        finishSuccess();
      } else {
        // Fetch failed: drop straight back to idle without showing 100%.
        resetVisual(false);
      }
    }
  }

  new MutationObserver(sync).observe(button, {
    attributes: true,
    attributeFilter: ['class', 'disabled'],
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    initYear();
    initCookieBanner();
    initNavMenus();
    initDownloadFx();
    initFetchFx();
  });
} else {
  initYear();
  initCookieBanner();
  initNavMenus();
  initDownloadFx();
  initFetchFx();
}
