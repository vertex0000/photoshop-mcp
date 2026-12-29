import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  forgetLogin,
  KEY_PATTERN,
  keysOnThisComputer,
  KeyStoreError,
  signIn,
  storeKeys,
  type PhotoKeys,
} from './key-sync.js';
import { getApiKey, KEY_NAMES, type KeyedSource } from './keys.js';

const OPEN_FOR_MS = 15 * 60 * 1000;
const MAX_BODY = 10_000;
const SOURCES = Object.keys(KEY_NAMES) as KeyedSource[];

let running: { server: Server; url: string } | null = null;

/**
 * A page on this computer only (127.0.0.1) where the user signs in and types keys, so
 * neither passes through the chat. The random path keeps other sites and programs out.
 */
export async function openKeyPage(): Promise<string> {
  if (running) return running.url;
  const secret = randomBytes(24).toString('hex');
  let accessToken: string | null = null;
  const server = createServer((request, response) => {
    void handle(request, response).catch(() => send(response, 500, { error: 'Something went wrong. Try again.' }));
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    // The Host check stops a web page that points its own domain name at 127.0.0.1.
    if (request.headers.host !== origin.slice('http://'.length)) return send(response, 403, { error: 'Forbidden' });
    if (request.method === 'GET' && request.url === `/${secret}`) {
      const nonce = randomBytes(16).toString('base64');
      response.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
      });
      response.end(page(nonce, secret));
      return;
    }
    if (request.method !== 'POST' || request.headers.origin !== origin) {
      return send(response, 404, { error: 'Not found' });
    }
    try {
      if (request.url === `/${secret}/login`) {
        const body = await readBody(request);
        const result = await signIn(String(body.email ?? '').trim(), String(body.password ?? ''));
        accessToken = result.accessToken;
        return send(response, 200, { stored: result.stored, local: keysOnThisComputer() });
      }
      if (request.url === `/${secret}/save`) {
        if (!accessToken) return send(response, 401, { error: 'Sign in first.' });
        const body = await readBody(request);
        const keys: PhotoKeys = {};
        for (const source of SOURCES) {
          const typed = String(body[source] ?? '').trim();
          if (typed && !KEY_PATTERN.test(typed)) {
            return send(response, 400, { error: `The ${source} key does not look right. Copy it again.` });
          }
          const value = typed || getApiKey(source);
          if (value && KEY_PATTERN.test(value)) keys[source] = value;
        }
        await storeKeys(accessToken, keys);
        send(response, 200, { stored: Object.keys(keys) });
        return;
      }
    } catch (error) {
      if (error instanceof KeyStoreError) {
        if (!accessToken) await forgetLogin();
        return send(response, 400, { error: error.message });
      }
      throw error;
    }
    send(response, 404, { error: 'Not found' });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${secret}`;
  running = { server, url };
  const timer = setTimeout(() => closeKeyPage(), OPEN_FOR_MS);
  timer.unref();
  server.unref();
  server.once('close', () => clearTimeout(timer));
  return url;
}

export function closeKeyPage(): void {
  running?.server.close();
  running?.server.closeAllConnections();
  running = null;
}

function send(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent) return;
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  let text = '';
  for await (const chunk of request) {
    text += String(chunk);
    if (text.length > MAX_BODY) throw new KeyStoreError('Too much text.');
  }
  try {
    const body = JSON.parse(text) as unknown;
    return body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  } catch {
    throw new KeyStoreError('The form could not be read. Reload the page.');
  }
}

function page(nonce: string, secret: string): string {
  const fields = SOURCES.map(
    (source) => `<label for="${source}">${source[0].toUpperCase()}${source.slice(1)} <span id="${source}-state"></span></label>
<input id="${source}" type="password" autocomplete="off" spellcheck="false">
<a href="${KEY_NAMES[source].signup}" target="_blank" rel="noreferrer">Free key यहाँ बनाएँ</a>`
  ).join('\n');
  return `<!doctype html>
<html lang="hi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Photoshop MCP: photo keys</title>
<style nonce="${nonce}">
:root{color-scheme:light dark}
body{font:16px/1.6 system-ui,sans-serif;max-width:30rem;margin:3rem auto;padding:0 1rem}
h1{font-size:1.4rem}label{display:block;margin-top:1.1rem;font-weight:600}label span{font-weight:400}
input{width:100%;box-sizing:border-box;font:inherit;padding:.55rem;margin-top:.25rem}
button{font:inherit;font-weight:600;padding:.6rem 1.2rem;margin-top:1.4rem;cursor:pointer}
a{font-size:.9rem}[hidden]{display:none}#message{margin-top:1.2rem;font-weight:600}
</style></head><body>
<h1>Photo sites की keys</h1>
<form id="login">
<p>Video editor वाले owner login से sign in करें। Password सिर्फ़ आपके Supabase को जाता है और save नहीं होता।</p>
<label for="email">Email</label><input id="email" type="email" autocomplete="username" required>
<label for="password">Password</label><input id="password" type="password" autocomplete="current-password" required>
<button>Sign in</button>
</form>
<form id="keys" hidden>
<p>सिर्फ़ नई या बदली हुई key लिखें। खाली छोड़ने पर पुरानी key ही रहेगी।</p>
${fields}
<button>सब PC के लिए save करें</button>
</form>
<p id="message" role="status"></p>
<script nonce="${nonce}">
const $ = (id) => document.getElementById(id);
const say = (text) => { $('message').textContent = text; };
async function post(path, body) {
  const response = await fetch('/${secret}/' + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}
function show(stored, local) {
  for (const s of ${JSON.stringify(SOURCES)}) {
    $(s + '-state').textContent = stored.includes(s) ? '✓ सब PC के लिए save है' : local.includes(s) ? 'सिर्फ़ इस PC पर है; save दबाने पर सब PC पर जाएगी' : 'key नहीं है';
  }
}
async function submit(event, work) {
  event.preventDefault();
  const button = event.target.querySelector('button');
  button.disabled = true;
  say('रुकिए…');
  try { await work(); } catch (error) { say(error.message === 'Failed to fetch' ? 'यह page बंद हो चुका है। Claude से इसे दोबारा खुलवाएँ।' : error.message); }
  button.disabled = false;
}
$('login').addEventListener('submit', (event) => submit(event, async () => {
  const result = await post('login', { email: $('email').value, password: $('password').value });
  $('password').value = '';
  $('login').hidden = true;
  $('keys').hidden = false;
  show(result.stored, result.local);
  say(result.stored.length ? 'Sign in हो गया। Save की हुई keys इस PC पर आ गईं।' : 'Sign in हो गया। अब keys save करें।');
}));
$('keys').addEventListener('submit', (event) => submit(event, async () => {
  const values = Object.fromEntries(${JSON.stringify(SOURCES)}.map((s) => [s, $(s).value]));
  const result = await post('save', values);
  for (const s of ${JSON.stringify(SOURCES)}) $(s).value = '';
  show(result.stored, []);
  say('Save हो गया। अब यह page बंद कर सकते हैं।');
}));
</script></body></html>`;
}
