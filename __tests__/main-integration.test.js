/**
 * Integration tests executing the real js/main.js and js/main.min.js scripts
 * against the real index.html markup in JSDOM.
 *
 * Covers:
 * - H-1: Contact modal autofocuses #contact-name (never hidden bot-field honeypot)
 * - H-2: js/main.min.js parity with js/main.js and absence of stale cookie-toast outside-click bug
 * - H-3: Safe revalidating cache headers for unhashed static assets in netlify.toml
 * - M-5: Modal focus trapping, focus restoration, inert views, Escape priority, aria-live announcements
 * - M-7: Real execution and coverage of js/main.js and js/main.min.js
 */

const fs = require('fs');
const path = require('path');
const { minify } = require('terser');

const ROOT_DIR = path.resolve(__dirname, '..');
const INDEX_HTML = fs.readFileSync(path.join(ROOT_DIR, 'index.html'), 'utf8');
const MAIN_JS_PATH = path.join(ROOT_DIR, 'js', 'main.js');
const MAIN_MIN_JS_PATH = path.join(ROOT_DIR, 'js', 'main.min.js');
const NETLIFY_TOML = fs.readFileSync(path.join(ROOT_DIR, 'netlify.toml'), 'utf8');

function extractBodyMarkup(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  doc.body.querySelectorAll('script').forEach((scriptEl) => scriptEl.remove());
  return doc.body.innerHTML;
}

const BODY_MARKUP = extractBodyMarkup(INDEX_HTML);

function createListenerTracker(target) {
  const listeners = [];
  const spy = jest.spyOn(target, 'addEventListener').mockImplementation(function (type, fn, opts) {
    listeners.push({ type, fn, opts });
    return EventTarget.prototype.addEventListener.call(this, type, fn, opts);
  });
  return {
    cleanup() {
      for (const { type, fn, opts } of listeners) {
        target.removeEventListener(type, fn, opts);
      }
      listeners.length = 0;
      spy.mockRestore();
    },
  };
}

function setupRealDom() {
  document.body.innerHTML = BODY_MARKUP;
  document.body.style.overflow = '';
  localStorage.clear();

  // Mock matchMedia (not implemented in jsdom)
  window.matchMedia = jest.fn().mockImplementation((query) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: jest.fn(),
    removeListener: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    dispatchEvent: jest.fn(),
  }));

  // Mock native <dialog> methods consistently in jsdom
  const toast = document.querySelector('.cookie-toast');
  if (toast) {
    toast.show = jest.fn(() => {
      toast.open = true;
    });
    toast.close = jest.fn(() => {
      toast.open = false;
      toast.dispatchEvent(new Event('close'));
    });
  }
}

describe('Bundle Parity & Cache Configuration (H-2, H-3)', () => {
  test('js/main.min.js matches freshly minified js/main.js byte-for-byte', async () => {
    const source = fs.readFileSync(MAIN_JS_PATH, 'utf8');
    const committedMin = fs.readFileSync(MAIN_MIN_JS_PATH, 'utf8').trim();
    const result = await minify(source, { ecma: 2022, compress: true, mangle: true });

    expect(result.code).toBe(committedMin);
  });

  test('js/main.min.js does not contain stale honeypot autofocus or cookie-toast outside-click bugs', () => {
    const committedMin = fs.readFileSync(MAIN_MIN_JS_PATH, 'utf8');

    expect(committedMin).not.toContain('querySelector("input")?.focus()');
    expect(committedMin).not.toMatch(/\.open&&!\w+\.contains\(\w+\.target\)&&\w+\.close\(\)/);
  });

  test('netlify.toml does not set 1-year immutable caching on unhashed static asset paths', () => {
    expect(NETLIFY_TOML).not.toMatch(/Cache-Control\s*=\s*"[^"]*immutable/i);
    expect(NETLIFY_TOML).not.toMatch(/Cache-Control\s*=\s*"[^"]*max-age=31536000/i);
    expect(NETLIFY_TOML).toMatch(/for\s*=\s*"\/js\/\*"[\s\S]*?must-revalidate/);
    expect(NETLIFY_TOML).toMatch(/for\s*=\s*"\/css\/\*"[\s\S]*?must-revalidate/);
  });

  test('netlify.toml restricts parent CSP script-src to self without third-party bypass hosts (M-2)', () => {
    const cspMatch = NETLIFY_TOML.match(/Content-Security-Policy\s*=\s*"([^"]+)"/);
    expect(cspMatch).not.toBeNull();
    const csp = cspMatch[1];

    expect(csp).toContain("script-src 'self';");
    expect(csp).toContain("connect-src 'self';");
    expect(csp).toContain("img-src 'self';");
    expect(csp).toContain("media-src 'none';");
    expect(csp).toContain('frame-src https://www.youtube-nocookie.com https://open.spotify.com;');
    expect(csp).not.toContain('https://www.google.com');
    expect(csp).not.toContain('gstatic.com');
  });
});

describe.each([
  ['js/main.js', '../js/main.js'],
  ['js/main.min.js', '../js/main.min.js'],
])('Real Runtime Integration (%s)', (_label, scriptModulePath) => {
  let docTracker;
  let winTracker;
  let originalFetch;

  beforeEach(() => {
    jest.useFakeTimers();
    setupRealDom();
    docTracker = createListenerTracker(document);
    winTracker = createListenerTracker(window);
    originalFetch = global.fetch;

    jest.isolateModules(() => {
      require(scriptModulePath);
    });
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    docTracker.cleanup();
    winTracker.cleanup();
    global.fetch = originalFetch;
    document.body.innerHTML = '';
    document.body.style.overflow = '';
    localStorage.clear();
  });

  test('populates copyright year and loads deferred iframes on window load', () => {
    const yearEl = document.getElementById('copyright-year');
    expect(yearEl.textContent).toBe(String(new Date().getFullYear()));

    window.dispatchEvent(new Event('load'));
    const iframes = document.querySelectorAll('iframe[data-src]');
    expect(iframes.length).toBeGreaterThan(0);
    for (const iframe of iframes) {
      expect(iframe.src).toBe(iframe.dataset.src);
    }
  });

  test('H-1: honeypot bot-field has tabindex="-1", aria-hidden="true", autocomplete="off" and is never autofocused', () => {
    const honeypot = document.querySelector('input[name="bot-field"]');
    const nameInput = document.getElementById('contact-name');
    const contactLink = document.getElementById('contact-link');

    expect(honeypot).not.toBeNull();
    expect(honeypot.getAttribute('tabindex')).toBe('-1');
    expect(honeypot.getAttribute('aria-hidden')).toBe('true');
    expect(honeypot.getAttribute('autocomplete')).toBe('off');

    contactLink.focus();
    contactLink.click();
    jest.advanceTimersByTime(150);

    expect(document.activeElement).toBe(nameInput);
    expect(document.activeElement).not.toBe(honeypot);
  });

  test('H-1: closing modal before 100ms focus delay cancels pending autofocus', () => {
    const contactLink = document.getElementById('contact-link');
    const closeBtn = document.querySelector('.contact-dialog__close');
    const nameInput = document.getElementById('contact-name');

    contactLink.focus();
    contactLink.click();
    closeBtn.click();
    jest.advanceTimersByTime(150);

    expect(document.activeElement).not.toBe(nameInput);
    expect(document.activeElement).toBe(contactLink);
  });

  test('H-2: cookie toast is NOT dismissed by clicking outside', () => {
    const toast = document.querySelector('.cookie-toast');
    window.dispatchEvent(new Event('load'));
    expect(toast.open).toBe(true);

    document.body.click();

    expect(toast.open).toBe(true);
    expect(localStorage.getItem('rlrCookieToastDismissed-v1')).toBeNull();
  });

  test('M-5: modal sets inert on background/inactive views and restores focus on close', () => {
    const contactLink = document.getElementById('contact-link');
    const modal = document.getElementById('contact-dialog');
    const bgContainer = document.querySelector('.background-container');
    const formView = document.querySelector('.contact-dialog__form-view');
    const successView = document.querySelector('.contact-dialog__success-view');
    const errorView = document.querySelector('.contact-dialog__error-view');
    const closeBtn = document.querySelector('.contact-dialog__close');

    // Initial closed state
    expect(modal.getAttribute('aria-hidden')).toBe('true');
    expect(modal.hasAttribute('inert')).toBe(true);
    expect(successView.hasAttribute('inert')).toBe(true);
    expect(errorView.hasAttribute('inert')).toBe(true);

    // Open modal
    contactLink.focus();
    contactLink.click();

    expect(modal.classList.contains('is-open')).toBe(true);
    expect(modal.getAttribute('aria-hidden')).toBe('false');
    expect(modal.hasAttribute('inert')).toBe(false);
    expect(bgContainer.hasAttribute('inert')).toBe(true);
    expect(formView.hasAttribute('inert')).toBe(false);
    expect(successView.hasAttribute('inert')).toBe(true);
    expect(errorView.hasAttribute('inert')).toBe(true);

    // Close modal
    closeBtn.click();

    expect(modal.classList.contains('is-open')).toBe(false);
    expect(modal.getAttribute('aria-hidden')).toBe('true');
    expect(modal.hasAttribute('inert')).toBe(true);
    expect(bgContainer.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(contactLink);
  });

  test('M-5: Tab and Shift+Tab trap focus inside the open contact modal and skip bot-field', () => {
    const contactLink = document.getElementById('contact-link');
    const closeBtn = document.querySelector('.contact-dialog__close');
    const submitBtn = document.querySelector('.contact-form__submit');

    contactLink.click();
    jest.advanceTimersByTime(150);

    // Shift+Tab from first focusable element wraps to last
    closeBtn.focus();
    const shiftTabEvt = new KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(shiftTabEvt);
    expect(shiftTabEvt.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(submitBtn);

    // Tab from last focusable element wraps to first
    submitBtn.focus();
    const tabEvt = new KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(tabEvt);
    expect(tabEvt.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(closeBtn);
  });

  test('M-5: Escape closes only the top-most overlay without dismissing the cookie toast underneath', () => {
    const toast = document.querySelector('.cookie-toast');
    const contactLink = document.getElementById('contact-link');
    const modal = document.getElementById('contact-dialog');

    window.dispatchEvent(new Event('load'));
    expect(toast.open).toBe(true);

    // Open contact modal while cookie toast is visible
    contactLink.click();
    expect(modal.classList.contains('is-open')).toBe(true);
    expect(toast.open).toBe(true);

    // First Escape closes contact modal only
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(modal.classList.contains('is-open')).toBe(false);
    expect(toast.open).toBe(true);
    expect(localStorage.getItem('rlrCookieToastDismissed-v1')).toBeNull();

    // Second Escape closes cookie toast and persists dismissal
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(toast.open).toBe(false);
    expect(localStorage.getItem('rlrCookieToastDismissed-v1')).toBe('1');
  });

  test('M-5: Escape closes open mobile nav before cookie toast', () => {
    const toast = document.querySelector('.cookie-toast');
    const navToggle = document.getElementById('nav-toggle');
    const nav = document.getElementById('main-navigation');

    window.dispatchEvent(new Event('load'));
    expect(toast.open).toBe(true);

    navToggle.click();
    expect(nav.classList.contains('nav-open')).toBe(true);

    // First Escape closes mobile nav only
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(nav.classList.contains('nav-open')).toBe(false);
    expect(toast.open).toBe(true);

    // Second Escape closes cookie toast
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(toast.open).toBe(false);
  });

  test('submitting contact form posts clean payload with empty bot-field, transitions to success, and announces via aria-live', async () => {
    const contactLink = document.getElementById('contact-link');
    const form = document.getElementById('contact-form');
    const content = document.querySelector('.contact-dialog__content');
    const statusRegion = document.getElementById('contact-status');
    const successCloseBtn = document.querySelector('.contact-success__close');

    global.fetch = jest.fn().mockResolvedValue({ ok: true });

    contactLink.click();
    jest.advanceTimersByTime(150);

    document.getElementById('contact-name').value = 'Jane Doe';
    document.getElementById('contact-email').value = 'jane@example.com';
    document.getElementById('contact-message').value = 'Booking inquiry for a live show.';

    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(global.fetch).toHaveBeenCalledTimes(1);
    const [url, options] = global.fetch.mock.calls[0];
    expect(url).toBe('/');
    expect(options.method).toBe('POST');

    const params = new URLSearchParams(options.body);
    expect(params.get('form-name')).toBe('contact');
    expect(params.get('name')).toBe('Jane Doe');
    expect(params.get('email')).toBe('jane@example.com');
    expect(params.get('message')).toBe('Booking inquiry for a live show.');
    expect(params.get('bot-field')).toBe('');

    expect(content.dataset.state).toBe('success');
    expect(statusRegion.getAttribute('aria-live')).toBe('polite');
    expect(statusRegion.textContent).toMatch(/Message sent/i);
    expect(document.activeElement).toBe(successCloseBtn);
  });

  test('failed form submission transitions to error state, announces via assertive aria-live, and retry returns to form', async () => {
    const contactLink = document.getElementById('contact-link');
    const form = document.getElementById('contact-form');
    const content = document.querySelector('.contact-dialog__content');
    const statusRegion = document.getElementById('contact-status');
    const errorRetryBtn = document.querySelector('.contact-error__retry');
    const nameInput = document.getElementById('contact-name');
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500 });

    contactLink.click();
    jest.advanceTimersByTime(150);

    nameInput.value = 'Jane Doe';
    document.getElementById('contact-email').value = 'jane@example.com';
    document.getElementById('contact-message').value = 'Booking inquiry.';

    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(content.dataset.state).toBe('error');
    expect(statusRegion.getAttribute('aria-live')).toBe('assertive');
    expect(statusRegion.textContent).toMatch(/Something went wrong/i);
    expect(document.activeElement).toBe(errorRetryBtn);

    // Retry returns to form state and focuses #contact-name
    errorRetryBtn.click();
    expect(content.dataset.state).toBe('form');
    expect(statusRegion.textContent).toBe('');
    expect(document.activeElement).toBe(nameInput);

    consoleErrorSpy.mockRestore();
  });
});
