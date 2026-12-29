import open from 'open';
import { ToolDefinition, ToolResult } from '../core/tool-registry.js';
import { PhotoshopConnection } from '../platform/connection.js';
import { ExtendScriptSnippets, type PlaceFit } from '../api/extendscript.js';
import { installUserFont } from '../platform/install-font.js';
import { downloadFont, searchFonts } from '../stock/fonts.js';
import { fetchBytes } from '../stock/http.js';
import { getIconSvg, searchIcons } from '../stock/icons.js';
import { openKeyPage } from '../stock/key-page.js';
import { keysOnThisComputer, syncKeysIfDue } from '../stock/key-sync.js';
import { creditsFilePath, imageExtension, recordCredit, saveAsset } from '../stock/library.js';
import {
  defaultPhotoSources,
  getPhoto,
  PHOTO_SOURCES,
  reportUnsplashUse,
  searchPhotos,
  type PhotoSource,
  type StockPhoto,
} from '../stock/photos.js';
import {
  atomicFailure,
  atomicFailureFromError,
  atomicSuccess,
  parseSnippetResult,
  runSnippet,
} from './atomic-shared.js';
import { refreshPhotoshopFontList } from './text-tools.js';

type Args = Record<string, unknown>;

const POSITION_PROPERTIES = {
  x: { type: 'number', description: 'Canvas X of the top-left corner in pixels (default: centered)' },
  y: { type: 'number', description: 'Canvas Y of the top-left corner in pixels (default: centered)' },
  layer_name: { type: 'string', description: 'Name for the new layer' },
} as const;

export function createStockTools(connection: PhotoshopConnection): ToolDefinition[] {
  return [
    {
      tool: {
        name: 'photoshop_setup_photo_keys',
        description:
          'Open a page on this computer where the owner of this MCP signs in, so their Pexels, Pixabay and Unsplash keys work here.\n\n' +
          'Use when: a photo search says a key is missing, on a new computer, or when a key must be added or changed.\n' +
          'Do NOT use when: searching icons or fonts, which need no key.\n\n' +
          'The user types the password and keys on that page only. Never ask for them in chat, and do not fill in the page yourself.\n' +
          'Returns: the page address and which sites already have a key here. Side effects: opens the browser; after sign-in, saves the keys and the login on this computer.',
        inputSchema: { type: 'object', properties: {} },
      },
      handler: async () => setupPhotoKeys(),
    },
    {
      tool: {
        name: 'photoshop_search_stock_photos',
        description:
          'Search free stock photo sites: Pexels, Pixabay, Unsplash and Openverse.\n\n' +
          'Use when: a design needs a real photo, or a ready-made transparent PNG (transparent: true, Pixabay only).\n' +
          'Do NOT use when: the user wants an AI image (photoshop_generate_image) or an icon (photoshop_search_icons).\n\n' +
          'Pexels, Pixabay and Unsplash each need a free API key that the user saves themselves; never ask for a key in chat. Without keys only Openverse works, and it allows few searches a day.\n' +
          'Returns: photos with source, id, size, author, license, credit_required and preview_url. Pass source and id to photoshop_add_stock_photo.\n' +
          'Side effects: sends the search words to those sites. Does not change the document.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'What to look for, in English for best results' },
            source: {
              type: 'string',
              enum: ['all', ...PHOTO_SOURCES],
              description: 'Site to search (default: all sites that have a key)',
              default: 'all',
            },
            orientation: { type: 'string', enum: ['landscape', 'portrait', 'square'] },
            transparent: {
              type: 'boolean',
              description: 'Only images with a transparent background',
              default: false,
            },
            limit: { type: 'number', description: 'Results per site', default: 8, minimum: 1, maximum: 30 },
          },
          required: ['query'],
        },
      },
      handler: async (args) => searchStockPhotos(args),
    },
    {
      tool: {
        name: 'photoshop_add_stock_photo',
        description:
          'Download a photo found with photoshop_search_stock_photos and place it as a Smart Object layer.\n\n' +
          'Use when: the user picked a search result, or asked you to choose one.\n' +
          'Do NOT use when: the image is already on this computer — use photoshop_place_image.\n\n' +
          'Default size: covers the whole canvas. Give width and/or height to fit it into a box instead.\n' +
          'If credit_required is true, tell the user the credit text. Do not present a person in a stock photo as a real customer or patient.\n' +
          'Returns: layer name, bounds, file path, credit, credits_file.\n' +
          'Preconditions: active document. Side effects: saves the file and its license under ~/.photoshop-mcp/assets and adds a layer.',
        inputSchema: {
          type: 'object',
          properties: {
            source: { type: 'string', enum: [...PHOTO_SOURCES] },
            id: { type: 'string', description: 'Photo id from the search result' },
            width: { type: 'number', description: 'Maximum width in pixels', minimum: 1 },
            height: { type: 'number', description: 'Maximum height in pixels', minimum: 1 },
            ...POSITION_PROPERTIES,
          },
          required: ['source', 'id'],
        },
      },
      handler: async (args) => addStockPhoto(connection, args),
    },
    {
      tool: {
        name: 'photoshop_search_icons',
        description:
          'Search free vector icons across the open icon sets on Iconify. No key needed.\n\n' +
          'Use when: a design needs an icon, such as instagram, phone, knee pain or delivery.\n' +
          'Do NOT use when: you already have SVG path data — use photoshop_draw_svg_path.\n\n' +
          'By default only icons that need no visible credit are returned. Brand logos stay trademarks of their owners.\n' +
          'Returns: icons with name, set, author, license, recolorable and preview_url. Pass the icon name to photoshop_add_icon. Use one set across a design so the icons match.\n' +
          'Side effects: sends the search words to Iconify. Does not change the document.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'One or two English words, such as "knee pain"' },
            allow_credit_required: {
              type: 'boolean',
              description: 'Also return CC BY icons, which need a visible credit',
              default: false,
            },
            limit: { type: 'number', default: 20, minimum: 1, maximum: 60 },
          },
          required: ['query'],
        },
      },
      handler: async (args) => findIcons(args),
    },
    {
      tool: {
        name: 'photoshop_add_icon',
        description:
          'Download an icon found with photoshop_search_icons and place it as a vector Smart Object layer.\n\n' +
          'Use when: adding an icon to the open design.\n' +
          'Do NOT use when: the SVG file is already on this computer — use photoshop_place_image.\n\n' +
          'color applies only to icons marked recolorable.\n' +
          'Returns: layer name, bounds, file path, credit, credits_file.\n' +
          'Preconditions: active document. Side effects: saves the SVG and its license under ~/.photoshop-mcp/assets and adds a layer.',
        inputSchema: {
          type: 'object',
          properties: {
            icon: { type: 'string', description: 'Icon name such as "mdi:instagram"' },
            size: {
              type: 'number',
              description: 'Longest side in pixels (default: 256)',
              default: 256,
              minimum: 1,
            },
            color: { type: 'string', description: 'Hex color such as "#E1306C" (default: black)' },
            allow_credit_required: { type: 'boolean', default: false },
            ...POSITION_PROPERTIES,
          },
          required: ['icon'],
        },
      },
      handler: async (args) => addIcon(connection, args),
    },
    {
      tool: {
        name: 'photoshop_search_free_fonts',
        description:
          'Search Google Fonts, which are free for commercial use. No key needed.\n\n' +
          'Use when: a design needs a font that is not installed. For Hindi or Marathi text set script to devanagari.\n' +
          'Do NOT use when: looking for a font already on this computer — use photoshop_list_fonts.\n\n' +
          'Returns: families with category, weights, scripts and license. Pass the family to photoshop_add_free_font.\n' +
          'Side effects: downloads the font catalogue. Does not change the document.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Part of the family name; omit to browse' },
            script: { type: 'string', description: 'Script the font must support, such as devanagari or latin' },
            category: {
              type: 'string',
              enum: ['sans-serif', 'serif', 'display', 'handwriting', 'monospace'],
            },
            limit: { type: 'number', default: 30, minimum: 1, maximum: 100 },
          },
        },
      },
      handler: async (args) => findFonts(args),
    },
    {
      tool: {
        name: 'photoshop_add_free_font',
        description:
          'Download a Google Fonts family, install it for the current user and reload Photoshop\'s font list.\n\n' +
          'Use when: photoshop_search_free_fonts found the family the design needs.\n' +
          'Do NOT use when: the user already has the font file — use photoshop_install_font.\n\n' +
          'A variable font installs every weight at once, so weights is ignored for it.\n' +
          'Returns: post_script_names to pass to photoshop_set_text_font, and fonts_refreshed.\n' +
          'Side effects: saves the font and its license under ~/.photoshop-mcp/assets and writes the current-user font folder.',
        inputSchema: {
          type: 'object',
          properties: {
            family: { type: 'string', description: 'Exact family name, such as "Poppins"' },
            weights: {
              type: 'array',
              items: { type: 'number', minimum: 100, maximum: 900 },
              description: 'Weights to install (default: 400 and 700)',
            },
            italic: { type: 'boolean', default: false },
          },
          required: ['family'],
        },
      },
      handler: async (args) => addFreeFont(connection, args),
    },
  ];
}

function text(args: Args, name: string): string | undefined {
  const value = args[name];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function positive(args: Args, name: string): number | undefined {
  const value = args[name];
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function count(args: Args, fallback: number, max: number): number {
  return Math.min(max, Math.max(1, Math.round(positive(args, 'limit') ?? fallback)));
}

function missing(name: string): ToolResult {
  return invalid(`${name} is required.`);
}

function invalid(message: string): ToolResult {
  return atomicFailure({ ok: false, code: 'invalid_arguments', message });
}

async function setupPhotoKeys(): Promise<ToolResult> {
  try {
    const url = await openKeyPage();
    const opened = await open(url).then(
      () => true,
      () => false
    );
    return atomicSuccess(
      `${opened ? 'Opened the key page in the browser.' : 'Ask the user to open the page address on this computer.'} It closes after 15 minutes.`,
      { url, keys_on_this_computer: keysOnThisComputer() },
      'photoshop_search_stock_photos'
    );
  } catch (error) {
    return stockFailure(messageOf(error));
  }
}

async function searchStockPhotos(args: Args): Promise<ToolResult> {
  const query = text(args, 'query');
  if (!query) return missing('query');
  await syncKeysIfDue();
  const transparent = args.transparent === true;
  const requested = text(args, 'source') ?? 'all';
  if (requested !== 'all' && !PHOTO_SOURCES.includes(requested as PhotoSource)) {
    return invalid(`source must be all, ${PHOTO_SOURCES.join(', ')}.`);
  }
  if (transparent && requested !== 'all' && requested !== 'pixabay') {
    return invalid('Only Pixabay can filter for transparent images.');
  }
  const sources =
    requested === 'all' ? defaultPhotoSources(transparent) : [requested as PhotoSource];
  const orientation = text(args, 'orientation') as 'landscape' | 'portrait' | 'square' | undefined;
  const limit = count(args, 8, 30);

  const settled = await Promise.allSettled(
    sources.map((source) => searchPhotos(source, { query, limit, orientation, transparent }))
  );
  const photos: StockPhoto[] = [];
  const failed: Array<{ source: PhotoSource; message: string }> = [];
  settled.forEach((result, i) => {
    if (result.status === 'fulfilled') photos.push(...result.value);
    else failed.push({ source: sources[i], message: messageOf(result.reason) });
  });
  if (failed.length === sources.length) return stockFailure(failed.map((f) => f.message).join(' '));
  return atomicSuccess(
    `Found ${photos.length} photos for "${query}" on ${sources.join(', ')}.`,
    { photos, ...(failed.length ? { failed } : {}) },
    'photoshop_add_stock_photo'
  );
}

async function addStockPhoto(connection: PhotoshopConnection, args: Args): Promise<ToolResult> {
  const source = text(args, 'source') as PhotoSource | undefined;
  const id = typeof args.id === 'number' ? String(args.id) : text(args, 'id');
  if (!source || !PHOTO_SOURCES.includes(source)) return missing('source');
  if (!id) return missing('id');
  let photo;
  let file;
  try {
    photo = await getPhoto(source, id);
    const data = await fetchBytes(source, photo.downloadUrl);
    const extension = imageExtension(data);
    if (!extension) throw new Error('The downloaded file is not a JPEG, PNG or WebP image.');
    file = await saveAsset('photos', `${source}-${id}.${extension}`, data);
    if (source === 'unsplash') await reportUnsplashUse(photo);
    await recordCredit({
      kind: 'photos',
      file,
      source,
      title: photo.title,
      author: photo.author,
      license: photo.license,
      licenseUrl: photo.license_url,
      pageUrl: photo.page_url,
      creditRequired: photo.credit_required,
    });
  } catch (error) {
    return stockFailure(messageOf(error));
  }
  const width = positive(args, 'width');
  const height = positive(args, 'height');
  return place(connection, args, file, {
    fit: width || height ? { mode: 'contain', width, height } : { mode: 'cover' },
    defaultName: `Photo ${source} ${id}`,
    credit: photo.credit,
    creditRequired: photo.credit_required,
    license: photo.license,
  });
}

async function findIcons(args: Args): Promise<ToolResult> {
  const query = text(args, 'query');
  if (!query) return missing('query');
  try {
    const { icons, matchedSeparateWords } = await searchIcons(
      query,
      count(args, 20, 60),
      args.allow_credit_required === true
    );
    const summary = matchedSeparateWords
      ? `No usable icon matches all of "${query}"; showing ${icons.length} icons that match one of its words.`
      : `Found ${icons.length} icons for "${query}".`;
    return atomicSuccess(summary, { icons }, 'photoshop_add_icon');
  } catch (error) {
    return stockFailure(messageOf(error));
  }
}

async function addIcon(connection: PhotoshopConnection, args: Args): Promise<ToolResult> {
  const icon = text(args, 'icon');
  if (!icon) return missing('icon');
  const color = text(args, 'color') ?? '#000000';
  if (!/^#[0-9a-f]{6}$/i.test(color)) return invalid('color must be a hex color such as "#E1306C".');
  let found;
  let file;
  try {
    found = await getIconSvg(icon, color, args.allow_credit_required === true);
    const name = `${icon.replace(':', '-')}-${color.slice(1).toLowerCase()}.svg`;
    file = await saveAsset('icons', name, found.svg);
    await recordCredit({
      kind: 'icons',
      file,
      source: `Iconify: ${found.info.set}`,
      title: icon,
      author: found.info.author,
      license: found.info.license,
      licenseUrl: found.info.license_url,
      pageUrl: found.info.preview_url,
      creditRequired: found.info.credit_required,
    });
  } catch (error) {
    return stockFailure(messageOf(error));
  }
  const size = positive(args, 'size') ?? 256;
  return place(connection, args, file, {
    fit: { mode: 'contain', width: size, height: size },
    defaultName: `Icon ${icon}`,
    credit: `${found.info.set} by ${found.info.author} (${found.info.license})`,
    creditRequired: found.info.credit_required,
    license: found.info.license,
  });
}

async function findFonts(args: Args): Promise<ToolResult> {
  try {
    const found = await searchFonts({
      query: text(args, 'query'),
      script: text(args, 'script')?.toLowerCase(),
      category: text(args, 'category'),
      limit: count(args, 30, 100),
    });
    return atomicSuccess(
      `Found ${found.total} font families; showing ${found.fonts.length}.`,
      { ...found },
      'photoshop_add_free_font'
    );
  } catch (error) {
    return stockFailure(messageOf(error));
  }
}

async function addFreeFont(connection: PhotoshopConnection, args: Args): Promise<ToolResult> {
  const family = text(args, 'family');
  if (!family) return missing('family');
  const asked = Array.isArray(args.weights)
    ? args.weights.filter((w): w is number => typeof w === 'number')
    : [];
  try {
    const font = await downloadFont(family, asked.length ? asked : [400, 700], args.italic === true);
    const names: string[] = [];
    const paths: string[] = [];
    for (const { filename, data } of font.files) {
      const file = await saveAsset('fonts', filename, data);
      const installed = await installUserFont(file);
      names.push(...installed.postScriptNames);
      paths.push(installed.installedPath);
      await recordCredit({
        kind: 'fonts',
        file: installed.installedPath,
        source: 'Google Fonts',
        title: font.family,
        author: '',
        license: font.license,
        licenseUrl: `https://spdx.org/licenses/${font.license}.html`,
        pageUrl: font.pageUrl,
        creditRequired: false,
      });
    }
    const refresh = await refreshPhotoshopFontList(connection, names);
    const needsRestart = refresh.photoshopRunning && !refresh.refreshed;
    return atomicSuccess(
      `Installed ${font.family}.` +
        (needsRestart ? ' Photoshop does not list it yet; restart Photoshop.' : ''),
      {
        family: font.family,
        license: font.license,
        post_script_names: names,
        installed_paths: paths,
        fonts_refreshed: refresh.refreshed,
        visible_post_script_names: refresh.visible,
        needs_photoshop_restart: needsRestart,
      },
      'photoshop_set_text_font'
    );
  } catch (error) {
    return stockFailure(messageOf(error));
  }
}

async function place(
  connection: PhotoshopConnection,
  args: Args,
  file: string,
  options: {
    fit: PlaceFit;
    defaultName: string;
    credit: string;
    creditRequired: boolean;
    license: string;
  }
): Promise<ToolResult> {
  const coordinate = (name: string) => {
    const value = args[name];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  };
  const layerName = text(args, 'layer_name') ?? options.defaultName;
  try {
    const raw = await runSnippet(
      connection,
      ExtendScriptSnippets.placeFitted(file, options.fit, coordinate('x'), coordinate('y'), layerName)
    );
    return atomicSuccess(`Added "${layerName}".`, {
      ...(parseSnippetResult(raw) ?? {}),
      file,
      license: options.license,
      credit: options.credit,
      credit_required: options.creditRequired,
      credits_file: creditsFilePath(),
    });
  } catch (error) {
    return atomicFailureFromError(error);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Site and key problems are not Photoshop errors, so they skip classifyError's Photoshop hints. */
function stockFailure(message: string): ToolResult {
  return atomicFailure({ ok: false, code: 'stock_source_failed', message });
}
