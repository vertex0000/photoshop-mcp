import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExtendScriptSnippets } from '../src/api/extendscript.js';
import type { PhotoshopConnection } from '../src/platform/connection.js';
import { parseFontMetadata, pickFontFiles } from '../src/stock/fonts.js';
import { getIconSvg, searchIcons } from '../src/stock/icons.js';
import { closeKeyPage, openKeyPage } from '../src/stock/key-page.js';
import { signIn, syncKeysIfDue } from '../src/stock/key-sync.js';
import { getApiKey, requireApiKey } from '../src/stock/keys.js';
import { creditsFilePath, csvCell, imageExtension, recordCredit } from '../src/stock/library.js';
import { defaultPhotoSources, getPhoto, searchPhotos } from '../src/stock/photos.js';
import { createStockTools } from '../src/tools/stock-tools.js';

const KEY_ENVS = ['PEXELS_API_KEY', 'PIXABAY_API_KEY', 'UNSPLASH_ACCESS_KEY'];
let home: string;

function mockFetch(reply: (url: string, init: RequestInit) => Response) {
  const mock = vi.fn(async (url: string, init: RequestInit) => reply(url, init));
  vi.stubGlobal('fetch', mock);
  return mock;
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

function callTool(name: string, args: Record<string, unknown>) {
  const tool = createStockTools(undefined as unknown as PhotoshopConnection).find(
    (t) => t.tool.name === name
  );
  return tool!.handler(args).then((result) => ({
    isError: result.isError === true,
    body: JSON.parse((result.content[0] as { text: string }).text),
  }));
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'psmcp-stock-'));
  vi.stubEnv('PHOTOSHOP_MCP_HOME', home);
  for (const name of KEY_ENVS) vi.stubEnv(name, '');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(home, { recursive: true, force: true });
});

describe('stock API keys', () => {
  it('reads keys.env, including a Notepad BOM and quotes, and prefers the environment', () => {
    writeFileSync(join(home, 'keys.env'), '\uFEFFPEXELS_API_KEY="abc"\r\nPIXABAY_API_KEY=\r\n');
    expect(getApiKey('pexels')).toBe('abc');
    expect(getApiKey('pixabay')).toBeNull();
    vi.stubEnv('PEXELS_API_KEY', 'from-env');
    expect(getApiKey('pexels')).toBe('from-env');
  });

  it('says where to save a missing key', () => {
    expect(() => requireApiKey('unsplash')).toThrow(/UNSPLASH_ACCESS_KEY=.*keys\.env/);
  });
});

describe('stock photos', () => {
  it('uses Openverse only when no key is set', () => {
    expect(defaultPhotoSources(false)).toEqual(['openverse']);
    expect(defaultPhotoSources(true)).toEqual(['pixabay']);
    vi.stubEnv('PEXELS_API_KEY', 'k');
    expect(defaultPhotoSources(false)).toEqual(['pexels']);
  });

  it('caches Pixabay for a day, filters transparent, and never caches the key', async () => {
    vi.stubEnv('PIXABAY_API_KEY', 'secret-key');
    const mock = mockFetch(() => json({ hits: [{ id: 5, imageWidth: 4000, imageHeight: 2000 }] }));
    const query = { query: 'leaf', limit: 1, transparent: true };
    const [photo] = await searchPhotos('pixabay', query);
    await searchPhotos('pixabay', query);
    expect(mock).toHaveBeenCalledTimes(1);
    const url = new URL(mock.mock.calls[0][0]);
    expect(url.searchParams.get('colors')).toBe('transparent');
    expect(url.searchParams.get('per_page')).toBe('3');
    expect(photo).toMatchObject({ id: '5', width: 1280, height: 640 });
  });

  it('retries Pixabay once after a 429', async () => {
    vi.stubEnv('PIXABAY_API_KEY', 'k');
    let calls = 0;
    mockFetch(() => (++calls === 1 ? json({}, 429) : json({ hits: [{ id: 5 }] })));
    expect(await searchPhotos('pixabay', { query: 'tea', limit: 3 })).toHaveLength(1);
    expect(calls).toBe(2);
  });

  it('asks Openverse only for licences that allow edited commercial work', async () => {
    const mock = mockFetch(() => json({ results: [] }));
    await searchPhotos('openverse', { query: 'tea', limit: 2 });
    expect(new URL(mock.mock.calls[0][0]).searchParams.get('license')).toBe('cc0,pdm,by');
    mockFetch(() => json({ id: 'x', license: 'by-nc', license_version: '2.0' }));
    await expect(getPhoto('openverse', 'x')).rejects.toThrow(/CC BY-NC 2.0/);
  });

  it('rejects an id that could change the request path', async () => {
    const mock = mockFetch(() => json({}));
    await expect(getPhoto('openverse', '../stats')).rejects.toThrow(/valid photo id/);
    expect(mock).not.toHaveBeenCalled();
  });

  it('keeps the results of a working site when another fails, without leaking the key', async () => {
    vi.stubEnv('PEXELS_API_KEY', 'pexels-secret');
    vi.stubEnv('PIXABAY_API_KEY', 'pixabay-secret');
    mockFetch((url) => {
      if (url.includes('pixabay')) throw new TypeError(`failed ${url}`);
      return json({ photos: [{ id: 1, photographer: 'A', src: {} }] });
    });
    const { isError, body } = await callTool('photoshop_search_stock_photos', { query: 'tea' });
    expect(isError).toBe(false);
    expect(body.details.photos).toHaveLength(1);
    expect(body.details.failed[0].source).toBe('pixabay');
    expect(JSON.stringify(body)).not.toMatch(/secret/);
  });

  it('reports a missing key as a stock error', async () => {
    const { isError, body } = await callTool('photoshop_search_stock_photos', {
      query: 'tea',
      source: 'pexels',
    });
    expect(isError).toBe(true);
    expect(body.code).toBe('stock_source_failed');
  });
});

describe('key sync', () => {
  const login = () => join(home, 'keys-login.json');

  it('signs in, copies keys to keys.env and keeps other lines, without saving the password', async () => {
    writeFileSync(join(home, 'keys.env'), 'OTHER=1\r\nPIXABAY_API_KEY=local-pixabay\r\nPEXELS_API_KEY=\r\n');
    mockFetch((url) =>
      url.includes('/auth/')
        ? json({ access_token: 'access', refresh_token: 'refresh' })
        : json([{ name: 'PEXELS_API_KEY', value: 'remote-pexels-key' }])
    );
    expect((await signIn('a@b.c', 'hunter2-password')).stored).toEqual(['pexels']);
    const file = readFileSync(join(home, 'keys.env'), 'utf8');
    expect(file).toContain('OTHER=1');
    expect(getApiKey('pexels')).toBe('remote-pexels-key');
    expect(getApiKey('pixabay')).toBe('local-pixabay');
    expect(file + readFileSync(login(), 'utf8')).not.toContain('hunter2');
  });

  it('keeps local keys when the store is offline, and does not retry on every search', async () => {
    writeFileSync(join(home, 'keys.env'), 'PEXELS_API_KEY=local-pexels\n');
    writeFileSync(login(), JSON.stringify({ refresh_token: 'r', synced_at: 0 }));
    const mock = mockFetch(() => {
      throw new TypeError('offline');
    });
    await syncKeysIfDue();
    await syncKeysIfDue();
    expect(mock).toHaveBeenCalledTimes(1);
    expect(getApiKey('pexels')).toBe('local-pexels');
  });

  it('serves the key page only with the secret path, own host and own origin', async () => {
    const url = new URL(await openKeyPage());
    try {
      const good = await fetch(url);
      expect(good.status).toBe(200);
      expect(good.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect((await fetch(url.origin)).status).toBe(404);
      const post = (path: string, origin: string) =>
        fetch(`${url.origin}${path}`, { method: 'POST', headers: { Origin: origin }, body: '{}' });
      expect((await post(`${url.pathname}/save`, 'https://evil.example')).status).toBe(404);
      expect((await post(`${url.pathname}/save`, url.origin)).status).toBe(401);
    } finally {
      closeKeyPage();
    }
  });
});

describe('icons', () => {
  const sets = {
    mdi: { name: 'MDI', license: { spdx: 'Apache-2.0' }, palette: false },
    game: { name: 'Game', license: { spdx: 'CC-BY-3.0' } },
    moji: { name: 'Moji', license: { spdx: 'CC-BY-SA-4.0' }, palette: true },
  };

  it('returns no-credit icons by default, and never share-alike ones', async () => {
    mockFetch(() => json({ icons: ['mdi:knee', 'game:knee', 'moji:knee'], collections: sets }));
    const names = async (credit: boolean) =>
      (await searchIcons('knee', 10, credit)).icons.map((i) => i.icon);
    expect(await names(false)).toEqual(['mdi:knee']);
    expect(await names(true)).toEqual(['mdi:knee', 'game:knee']);
  });

  it('searches each word when no usable icon matches them all', async () => {
    mockFetch((url) => {
      const query = new URL(url).searchParams.get('query');
      const icons = query === 'knee pain' ? ['moji:knee-pain'] : [`mdi:${query}`];
      return json({ icons, collections: sets });
    });
    const found = await searchIcons('knee pain', 10, false);
    expect(found.matchedSeparateWords).toBe(true);
    expect(found.icons.map((i) => i.icon)).toEqual(['mdi:knee', 'mdi:pain']);
  });

  it('refuses animated icons and bad names', async () => {
    mockFetch((url) =>
      url.includes('collections') ? json({ mdi: sets.mdi }) : new Response('<svg><animate/></svg>')
    );
    await expect(getIconSvg('mdi:x', undefined, false)).rejects.toThrow(/animated/);
    await expect(getIconSvg('mdi/../x', undefined, false)).rejects.toThrow(/must look like/);
  });
});

describe('fonts', () => {
  const block = (style: string, weight: number, filename: string) =>
    `fonts {\n  name: "X"\n  style: "${style}"\n  weight: ${weight}\n  filename: "${filename}"\n}\n`;

  it('picks static files by weight and a variable file for any weight', () => {
    const fixed = parseFontMetadata(
      block('normal', 400, 'X-Regular.ttf') + block('normal', 700, 'X-Bold.ttf') + block('italic', 700, 'X-BoldItalic.ttf')
    );
    expect(pickFontFiles(fixed, [700], false).map((f) => f.filename)).toEqual(['X-Bold.ttf']);
    const variable = parseFontMetadata(block('normal', 400, 'X[CTRS,wght].ttf'));
    expect(pickFontFiles(variable, [900], false)).toHaveLength(1);
  });

  it('ignores a file name that would leave the font folder', () => {
    expect(parseFontMetadata(block('normal', 400, '../../evil.ttf'))).toEqual([]);
  });
});

describe('asset library', () => {
  it('detects image types from their bytes', () => {
    expect(imageExtension(Buffer.from([0xff, 0xd8, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe('jpg');
    expect(imageExtension(Buffer.from('<html><body></body>'))).toBeNull();
  });

  it('writes the header once and neutralises spreadsheet formulas', async () => {
    const credit = {
      kind: 'photos' as const, file: 'a.jpg', source: 'pexels', title: '=HYPERLINK("x")', author: 'A',
      license: 'L', licenseUrl: '', pageUrl: '', creditRequired: true,
    };
    await recordCredit(credit);
    await recordCredit(credit);
    const lines = readFileSync(creditsFilePath(), 'utf8').trim().split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain(csvCell('=HYPERLINK("x")'));
    expect(csvCell('=1')).toBe(`"'=1"`);
  });
});

describe('placeFitted script', () => {
  it('covers the canvas or fits a box, and centers without x/y', () => {
    const cover = ExtendScriptSnippets.placeFitted('C:\\a.jpg', { mode: 'cover' }, null, null, 'P');
    expect(cover).toContain('Math.max(scaleW, scaleH)');
    expect(cover).toContain('(canvasW - box.width) / 2');
    const box = ExtendScriptSnippets.placeFitted('C:\\a.svg', { mode: 'contain', width: 200 }, 10, 0, 'I');
    expect(box).toContain('Math.min(scaleW, scaleH)');
    expect(box).toContain('var scaleH = Infinity / box.height');
    expect(box).toContain('var targetY = 0;');
  });
});
