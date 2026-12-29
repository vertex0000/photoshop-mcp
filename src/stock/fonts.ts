import { fetchBytes, fetchJson, fetchText } from './http.js';

const RAW = 'https://raw.githubusercontent.com/google/fonts/main';

/** Google Fonts repository folder for each licence. */
const LICENSE_FOLDERS: Record<string, string> = {
  'OFL-1.1': 'ofl',
  'Apache-2.0': 'apache',
  'UFL-1.0': 'ufl',
};

export interface FontFamily {
  family: string;
  category: string;
  weights: number[];
  scripts: string[];
  license: string;
}

interface CatalogEntry extends Record<string, unknown> {
  id: string;
  family: string;
  subsets: string[];
  weights: number[];
  category: string;
  license: string;
  type: string;
}

async function catalog(): Promise<CatalogEntry[]> {
  const url = 'https://api.fontsource.org/v1/fonts';
  const body = (await fetchJson('Google Fonts catalogue', url, { cacheKey: url })) as CatalogEntry[];
  return body.filter((font) => font.type === 'google' && LICENSE_FOLDERS[font.license]);
}

export async function searchFonts(filter: {
  query?: string;
  script?: string;
  category?: string;
  limit: number;
}): Promise<{ total: number; fonts: FontFamily[] }> {
  const query = filter.query?.toLowerCase();
  const matches = (await catalog()).filter(
    (font) =>
      (!query || font.family.toLowerCase().includes(query)) &&
      (!filter.script || font.subsets.includes(filter.script)) &&
      (!filter.category || font.category === filter.category)
  );
  return {
    total: matches.length,
    fonts: matches.slice(0, filter.limit).map((font) => ({
      family: font.family,
      category: font.category,
      weights: font.weights,
      scripts: font.subsets,
      license: font.license,
    })),
  };
}

export interface FontFile {
  filename: string;
  style: string;
  weight: number;
}

/** Reads the font files listed in a Google Fonts METADATA.pb. */
export function parseFontMetadata(text: string): FontFile[] {
  return [...text.matchAll(/^fonts \{\n([\s\S]*?)^\}/gm)].flatMap(([, block]) => {
    const filename = /^\s*filename: "([^"]+)"/m.exec(block)?.[1];
    const style = /^\s*style: "([^"]+)"/m.exec(block)?.[1];
    const weight = Number(/^\s*weight: (\d+)/m.exec(block)?.[1]);
    // The name becomes a local file name, so only a plain font file name is accepted.
    if (!filename || !style || !/^[A-Za-z0-9_-]+(\[[A-Za-z0-9,]+\])?\.(ttf|otf)$/.test(filename)) {
      return [];
    }
    return [{ filename, style, weight }];
  });
}

/** A variable font holds every weight in one file; otherwise one file per weight. */
export function pickFontFiles(files: FontFile[], weights: number[], italic: boolean): FontFile[] {
  const styled = files.filter((file) => file.style === (italic ? 'italic' : 'normal'));
  const variable = styled.filter((file) => file.filename.includes('['));
  if (variable.length > 0) return variable;
  return styled.filter((file) => weights.includes(file.weight));
}

export async function downloadFont(
  family: string,
  weights: number[],
  italic: boolean
): Promise<{ family: string; license: string; pageUrl: string; files: Array<{ filename: string; data: Buffer }> }> {
  const entry = (await catalog()).find((f) => f.family.toLowerCase() === family.trim().toLowerCase());
  if (!entry) {
    throw new Error(`Google Fonts has no family named "${family}". Use photoshop_search_free_fonts.`);
  }
  const folder = entry.family.toLowerCase().replace(/[^a-z0-9]/g, '');
  const base = `${RAW}/${LICENSE_FOLDERS[entry.license]}/${folder}`;
  const available = parseFontMetadata(await fetchText('Google Fonts', `${base}/METADATA.pb`));
  const picked = pickFontFiles(available, weights, italic);
  if (picked.length === 0) {
    const have = available.map((f) => `${f.weight}${f.style === 'italic' ? ' italic' : ''}`);
    throw new Error(`${entry.family} does not have that weight or style. Available: ${have.join(', ')}.`);
  }
  const files = await Promise.all(
    picked.map(async ({ filename }) => ({
      filename,
      data: await fetchBytes('Google Fonts', `${base}/${encodeURIComponent(filename)}`),
    }))
  );
  return {
    family: entry.family,
    license: entry.license,
    pageUrl: `https://fonts.google.com/specimen/${encodeURIComponent(entry.family).replace(/%20/g, '+')}`,
    files,
  };
}
