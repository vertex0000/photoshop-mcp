/**
 * Firefly generative MCP tools (ExtendScript lane).
 * See docs/plans/2026-07-03-1149-photoshop-ai-features/pai-phase-2.0-generative-core.md.
 */
import type { ToolDefinition, ToolResult } from '../core/tool-registry.js';
import type { PhotoshopConnection } from '../platform/connection.js';
import { atomicFailure, atomicFailureFromError } from './atomic-shared.js';
import {
  clampGenerativeScale,
  ExtendScriptSnippets,
  normalizeExpandDirection,
  parseGenerativeResult,
  requireGenerativeCapability,
  runGenerativeSnippet,
} from './generative/_shared.js';

function clampFeather(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(20, Math.round(n)));
}

export function createGenerativeTools(connection: PhotoshopConnection): ToolDefinition[] {
  return [
    {
      tool: {
        name: 'photoshop_generative_fill',
        description:
          'Fill the current selection using Adobe Generative Fill (Firefly) with a text prompt.\n\n' +
          'Use when: adding or replacing content inside a selection with generative AI.\n' +
          'Do NOT use when: no selection exists — create one first or use photoshop_select_subject.\n' +
          'Do NOT use when: Photoshop version lacks generative_fill — check photoshop_get_capabilities.\n\n' +
          'Returns: { ok, summary, details: { action_id, prompt, wait } }.\n' +
          'Preconditions: PS 24+ with generative credits; active pixel selection.\n' +
          'Side effects: modifies pixels in selection; may consume Adobe generative credits.',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'Describe what to generate in the selection' },
          },
          required: ['prompt'],
        },
      },
      handler: async (args) => generativeFill(connection, args),
    },
    {
      tool: {
        name: 'photoshop_generative_remove',
        description:
          'Remove content using the AI Remove tool (or generative fill fallback) on the current selection.\n\n' +
          'Use when: erasing distractions, people, or objects with generative AI.\n' +
          'Do NOT use when: generative unavailable — fallback to photoshop_recipe_remove_distraction.\n\n' +
          'Returns: { ok, summary, details }.\n' +
          'Preconditions: selection or auto_select_subject; generative_fill capability.\n' +
          'Side effects: inpaints selected region; consumes generative credits when cloud-backed.',
        inputSchema: {
          type: 'object',
          properties: {
            feather_px: {
              type: 'number',
              description: 'Edge feather before remove (0-20, default 0)',
              minimum: 0,
              maximum: 20,
              default: 0,
            },
            auto_select_subject: {
              type: 'boolean',
              description: 'Run Select Subject when no selection exists (default false)',
              default: false,
            },
          },
        },
      },
      handler: async (args) => generativeRemove(connection, args),
    },
    {
      tool: {
        name: 'photoshop_remove_object',
        description:
          'Remove an object (logo, watermark, person, text, sticker) the user names, with the selection made for them: you pick the area, this selects it, pads it and fills it away in one step.\n\n' +
          'Users often say: remove the logo, remove this object, erase the watermark, delete that person, clean this up.\n\n' +
          'How to use: call photoshop_get_preview, find the named object in the image, convert its position to document pixels (preview size → document size from photoshop_get_state) and pass its bounding box as box. Use target subject to remove the main subject instead.\n' +
          'Use when: the user names what to remove and has not made a selection.\n' +
          'Do NOT use when: a precise selection already exists — use photoshop_generative_remove or photoshop_content_aware_fill on it.\n\n' +
          'Returns: { ok, summary, details: { method, selection_bounds, padding_px, feather_px, generative_error? } }.\n' +
          'Preconditions: active document. method generative needs Adobe sign-in and credits; auto falls back to Content-Aware Fill (no credits) when generative fails.\n' +
          'Side effects: replaces the selection, overwrites pixels on the active layer (a Background layer becomes a normal layer); not idempotent. Reversible with photoshop_undo.',
        inputSchema: {
          type: 'object',
          properties: {
            box: {
              type: 'object',
              description:
                'Bounding box of the object in document pixels. Required unless target is subject.',
              properties: {
                left: { type: 'number' },
                top: { type: 'number' },
                right: { type: 'number' },
                bottom: { type: 'number' },
              },
              required: ['left', 'top', 'right', 'bottom'],
            },
            target: {
              type: 'string',
              enum: ['box', 'subject'],
              description:
                'box (default): remove what is inside box. subject: Select Subject and remove the main subject.',
            },
            shape: {
              type: 'string',
              enum: ['rectangle', 'ellipse'],
              description: 'Selection shape for box (default rectangle; ellipse suits round logos)',
            },
            padding_px: {
              type: 'number',
              minimum: 0,
              maximum: 200,
              description:
                'Grow the selection by this many pixels so edges and shadows go too (default 8)',
            },
            feather_px: {
              type: 'number',
              minimum: 0,
              maximum: 50,
              description: 'Soften the selection edge (default 2)',
            },
            method: {
              type: 'string',
              enum: ['auto', 'generative', 'content_aware'],
              description:
                'auto (default): Generative Fill with a blank prompt, then Content-Aware Fill if that fails. generative: Firefly only. content_aware: no cloud, no credits.',
            },
          },
        },
      },
      handler: async (args) => removeObject(connection, args),
    },
    {
      tool: {
        name: 'photoshop_generative_expand',
        description:
          'Extend the canvas beyond its edges using Generative Expand (Firefly).\n\n' +
          'Use when: outpainting, extending background, or expanding composition.\n\n' +
          'Returns: { ok, summary, details: { direction, prompt, wait } }.\n' +
          'Preconditions: active document; generative_fill capability.\n' +
          'Side effects: enlarges canvas with generated content.',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: {
              type: 'string',
              description: 'Describe how to extend the image',
              default: 'extend the background naturally',
            },
            direction: {
              type: 'string',
              enum: ['left', 'right', 'top', 'bottom', 'all'],
              description: 'Expand direction (default all)',
              default: 'all',
            },
          },
        },
      },
      handler: async (args) => generativeExpand(connection, args),
    },
    {
      tool: {
        name: 'photoshop_generative_upscale',
        description:
          'Upscale the active document using Generative Upscale (PS 27+).\n\n' +
          'Use when: increasing resolution with AI detail recovery.\n' +
          'Do NOT use when: generative_upscale flag is false — use photoshop_resize_image.\n\n' +
          'Returns: { ok, summary, details }.\n' +
          'Preconditions: generative_upscale capability; signed-in Adobe account.',
        inputSchema: {
          type: 'object',
          properties: {
            target_scale: {
              type: 'number',
              enum: [2, 4],
              description: 'Target scale factor (2 or 4)',
              default: 2,
            },
          },
        },
      },
      handler: async (args) => generativeUpscale(connection, args),
    },
    {
      tool: {
        name: 'photoshop_sky_replacement',
        description:
          'Replace the sky using Photoshop native Sky Replacement when available.\n\n' +
          'Use when: a sky image path is provided and native AI sky replacement is supported.\n' +
          'Fallback: photoshop_recipe_sky_blend for manual composite.\n\n' +
          'Returns: { ok, summary, details }.\n' +
          'Preconditions: active document; optional sky_image_path for custom sky.',
        inputSchema: {
          type: 'object',
          properties: {
            sky_image_path: {
              type: 'string',
              description: 'Optional absolute path to a sky image file',
            },
          },
        },
      },
      handler: async (args) => skyReplacement(connection, args),
    },
    {
      tool: {
        name: 'photoshop_generate_image',
        description:
          'Photoshop Generate Image (Firefly ImageGen): create an image from a text prompt.\n\n' +
          'Use when: the user asks for ImageGen, text-to-image, or a new picture from a description.\n\n' +
          'Returns: { ok, summary, details }.\n' +
          'Preconditions: generative_fill capability; Adobe generative credits.',
        inputSchema: {
          type: 'object',
          properties: {
            prompt: { type: 'string', description: 'Image description' },
            width: {
              type: 'number',
              description: 'Width if creating new doc (default 1024)',
              default: 1024,
            },
            height: {
              type: 'number',
              description: 'Height if creating new doc (default 1024)',
              default: 1024,
            },
          },
          required: ['prompt'],
        },
      },
      handler: async (args) => generateImage(connection, args),
    },
  ];
}

async function generativeFill(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const blocked = await requireGenerativeCapability(connection, 'generative_fill');
  if (blocked) return blocked;

  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!prompt) {
    return parseGenerativeResult({
      ok: false,
      code: 'generative_unavailable',
      message: 'prompt is required',
    });
  }

  const raw = await runGenerativeSnippet(connection, ExtendScriptSnippets.generativeFill(prompt));
  return parseGenerativeResult(raw);
}

async function generativeRemove(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const blocked = await requireGenerativeCapability(connection, 'generative_fill');
  if (blocked) return blocked;

  const feather = clampFeather(args.feather_px);
  const autoSelect = args.auto_select_subject === true;

  const raw = await runGenerativeSnippet(
    connection,
    ExtendScriptSnippets.generativeRemove(feather, autoSelect)
  );
  return parseGenerativeResult(raw);
}

async function generativeExpand(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const blocked = await requireGenerativeCapability(connection, 'generative_fill');
  if (blocked) return blocked;

  const prompt =
    typeof args.prompt === 'string' && args.prompt.trim()
      ? args.prompt.trim()
      : 'extend the background naturally';
  const direction = normalizeExpandDirection(args.direction);

  const raw = await runGenerativeSnippet(
    connection,
    ExtendScriptSnippets.generativeExpand(direction, prompt)
  );
  return parseGenerativeResult(raw);
}

async function generativeUpscale(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const blocked = await requireGenerativeCapability(connection, 'generative_upscale');
  if (blocked) return blocked;

  const scale = clampGenerativeScale(args.target_scale);
  const raw = await runGenerativeSnippet(connection, ExtendScriptSnippets.generativeUpscale(scale));
  return parseGenerativeResult(raw);
}

async function skyReplacement(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const blocked = await requireGenerativeCapability(connection, 'generative_fill');
  if (blocked) return blocked;

  const skyPath = typeof args.sky_image_path === 'string' ? args.sky_image_path.trim() : '';
  const raw = await runGenerativeSnippet(connection, ExtendScriptSnippets.skyReplacement(skyPath));
  return parseGenerativeResult(raw);
}

async function generateImage(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const blocked = await requireGenerativeCapability(connection, 'generative_fill');
  if (blocked) return blocked;

  const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
  if (!prompt) {
    return parseGenerativeResult({
      ok: false,
      code: 'generative_unavailable',
      message: 'prompt is required',
    });
  }

  const width =
    typeof args.width === 'number' && Number.isFinite(args.width)
      ? Math.max(64, Math.min(4096, Math.round(args.width)))
      : 1024;
  const height =
    typeof args.height === 'number' && Number.isFinite(args.height)
      ? Math.max(64, Math.min(4096, Math.round(args.height)))
      : 1024;

  const raw = await runGenerativeSnippet(
    connection,
    ExtendScriptSnippets.generateImage(prompt, width, height)
  );
  return parseGenerativeResult(raw);
}

function clampRange(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function buildRemoveObjectScript(options: {
  target: 'box' | 'subject';
  box: { left: number; top: number; right: number; bottom: number } | null;
  shape: 'rectangle' | 'ellipse';
  padding: number;
  feather: number;
  method: 'auto' | 'generative' | 'content_aware';
}): string {
  const spec = JSON.stringify(options);
  return `
    ${ExtendScriptSnippets.generativeHelpers()}

    if (app.documents.length === 0) {
      return { ok: false, code: 'no_active_document', message: 'No active document' };
    }
    var doc = app.activeDocument;
    app.displayDialogs = DialogModes.NO;
    var O = ${spec};

    if (O.target === 'subject') {
      var picked = false;
      try { doc.selection.selectSubject(); picked = true; } catch (eSub) {}
      if (!picked) {
        try {
          var cut = new ActionDescriptor();
          cut.putBoolean(sTID('sampleAllLayers'), false);
          executeAction(sTID('autoCutout'), cut, DialogModes.NO);
        } catch (eCut) {}
      }
    } else {
      var W = doc.width.as('px');
      var H = doc.height.as('px');
      var l = Math.max(0, Math.min(W, O.box.left));
      var t = Math.max(0, Math.min(H, O.box.top));
      var r = Math.max(0, Math.min(W, O.box.right));
      var b = Math.max(0, Math.min(H, O.box.bottom));
      if (r - l < 1 || b - t < 1) {
        return { ok: false, code: 'invalid_arguments', message: 'box is outside the document or empty' };
      }
      if (O.shape === 'ellipse') {
        var sd = new ActionDescriptor();
        var sref = new ActionReference();
        sref.putProperty(cTID('Chnl'), cTID('fsel'));
        sd.putReference(cTID('null'), sref);
        var el = new ActionDescriptor();
        el.putUnitDouble(cTID('Top '), cTID('#Pxl'), t);
        el.putUnitDouble(cTID('Left'), cTID('#Pxl'), l);
        el.putUnitDouble(cTID('Btom'), cTID('#Pxl'), b);
        el.putUnitDouble(cTID('Rght'), cTID('#Pxl'), r);
        sd.putObject(cTID('T   '), cTID('Elps'), el);
        sd.putBoolean(cTID('AntA'), true);
        executeAction(cTID('setd'), sd, DialogModes.NO);
      } else {
        doc.selection.select([[l, t], [r, t], [r, b], [l, b]], SelectionType.REPLACE, 0, false);
      }
    }

    if (!__mcp_hasSelection(doc)) {
      return { ok: false, code: 'generative_no_selection', message: 'Could not select the object' };
    }
    if (O.padding > 0) { try { doc.selection.expand(new UnitValue(O.padding, 'px')); } catch (eExp) {} }
    if (O.feather > 0) { try { doc.selection.feather(new UnitValue(O.feather, 'px')); } catch (eFea) {} }
    var selBounds = null;
    try {
      var sb = doc.selection.bounds;
      selBounds = [sb[0].as('px'), sb[1].as('px'), sb[2].as('px'), sb[3].as('px')];
    } catch (eSb) {}

    try {
      var bgl = doc.backgroundLayer;
      if (bgl) bgl.isBackgroundLayer = false;
    } catch (eBg) {}

    var method = '';
    var genError = null;
    if (O.method !== 'content_aware') {
      try {
        var baselineHist = __mcp_historyIndex(doc);
        method = __mcp_syntheticFill(doc, '');
        __mcp_waitGenerativeComplete(doc, baselineHist, 90000);
      } catch (eGen) {
        genError = String(eGen.message || eGen);
        method = '';
      }
    }
    if (!method && O.method !== 'generative') {
      try {
        var cf = new ActionDescriptor();
        cf.putEnumerated(sTID('using'), sTID('fillContents'), sTID('contentAware'));
        executeAction(sTID('fill'), cf, DialogModes.NO);
        method = 'content_aware_fill';
      } catch (eCaf) {
        return { ok: false, code: 'generative_unavailable', message: 'Remove failed. Generative: ' + genError + ' | Content-Aware: ' + (eCaf.message || eCaf) };
      }
    }
    if (!method) {
      var gcode = /credit|quota|sign in|subscription/i.test(genError || '') ? 'generative_credits_exhausted' : 'generative_unavailable';
      return { ok: false, code: gcode, message: genError || 'Generative remove failed' };
    }
    try { doc.selection.deselect(); } catch (eDes) {}

    var details = { method: method, selection_bounds: selBounds, padding_px: O.padding, feather_px: O.feather };
    if (genError) details.generative_error = genError;
    return {
      ok: true,
      summary: 'Object removed with ' + method,
      details: details,
      next_suggested_tool: 'photoshop_get_preview'
    };
  `;
}

async function removeObject(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const target = args.target === 'subject' ? 'subject' : 'box';
  const method =
    args.method === 'generative' || args.method === 'content_aware' ? args.method : 'auto';
  let box: { left: number; top: number; right: number; bottom: number } | null = null;
  if (target === 'box') {
    const b = args.box as Record<string, unknown> | undefined;
    const nums = b ? [b.left, b.top, b.right, b.bottom].map(Number) : [];
    if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
      return atomicFailure({
        ok: false,
        code: 'invalid_arguments',
        message:
          'box { left, top, right, bottom } in document pixels is required (or use target subject). Find the object with photoshop_get_preview first.',
        suggested_next_tool: 'photoshop_get_preview',
      });
    }
    const [left, top, right, bottom] = nums;
    if (right <= left || bottom <= top) {
      return atomicFailure({
        ok: false,
        code: 'invalid_arguments',
        message: 'box needs right > left and bottom > top',
        suggested_next_tool: 'photoshop_get_preview',
      });
    }
    box = { left, top, right, bottom };
  }
  let effectiveMethod: 'auto' | 'generative' | 'content_aware' = method;
  if (method !== 'content_aware') {
    let blocked: ToolResult | null;
    try {
      blocked = await requireGenerativeCapability(connection, 'generative_fill');
    } catch (error) {
      return atomicFailureFromError(error);
    }
    if (blocked) {
      if (method === 'generative') return blocked;
      effectiveMethod = 'content_aware';
    }
  }
  const script = buildRemoveObjectScript({
    target,
    box,
    shape: args.shape === 'ellipse' ? 'ellipse' : 'rectangle',
    padding: clampRange(args.padding_px, 0, 200, 8),
    feather: clampRange(args.feather_px, 0, 50, 2),
    method: effectiveMethod,
  });
  try {
    const raw = await runGenerativeSnippet(connection, script);
    return parseGenerativeResult(raw);
  } catch (error) {
    return atomicFailureFromError(error);
  }
}
