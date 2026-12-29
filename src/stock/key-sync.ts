import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getPhotoshopMcpHomeDir } from '../lib/export-paths.js';
import { getApiKey, KEY_NAMES, saveApiKeys, type KeyedSource } from './keys.js';

/**
 * Keeps the owner's photo keys in their own private Supabase table, so one sign-in per
 * computer is enough. The publishable key below is public by design; row level security
 * lets only the owner's login read the table.
 */
const SITE = 'https://fvvqwyjipqucqupwmqkz.supabase.co';
const PUBLISHABLE_KEY = 'sb_publishable_3NPxNcMwCJ3qTPiq7ZJ0XQ_mCBcXekG';
const TABLE = `${SITE}/rest/v1/photoshop_photo_keys`;
const SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const KEY_PATTERN = /^[A-Za-z0-9_-]{10,200}$/;

export type PhotoKeys = Partial<Record<KeyedSource, string>>;
const SOURCES = Object.keys(KEY_NAMES) as KeyedSource[];

interface SavedLogin {
  refresh_token: string;
  synced_at: number;
}

export class KeyStoreError extends Error {}

function loginPath(): string {
  return join(getPhotoshopMcpHomeDir(), 'keys-login.json');
}

async function call(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    throw new KeyStoreError(
      'Could not reach the key store. Check the internet; a free Supabase project may also be paused.'
    );
  }
}

async function token(
  grant: 'password' | 'refresh_token',
  body: Record<string, string>,
  timeoutMs: number
): Promise<string> {
  const response = await call(
    `${SITE}/auth/v1/token?grant_type=${grant}`,
    {
      method: 'POST',
      headers: { apikey: PUBLISHABLE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    timeoutMs
  );
  if (response.status === 400 || response.status === 401 || response.status === 403) {
    throw new KeyStoreError('The email or password is not correct.');
  }
  if (!response.ok) throw new KeyStoreError(`Sign-in failed (HTTP ${response.status}). Try again later.`);
  const session = (await response.json()) as { access_token: string; refresh_token: string };
  await writeLogin({ refresh_token: session.refresh_token, synced_at: 0 });
  return session.access_token;
}

async function writeLogin(login: SavedLogin): Promise<void> {
  await mkdir(getPhotoshopMcpHomeDir(), { recursive: true, mode: 0o700 });
  const temporary = `${loginPath()}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(login), { mode: 0o600 });
  await rename(temporary, loginPath());
}

async function readLogin(): Promise<SavedLogin | null> {
  try {
    const login = JSON.parse(await readFile(loginPath(), 'utf8')) as SavedLogin;
    return typeof login.refresh_token === 'string' ? login : null;
  } catch {
    return null;
  }
}

function headers(accessToken: string): Record<string, string> {
  return {
    apikey: PUBLISHABLE_KEY,
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
  };
}

async function download(accessToken: string, timeoutMs: number): Promise<PhotoKeys> {
  const response = await call(`${TABLE}?select=name,value`, { headers: headers(accessToken) }, timeoutMs);
  if (!response.ok) throw new KeyStoreError(`Could not read the saved keys (HTTP ${response.status}).`);
  const rows = (await response.json()) as Array<{ name: string; value: string }>;
  const keys: PhotoKeys = {};
  for (const source of SOURCES) {
    const value = rows.find((row) => row.name === KEY_NAMES[source].env)?.value;
    if (value && KEY_PATTERN.test(value)) keys[source] = value;
  }
  return keys;
}

async function markSynced(): Promise<void> {
  const login = await readLogin();
  if (login) await writeLogin({ ...login, synced_at: Date.now() });
}

/** Signs in, then copies the stored keys to this computer. */
export async function signIn(email: string, password: string): Promise<{ accessToken: string; stored: KeyedSource[] }> {
  const accessToken = await token('password', { email, password }, 20_000);
  const keys = await download(accessToken, 20_000);
  saveApiKeys(keys);
  await markSynced();
  return { accessToken, stored: Object.keys(keys) as KeyedSource[] };
}

/** Stores keys for every computer and on this one. */
export async function storeKeys(accessToken: string, keys: PhotoKeys): Promise<void> {
  const rows = SOURCES.filter((source) => keys[source]).map((source) => ({
    name: KEY_NAMES[source].env,
    value: keys[source],
    updated_at: new Date().toISOString(),
  }));
  if (rows.length > 0) {
    const response = await call(
      `${TABLE}?on_conflict=name`,
      {
        method: 'POST',
        headers: { ...headers(accessToken), Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(rows),
      },
      20_000
    );
    if (!response.ok) {
      throw new KeyStoreError(
        response.status === 401 || response.status === 403
          ? 'This login may not save keys. Use the owner login.'
          : `Could not save the keys (HTTP ${response.status}).`
      );
    }
  }
  saveApiKeys(keys);
}

/**
 * Picks up a key that was changed on another computer, at most once a day. Never throws:
 * the keys already on this computer keep working when the store is offline or paused.
 */
export async function syncKeysIfDue(): Promise<void> {
  try {
    const login = await readLogin();
    if (!login || Date.now() - login.synced_at < SYNC_INTERVAL_MS) return;
    // Marked first, so an offline store delays one search a day, not every search.
    await writeLogin({ ...login, synced_at: Date.now() });
    const accessToken = await token('refresh_token', { refresh_token: login.refresh_token }, 5_000);
    await markSynced();
    saveApiKeys(await download(accessToken, 5_000));
  } catch {
    // Local keys stay in use.
  }
}

/** Removes the saved login. Used when the sign-in page is finished without a usable login. */
export async function forgetLogin(): Promise<void> {
  await rm(loginPath(), { force: true });
}

export function keysOnThisComputer(): KeyedSource[] {
  return SOURCES.filter((source) => getApiKey(source) !== null);
}
