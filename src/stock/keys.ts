import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getPhotoshopMcpHomeDir } from '../lib/export-paths.js';

export type KeyedSource = 'pexels' | 'pixabay' | 'unsplash';

export const KEY_NAMES: Record<KeyedSource, { env: string; signup: string }> = {
  pexels: { env: 'PEXELS_API_KEY', signup: 'https://www.pexels.com/api/' },
  pixabay: { env: 'PIXABAY_API_KEY', signup: 'https://pixabay.com/api/docs/' },
  unsplash: { env: 'UNSPLASH_ACCESS_KEY', signup: 'https://unsplash.com/developers' },
};

export function keysFilePath(): string {
  return join(getPhotoshopMcpHomeDir(), 'keys.env');
}

/** Environment variable first, then ~/.photoshop-mcp/keys.env. Read per call, so no restart is needed. */
export function getApiKey(source: KeyedSource): string | null {
  const name = KEY_NAMES[source].env;
  const fromEnv = process.env[name]?.trim();
  if (fromEnv) return fromEnv;
  let text: string;
  try {
    text = readFileSync(keysFilePath(), 'utf8');
  } catch {
    return null;
  }
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (match?.[1] === name) {
      return match[2].replace(/^(["'])(.*)\1$/, '$2').trim() || null;
    }
  }
  return null;
}

/** Writes keys into keys.env and keeps its other lines. A source without a value is left alone. */
export function saveApiKeys(keys: Partial<Record<KeyedSource, string>>): void {
  const changes = new Map(
    (Object.keys(keys) as KeyedSource[]).flatMap((source) => {
      const value = keys[source];
      return value ? [[KEY_NAMES[source].env, value] as const] : [];
    })
  );
  if (changes.size === 0) return;
  let text = '';
  try {
    text = readFileSync(keysFilePath(), 'utf8').replace(/^\uFEFF/, '');
  } catch {
    // First key on this computer.
  }
  const kept = text
    .split(/\r?\n/)
    .filter((line) => line.trim() && !changes.has(line.split('=')[0].trim()));
  const lines = [...kept, ...[...changes].map(([name, value]) => `${name}=${value}`)];
  mkdirSync(getPhotoshopMcpHomeDir(), { recursive: true, mode: 0o700 });
  writeFileSync(keysFilePath(), `${lines.join('\r\n')}\r\n`, { mode: 0o600 });
}

export function requireApiKey(source: KeyedSource): string {
  const key = getApiKey(source);
  if (key) return key;
  const { env, signup } = KEY_NAMES[source];
  throw new Error(
    `${source} needs a free API key. Call photoshop_setup_photo_keys so the owner can sign in and enter it, or the user can create it at ${signup} and save it as ${env}=... in ${keysFilePath()}. Never ask for the key in chat.`
  );
}
