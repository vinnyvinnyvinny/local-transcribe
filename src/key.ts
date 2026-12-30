// An optional API key. This file is the same in every service of local-ai-kit.
import { createHash, timingSafeEqual } from 'node:crypto';

/** "open" instead of a main key means that someone chose to have none. An empty setting never means that. */
export const isOpen = (value: string | undefined): boolean => /^open$/i.test(value ?? '');

/** Reads a key from a setting. Empty means there is none, as Docker Compose passes unset ones that way. */
export function readKey(name: string, value: string | undefined): string | null {
  if (!value) return null;
  if (isOpen(value)) throw new Error(`${name} can't be "open". Only the main key can, to leave the service without one`);
  // Anything else can't be relied on to arrive intact in a header. The message must not repeat the key.
  if (!/^[!-~]+$/.test(value)) throw new Error(`${name} can only have English letters, numbers and symbols, without spaces`);
  return value;
}

// Comparing hashes takes the same time wherever the first difference is, and whatever the lengths.
const digest = (text: string): Buffer => createHash('sha256').update(text).digest();

/**
 * Returns the reason to refuse a request, or null to allow it.
 *
 * Two addresses stay open: /health, so that Docker and apps can tell the service is running, and the
 * browser page, which holds no data and has to load before it can ask for the key.
 *
 * @param route the route that matched, not the address that was sent, or undefined if none did
 */
export function keyRefusal(key: string | null, route: string | undefined, authorization: string | undefined): string | null {
  if (key === null || route === '/' || route === '/health') return null;
  const sent = /^Bearer +(\S+) *$/i.exec(authorization ?? '')?.[1];
  if (sent === undefined) return 'This service needs an API key. Send it in a header: "Authorization: Bearer YOUR_KEY"';
  return timingSafeEqual(digest(sent), digest(key)) ? null : 'That API key is not right';
}

/**
 * Goes at the start of the browser page's body. It adds the key to every request the page makes, and asks
 * for it when the service refuses one. The key is forgotten when the tab is closed.
 */
export const KEY_FORM = `
<form id="keyForm" hidden style="max-width:420px;margin:0 auto 20px;padding:16px;border:1px solid;border-radius:10px">
  <label for="keyInput" id="keyLabel" style="display:block;margin-bottom:8px">This service needs its API key</label>
  <input type="password" id="keyInput" autocomplete="off" required style="width:100%;padding:8px;margin-bottom:8px;font:inherit">
  <button style="padding:8px 16px;font:inherit;cursor:pointer">Continue</button>
</form>
<script>
(() => {
  const send = window.fetch.bind(window);
  const key = sessionStorage.getItem('apiKey');
  const form = document.getElementById('keyForm');
  const input = document.getElementById('keyInput');
  window.fetch = async (url, options = {}) => {
    // Don't keep asking while waiting for the key.
    if (!form.hidden && url !== '/health') {
      return new Response(JSON.stringify({ error: 'Enter the API key first' }), { status: 401 });
    }
    const headers = new Headers(options.headers);
    if (key) headers.set('authorization', 'Bearer ' + key);
    const response = await send(url, { ...options, headers });
    if (response.status === 401 && form.hidden) {
      if (key) document.getElementById('keyLabel').textContent = 'That API key is not right. Try again';
      form.hidden = false;
      input.focus();
    }
    return response;
  };
  form.addEventListener('submit', event => {
    event.preventDefault();
    const typed = input.value.trim();
    if (!/^[!-~]+$/.test(typed)) {
      document.getElementById('keyLabel').textContent = 'That API key is not right. Try again';
      return;
    }
    sessionStorage.setItem('apiKey', typed);
    location.reload();
  });
})();
</script>`;
