import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getPhotoshopMcpHomeDir } from '../lib/export-paths.js';

const REQUEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
/** Pixabay requires API responses to be cached for 24 hours. */
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const PIXABAY_RETRY_MS = 1500;
export const MAX_DOWNLOAD_BYTES = 60 * 1024 * 1024;

const USER_AGENT = 'photoshop-mcp';

export class StockHttpError extends Error {
  constructor(
    readonly service: string,
    readonly status: number
  ) {
    super(describeStatus(service, status));
  }
}

function describeStatus(service: string, status: number): string {
  if (status === 401 || status === 403) {
    return `${service} refused the request (HTTP ${status}). Check that its API key is correct and active.`;
  }
  if (status === 429) {
    return `${service} request limit reached (HTTP 429). Wait, or use another source.`;
  }
  if (status === 404) return `${service} has no item with that id (HTTP 404).`;
  return `${service} returned HTTP ${status}.`;
}

async function request(
  service: string,
  url: string,
  headers: Record<string, string>,
  timeoutMs: number
): Promise<Response> {
  if (new URL(url).protocol !== 'https:') {
    throw new Error(`${service} returned an address that is not https.`);
  }
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT, ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    // The URL can hold an API key (Pixabay), so it never goes into the message.
    const reason = error instanceof Error ? error.name : 'network failure';
    throw new Error(`Could not reach ${service} (${reason}). Check the internet connection.`);
  }
  if (!response.ok) throw new StockHttpError(service, response.status);
  return response;
}

export async function fetchJson(
  service: string,
  url: string,
  options: { headers?: Record<string, string>; cacheKey?: string } = {}
): Promise<unknown> {
  const cachePath = options.cacheKey ? cacheFile(options.cacheKey) : null;
  if (cachePath) {
    const cached = await readFresh(cachePath);
    if (cached !== null) return cached;
  }
  const headers = options.headers ?? {};
  const response = await request(service, url, headers, REQUEST_TIMEOUT_MS).catch(
    async (error: unknown) => {
      // Pixabay answers 429 to requests sent at the same moment, well below its limit.
      if (service !== 'Pixabay' || !(error instanceof StockHttpError) || error.status !== 429) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, PIXABAY_RETRY_MS));
      return request(service, url, headers, REQUEST_TIMEOUT_MS);
    }
  );
  const body: unknown = await response.json();
  if (cachePath) {
    await mkdir(join(getPhotoshopMcpHomeDir(), 'cache'), { recursive: true, mode: 0o700 });
    await writeFile(cachePath, JSON.stringify(body));
  }
  return body;
}

export async function fetchText(service: string, url: string): Promise<string> {
  return (await request(service, url, {}, REQUEST_TIMEOUT_MS)).text();
}

export async function fetchBytes(service: string, url: string): Promise<Buffer> {
  const response = await request(service, url, {}, DOWNLOAD_TIMEOUT_MS);
  const tooLarge = () => new Error(`The ${service} file is larger than 60 MB.`);
  if (Number(response.headers.get('content-length') ?? 0) > MAX_DOWNLOAD_BYTES) throw tooLarge();
  if (!response.body) throw new Error(`${service} returned an empty file.`);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > MAX_DOWNLOAD_BYTES) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** cacheKey must not contain an API key; it is hashed for the file name only. */
function cacheFile(cacheKey: string): string {
  const name = createHash('sha256').update(cacheKey).digest('hex');
  return join(getPhotoshopMcpHomeDir(), 'cache', `${name}.json`);
}

async function readFresh(path: string): Promise<unknown | null> {
  try {
    const info = await stat(path);
    if (Date.now() - info.mtimeMs > CACHE_TTL_MS) return null;
    return JSON.parse(await readFile(path, 'utf8')) as unknown;
  } catch {
    return null;
  }
}
