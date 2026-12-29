import { fetchJson } from './http.js';
import { getApiKey, requireApiKey, type KeyedSource } from './keys.js';

export type PhotoSource = KeyedSource | 'openverse';
export const PHOTO_SOURCES: readonly PhotoSource[] = ['pexels', 'pixabay', 'unsplash', 'openverse'];

export interface StockPhoto {
  source: PhotoSource;
  id: string;
  title: string;
  width: number;
  height: number;
  author: string;
  author_url: string;
  page_url: string;
  preview_url: string;
  license: string;
  license_url: string;
  credit_required: boolean;
  credit: string;
}

export interface DownloadablePhoto extends StockPhoto {
  downloadUrl: string;
  /** Unsplash: must be requested when a photo is used. */
  trackingUrl?: string;
}

export interface PhotoQuery {
  query: string;
  limit: number;
  orientation?: 'landscape' | 'portrait' | 'square';
  transparent?: boolean;
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(obj) : []);
const str = (value: unknown): string =>
  typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
const num = (value: unknown): number => (typeof value === 'number' ? value : 0);

export function parsePexels(raw: unknown): DownloadablePhoto {
  const p = obj(raw);
  const src = obj(p.src);
  const author = str(p.photographer);
  return {
    source: 'pexels',
    id: str(p.id),
    title: str(p.alt),
    width: num(p.width),
    height: num(p.height),
    author,
    author_url: str(p.photographer_url),
    page_url: str(p.url),
    preview_url: str(src.medium),
    license: 'Pexels License',
    license_url: 'https://www.pexels.com/license/',
    credit_required: false,
    credit: `Photo by ${author} on Pexels`,
    downloadUrl: str(src.original),
  };
}

export function parsePixabay(raw: unknown): DownloadablePhoto {
  const p = obj(raw);
  const author = str(p.user);
  return {
    source: 'pixabay',
    id: str(p.id),
    title: str(p.tags),
    // The API serves at most 1280 px on the long side without full access.
    ...pixabaySize(num(p.imageWidth), num(p.imageHeight)),
    author,
    author_url: `https://pixabay.com/users/${encodeURIComponent(author)}-${str(p.user_id)}/`,
    page_url: str(p.pageURL),
    preview_url: str(p.webformatURL),
    license: 'Pixabay Content License',
    license_url: 'https://pixabay.com/service/license-summary/',
    credit_required: false,
    credit: `Image by ${author} on Pixabay`,
    downloadUrl: str(p.largeImageURL),
  };
}

function pixabaySize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, 1280 / Math.max(width, height, 1));
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

export function parseUnsplash(raw: unknown): DownloadablePhoto {
  const p = obj(raw);
  const user = obj(p.user);
  const links = obj(p.links);
  const urls = obj(p.urls);
  const author = str(user.name);
  const referral = '?utm_source=photoshop_mcp&utm_medium=referral';
  return {
    source: 'unsplash',
    id: str(p.id),
    title: str(p.alt_description) || str(p.description),
    width: num(p.width),
    height: num(p.height),
    author,
    author_url: `${str(obj(user.links).html)}${referral}`,
    page_url: `${str(links.html)}${referral}`,
    preview_url: str(urls.small),
    license: 'Unsplash License',
    license_url: 'https://unsplash.com/license',
    credit_required: true,
    credit: `Photo by ${author} on Unsplash`,
    downloadUrl: str(urls.full),
    trackingUrl: str(links.download_location),
  };
}

export function parseOpenverse(raw: unknown): DownloadablePhoto {
  const p = obj(raw);
  const code = str(p.license);
  const publicDomain = code === 'cc0' || code === 'pdm';
  const version = str(p.license_version);
  const license = publicDomain
    ? code === 'cc0'
      ? 'CC0'
      : 'Public Domain Mark'
    : `CC ${code.toUpperCase()} ${version}`.trim();
  const author = str(p.creator) || 'unknown author';
  const title = str(p.title);
  return {
    source: 'openverse',
    id: str(p.id),
    title,
    width: num(p.width),
    height: num(p.height),
    author,
    author_url: str(p.creator_url),
    page_url: str(p.foreign_landing_url),
    preview_url: str(p.thumbnail) || str(p.url),
    license,
    license_url: str(p.license_url),
    credit_required: !publicDomain,
    credit: str(p.attribution) || `"${title}" by ${author}, ${license}`,
    downloadUrl: str(p.url),
  };
}

/** Sources searched by default: every photo site with a key, or Openverse when there is none. */
export function defaultPhotoSources(transparent: boolean): PhotoSource[] {
  // Only Pixabay has a transparency filter.
  if (transparent) return ['pixabay'];
  const keyed = (['pexels', 'pixabay', 'unsplash'] as const).filter((s) => getApiKey(s) !== null);
  return keyed.length > 0 ? [...keyed] : ['openverse'];
}

export async function searchPhotos(
  source: PhotoSource,
  { query, limit, orientation, transparent }: PhotoQuery
): Promise<StockPhoto[]> {
  const found = await searchSource(source, { query, limit, orientation, transparent });
  return found.slice(0, limit).map(publicPhoto);
}

export function publicPhoto(photo: DownloadablePhoto): StockPhoto {
  const { downloadUrl: _download, trackingUrl: _tracking, ...rest } = photo;
  return rest;
}

async function searchSource(source: PhotoSource, q: PhotoQuery): Promise<DownloadablePhoto[]> {
  if (source === 'pexels') {
    const params = new URLSearchParams({ query: q.query, per_page: String(q.limit) });
    if (q.orientation) params.set('orientation', q.orientation);
    const body = await fetchJson('Pexels', `https://api.pexels.com/v1/search?${params}`, {
      headers: { Authorization: requireApiKey('pexels') },
    });
    return list(obj(body).photos).map(parsePexels);
  }
  if (source === 'pixabay') {
    // Pixabay accepts 3 to 200 results and queries up to 100 characters.
    const params = new URLSearchParams({
      q: q.query.slice(0, 100),
      per_page: String(Math.max(3, q.limit)),
      safesearch: 'true',
    });
    if (q.transparent) params.set('colors', 'transparent');
    if (q.orientation === 'landscape') params.set('orientation', 'horizontal');
    if (q.orientation === 'portrait') params.set('orientation', 'vertical');
    return list(obj(await pixabay(params)).hits).map(parsePixabay);
  }
  if (source === 'unsplash') {
    const params = new URLSearchParams({
      query: q.query,
      per_page: String(q.limit),
      content_filter: 'high',
    });
    if (q.orientation) {
      params.set('orientation', q.orientation === 'square' ? 'squarish' : q.orientation);
    }
    const body = await fetchJson('Unsplash', `https://api.unsplash.com/search/photos?${params}`, {
      headers: unsplashHeaders(),
    });
    return list(obj(body).results).map(parseUnsplash);
  }
  // No NC, ND or SA licences: results must be usable in an edited commercial design.
  const params = new URLSearchParams({
    q: q.query,
    license: 'cc0,pdm,by',
    page_size: String(q.limit),
  });
  if (q.orientation) {
    const ratio = { landscape: 'wide', portrait: 'tall', square: 'square' }[q.orientation];
    params.set('aspect_ratio', ratio);
  }
  const url = `https://api.openverse.org/v1/images/?${params}`;
  // Cached because anonymous use allows only a few searches a day.
  const body = await fetchJson('Openverse', url, { cacheKey: url });
  return list(obj(body).results).map(parseOpenverse);
}

/** Looks the photo up again by id, so a download address never comes from tool arguments. */
export async function getPhoto(source: PhotoSource, id: string): Promise<DownloadablePhoto> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('id is not a valid photo id.');
  if (source === 'pexels') {
    return parsePexels(
      await fetchJson('Pexels', `https://api.pexels.com/v1/photos/${id}`, {
        headers: { Authorization: requireApiKey('pexels') },
      })
    );
  }
  if (source === 'pixabay') {
    const hit = list(obj(await pixabay(new URLSearchParams({ id }))).hits)[0];
    if (!hit) throw new Error('Pixabay has no image with that id.');
    return parsePixabay(hit);
  }
  if (source === 'unsplash') {
    return parseUnsplash(
      await fetchJson('Unsplash', `https://api.unsplash.com/photos/${id}`, {
        headers: unsplashHeaders(),
      })
    );
  }
  const photo = parseOpenverse(
    await fetchJson('Openverse', `https://api.openverse.org/v1/images/${id}/`)
  );
  if (!/^(CC0|Public Domain Mark|CC BY [\d.]+|CC BY)$/.test(photo.license)) {
    throw new Error(`This Openverse image is ${photo.license}, which does not suit edited commercial designs.`);
  }
  return photo;
}

/** Unsplash asks apps to report each use of a photo. */
export async function reportUnsplashUse(photo: DownloadablePhoto): Promise<void> {
  if (!photo.trackingUrl) return;
  if (new URL(photo.trackingUrl).hostname !== 'api.unsplash.com') return;
  await fetchJson('Unsplash', photo.trackingUrl, { headers: unsplashHeaders() });
}

function unsplashHeaders(): Record<string, string> {
  return { Authorization: `Client-ID ${requireApiKey('unsplash')}`, 'Accept-Version': 'v1' };
}

async function pixabay(params: URLSearchParams): Promise<unknown> {
  const key = requireApiKey('pixabay');
  const cacheKey = `pixabay?${params}`;
  return fetchJson('Pixabay', `https://pixabay.com/api/?key=${encodeURIComponent(key)}&${params}`, {
    cacheKey,
  });
}
