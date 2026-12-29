import { fetchJson, fetchText } from './http.js';

/** Licences that allow commercial use without a visible credit. */
const NO_CREDIT_LICENSES = new Set([
  'MIT',
  'MIT-0',
  'Apache-2.0',
  'ISC',
  'CC0-1.0',
  'Unlicense',
  '0BSD',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'OFL-1.1',
]);
const CREDIT_LICENSES = /^CC-BY-\d/;

export interface IconInfo {
  icon: string;
  set: string;
  author: string;
  license: string;
  license_url: string;
  credit_required: boolean;
  recolorable: boolean;
  preview_url: string;
}

interface IconSet {
  name?: string;
  author?: { name?: string };
  license?: { title?: string; spdx?: string; url?: string };
  palette?: boolean;
}

function describeIcon(icon: string, set: IconSet): IconInfo {
  const license = set.license?.spdx || set.license?.title || 'unknown';
  return {
    icon,
    set: set.name ?? icon.split(':')[0],
    author: set.author?.name ?? 'unknown',
    license,
    license_url: set.license?.url ?? '',
    credit_required: !NO_CREDIT_LICENSES.has(license),
    recolorable: set.palette !== true,
    preview_url: `https://api.iconify.design/${icon.replace(':', '/')}.svg`,
  };
}

function isUsable(info: IconInfo, allowCredit: boolean): boolean {
  if (!info.credit_required) return true;
  return allowCredit && CREDIT_LICENSES.test(info.license);
}

/**
 * Iconify needs every word to match, so "knee pain" can find nothing usable while
 * "knee" finds many. In that case each word is searched on its own.
 */
export async function searchIcons(
  query: string,
  limit: number,
  allowCredit: boolean
): Promise<{ icons: IconInfo[]; matchedSeparateWords: boolean }> {
  const icons = await searchOnce(query, limit, allowCredit);
  const words = [...new Set(query.split(/\s+/).filter((word) => word.length > 2))].slice(0, 4);
  if (icons.length > 0 || words.length < 2) return { icons, matchedSeparateWords: false };
  const perWord = Math.max(1, Math.ceil(limit / words.length));
  const groups = await Promise.all(words.map((word) => searchOnce(word, perWord, allowCredit)));
  const unique = new Map(groups.flat().map((icon) => [icon.icon, icon]));
  return { icons: [...unique.values()].slice(0, limit), matchedSeparateWords: unique.size > 0 };
}

async function searchOnce(query: string, limit: number, allowCredit: boolean): Promise<IconInfo[]> {
  // Ask for more than needed, because the licence filter drops some.
  const params = new URLSearchParams({ query, limit: '200' });
  const body = (await fetchJson('Iconify', `https://api.iconify.design/search?${params}`)) as {
    icons?: string[];
    collections?: Record<string, IconSet>;
  };
  const sets = body.collections ?? {};
  const usable = (body.icons ?? [])
    .map((icon) => describeIcon(icon, sets[icon.split(':')[0]] ?? {}))
    .filter((info) => isUsable(info, allowCredit));
  return spreadAcrossSets(usable, limit);
}

/** Round-robin over icon sets, so one large set does not fill the list. */
export function spreadAcrossSets(icons: IconInfo[], limit: number): IconInfo[] {
  const bySet = new Map<string, IconInfo[]>();
  for (const icon of icons) {
    const prefix = icon.icon.split(':')[0];
    bySet.set(prefix, [...(bySet.get(prefix) ?? []), icon]);
  }
  const out: IconInfo[] = [];
  for (let round = 0; out.length < Math.min(limit, icons.length); round++) {
    for (const group of bySet.values()) {
      if (group[round] && out.length < limit) out.push(group[round]);
    }
  }
  return out;
}

export async function getIconSvg(
  icon: string,
  color: string | undefined,
  allowCredit: boolean
): Promise<{ info: IconInfo; svg: string }> {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*:[a-z0-9]+(-[a-z0-9]+)*$/.test(icon)) {
    throw new Error('icon must look like "mdi:instagram", from photoshop_search_icons.');
  }
  const [prefix, name] = icon.split(':');
  const sets = (await fetchJson(
    'Iconify',
    `https://api.iconify.design/collections?prefix=${prefix}`
  )) as Record<string, IconSet>;
  if (!sets[prefix]) throw new Error(`Iconify has no icon set named ${prefix}.`);
  const info = describeIcon(icon, sets[prefix]);
  if (!isUsable(info, allowCredit)) {
    throw new Error(
      `${icon} is licensed ${info.license}. Pick another icon` +
        (CREDIT_LICENSES.test(info.license) ? ', or pass allow_credit_required if a visible credit is fine.' : '.')
    );
  }
  const params = new URLSearchParams({ height: '1024' });
  if (color) params.set('color', color);
  const svg = await fetchText('Iconify', `https://api.iconify.design/${prefix}/${name}.svg?${params}`);
  if (!svg.trimStart().startsWith('<svg')) throw new Error(`Iconify has no icon named ${icon}.`);
  if (/<(animate|set)\b/i.test(svg)) {
    throw new Error(`${icon} is an animated icon, which Photoshop cannot show correctly. Pick another icon.`);
  }
  return { info, svg };
}
