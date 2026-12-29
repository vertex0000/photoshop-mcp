import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getPhotoshopMcpHomeDir } from '../lib/export-paths.js';

export type AssetKind = 'photos' | 'icons' | 'fonts';

export interface AssetCredit {
  kind: AssetKind;
  file: string;
  source: string;
  title: string;
  author: string;
  license: string;
  licenseUrl: string;
  pageUrl: string;
  creditRequired: boolean;
}

export function assetsDir(): string {
  return join(getPhotoshopMcpHomeDir(), 'assets');
}

export function creditsFilePath(): string {
  return join(assetsDir(), 'credits.csv');
}

export async function saveAsset(kind: AssetKind, name: string, data: Buffer | string): Promise<string> {
  const dir = join(assetsDir(), kind);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, name);
  await writeFile(path, data);
  return path;
}

/** Extension from the file's own bytes; null when it is not an image Photoshop can place. */
export function imageExtension(data: Buffer): 'jpg' | 'png' | 'webp' | null {
  if (data.length < 12) return null;
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'jpg';
  if (data.readUInt32BE(0) === 0x89504e47) return 'png';
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'webp';
  return null;
}

/** Quotes a CSV cell. A leading = + - @ would run as a formula in Excel, so it gets an apostrophe. */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;
}

export async function recordCredit(credit: AssetCredit): Promise<void> {
  await mkdir(assetsDir(), { recursive: true, mode: 0o700 });
  const path = creditsFilePath();
  const header =
    '\uFEFFdate,kind,file,source,title,author,license,license_url,page_url,credit_required\r\n';
  await writeFile(path, header, { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  const row = [
    new Date().toISOString(),
    credit.kind,
    credit.file,
    credit.source,
    credit.title,
    credit.author,
    credit.license,
    credit.licenseUrl,
    credit.pageUrl,
    credit.creditRequired ? 'yes' : 'no',
  ];
  await appendFile(path, `${row.map(csvCell).join(',')}\r\n`);
}
