import { ToolDefinition, ToolResult } from '../core/tool-registry.js';
import { PhotoshopConnection } from '../platform/connection.js';
import type { PhotoshopErrorCode } from '../errors/envelope.js';
import {
  atomicFailure,
  atomicFailureFromError,
  atomicSuccess,
  parseSnippetResult,
  runSnippet,
} from './atomic-shared.js';
import {
  checkSubpaths,
  countPoints,
  drawPathArgsSchema,
  drawSvgPathArgsSchema,
  fitSubpaths,
  formatZodError,
  normalizeSubpaths,
  parseSvgPath,
  pathBounds,
  SvgPathError,
  transformSubpaths,
  type PathOutput,
  type PathSubpath,
  type RenderOptions,
} from './path-geometry.js';

/**
 * Pen tool: vector paths, shape layers, stroked/filled pixels and selections
 * built from anchor points with bezier handles (or from SVG path data).
 *
 * ExtendScript DOM: Document.pathItems.add(name, SubPathInfo[]) with PathPointInfo
 * anchors. PathPointInfo.leftDirection is the "in" handle and rightDirection the
 * "out" handle (Photoshop JavaScript Reference, PathPointInfo).
 * The DOM reads path coordinates in points (1/72 in), so the snippet sets the
 * document to 72 ppi without resampling while it adds the path, then restores it.
 * All of it runs inside one suspendHistory step, so a single undo removes it.
 */

const SHAPE_OPERATION: Record<string, string> = {
  add: 'SHAPEADD',
  subtract: 'SHAPESUBTRACT',
  intersect: 'SHAPEINTERSECT',
  exclude: 'SHAPEXOR',
};

const OUTPUT_DESCRIPTION =
  'What to make from the path. path (default): a saved path in the Paths panel, like the Pen tool in Path mode. ' +
  'shape_layer: an editable vector shape layer (Pen tool in Shape mode) with fill and/or stroke. ' +
  'pixels: fill and/or stroke the path onto a raster layer (new layer by default). ' +
  'selection: load the path as a pixel selection.';

const COLOR_PROPS = {
  red: { type: 'number', minimum: 0, maximum: 255 },
  green: { type: 'number', minimum: 0, maximum: 255 },
  blue: { type: 'number', minimum: 0, maximum: 255 },
};

const POINT_SCHEMA = {
  type: 'object',
  properties: {
    x: { type: 'number', description: 'Anchor x in document pixels' },
    y: { type: 'number', description: 'Anchor y in document pixels (y grows downwards)' },
    in: {
      type: 'object',
      description:
        'Incoming bezier handle (controls the curve arriving from the previous anchor). Omit for a sharp corner.',
      properties: { x: { type: 'number' }, y: { type: 'number' } },
      required: ['x', 'y'],
    },
    out: {
      type: 'object',
      description:
        'Outgoing bezier handle (controls the curve leaving towards the next anchor). Omit for a sharp corner.',
      properties: { x: { type: 'number' }, y: { type: 'number' } },
      required: ['x', 'y'],
    },
    smooth: {
      type: 'boolean',
      description: 'Smooth point (handles move together). Default: detected from the handles.',
    },
  },
  required: ['x', 'y'],
};

const RENDER_PROPERTIES = {
  output: {
    type: 'string',
    enum: ['path', 'shape_layer', 'pixels', 'selection'],
    description: OUTPUT_DESCRIPTION,
  },
  name: {
    type: 'string',
    description:
      'Name of the saved path in the Paths panel (default "Pen Path"; a number is added if taken)',
  },
  layer_name: {
    type: 'string',
    description: 'Name for the new shape or pixel layer (default "Pen Shape" / "Pen Stroke")',
  },
  fill: {
    type: 'object',
    description:
      'Fill color for shape_layer or pixels. shape_layer defaults to black fill when neither fill nor stroke is given.',
    properties: COLOR_PROPS,
    required: ['red', 'green', 'blue'],
  },
  stroke: {
    type: 'object',
    description: 'Stroke color and width in pixels (default width 2) for shape_layer or pixels.',
    properties: {
      ...COLOR_PROPS,
      width: { type: 'number', minimum: 0.1, maximum: 1000, description: 'Stroke width in pixels' },
    },
    required: ['red', 'green', 'blue'],
  },
  new_layer: {
    type: 'boolean',
    description:
      'pixels output only: paint on a new layer (default true). false paints on the active layer and overwrites its pixels.',
  },
  keep_path: {
    type: 'boolean',
    description:
      'Keep the path in the Paths panel after making a shape layer, pixels or selection (default false). Always kept for output path.',
  },
  feather: {
    type: 'number',
    minimum: 0,
    maximum: 250,
    description: 'selection output only: feather radius in pixels (default 0)',
  },
  anti_alias: {
    type: 'boolean',
    description: 'Anti-alias selection and pixel fill edges (default true)',
  },
};

export function createPathTools(connection: PhotoshopConnection): ToolDefinition[] {
  return [
    {
      tool: {
        name: 'photoshop_draw_path',
        description:
          'Pen tool: draw a vector path from anchor points with optional bezier handles, open or closed, then keep it as a path or turn it into a shape layer, painted pixels or a selection.\n\n' +
          'Users often say: pen tool, draw a path, vector shape, custom shape, draw a curve, outline this, trace.\n\n' +
          'Use when: you know the anchor points (and curve handles) of the shape. Straight segments need only x/y; curves need in/out handles.\n' +
          'Do NOT use when: you have SVG path data (a d attribute) — use photoshop_draw_svg_path.\n' +
          'Do NOT use when: a plain rectangle or ellipse selection is enough — use photoshop_select_rectangle or photoshop_select_ellipse.\n\n' +
          'Returns: JSON { ok, summary, details: { output, path_name?, layer_name?, subpath_count, point_count, bounds } }.\n' +
          'Preconditions: active document; for output pixels with new_layer false, an unlocked raster active layer.\n' +
          'Side effects: adds a path, a layer, pixels or a selection; not idempotent (a second call adds another). One history step, reversible with photoshop_undo.',
        inputSchema: {
          type: 'object',
          properties: {
            points: {
              type: 'array',
              description:
                'Shorthand for one subpath: the anchor points in drawing order. Use subpaths instead for several shapes or holes.',
              items: POINT_SCHEMA,
              minItems: 2,
            },
            closed: {
              type: 'boolean',
              description: 'With points: close the path back to the first anchor (default false).',
            },
            subpaths: {
              type: 'array',
              description: 'One entry per separate shape in the path (e.g. letters, holes).',
              items: {
                type: 'object',
                properties: {
                  points: { type: 'array', items: POINT_SCHEMA, minItems: 2 },
                  closed: { type: 'boolean', description: 'Close this subpath (default false)' },
                  operation: {
                    type: 'string',
                    enum: ['add', 'subtract', 'intersect', 'exclude'],
                    description:
                      'How this subpath combines with the ones before it (default add; subtract makes a hole)',
                  },
                },
                required: ['points'],
              },
            },
            ...RENDER_PROPERTIES,
          },
        },
      },
      handler: async (args) => drawPath(connection, args),
    },
    {
      tool: {
        name: 'photoshop_draw_svg_path',
        description:
          'Pen tool from SVG: convert SVG path data (the d attribute, e.g. "M10 10 C 40 0 60 0 90 10 Z") into a Photoshop path, then keep it as a path or turn it into a shape layer, painted pixels or a selection.\n\n' +
          'Users often say: import this SVG, recreate this icon or logo as a vector, draw this shape from SVG.\n\n' +
          'Use when: you have or can write SVG path data, for example to recreate vector art, icons or lettering. Supports M L H V C S Q T A Z, absolute and relative.\n' +
          'Do NOT use when: you only have a few anchor points — photoshop_draw_path is simpler.\n' +
          'Do NOT use when: you want to place a whole SVG file as an image — use photoshop_place_image.\n\n' +
          'Returns: JSON { ok, summary, details: { output, path_name?, layer_name?, subpath_count, point_count, bounds } }.\n' +
          'Preconditions: active document. Coordinates are SVG user units mapped to pixels by scale and offset (or fit_to).\n' +
          'Side effects: adds a path, a layer, pixels or a selection; not idempotent (a second call adds another). One history step, reversible with photoshop_undo.',
        inputSchema: {
          type: 'object',
          properties: {
            svg_path: {
              type: 'string',
              description:
                'SVG path data (the d attribute). Several subpaths are allowed (several M commands).',
            },
            scale: {
              type: 'number',
              description:
                'Multiply SVG coordinates by this (default 1). Ignored when fit_to is given.',
            },
            offset_x: {
              type: 'number',
              description:
                'Pixels added to x after scaling (default 0). Ignored when fit_to is given.',
            },
            offset_y: {
              type: 'number',
              description:
                'Pixels added to y after scaling (default 0). Ignored when fit_to is given.',
            },
            fit_to: {
              type: 'object',
              description: 'Scale the shape uniformly to fit and center it in this pixel box.',
              properties: {
                left: { type: 'number' },
                top: { type: 'number' },
                width: { type: 'number' },
                height: { type: 'number' },
              },
              required: ['left', 'top', 'width', 'height'],
            },
            ...RENDER_PROPERTIES,
          },
          required: ['svg_path'],
        },
      },
      handler: async (args) => drawSvgPath(connection, args),
    },
    {
      tool: {
        name: 'photoshop_list_paths',
        description:
          'List the paths in the active document (Paths panel): name, kind, subpath and anchor counts (read-only).\n\n' +
          'Use when: checking which paths exist after photoshop_draw_path, or before reusing a saved path.\n' +
          'Do NOT use when: you need layers — use photoshop_get_layers.\n\n' +
          'Returns: JSON { ok, summary, details: { count, paths: [{ name, kind, subpath_count, point_count }] } }.\n' +
          'Preconditions: active document. Side effects: none.',
        inputSchema: {
          type: 'object',
          properties: {},
        },
      },
      handler: async () => listPaths(connection),
    },
    {
      tool: {
        name: 'photoshop_selection_to_path',
        description:
          'Convert the active pixel selection into a work path (Paths panel → Make Work Path).\n\n' +
          'Users often say: make a path from the selection, vectorize this selection, turn the cutout into a path.\n\n' +
          'Use when: a selection (e.g. from photoshop_select_subject) should become an editable vector path or shape.\n' +
          'Do NOT use when: no selection exists — create one first.\n\n' +
          'Returns: JSON { ok, summary, details: { path_name, tolerance, subpath_count, point_count } }.\n' +
          'Preconditions: active document and active pixel selection.\n' +
          'Side effects: replaces the current Work Path; the selection is turned into the path. Reversible with photoshop_undo.',
        inputSchema: {
          type: 'object',
          properties: {
            tolerance: {
              type: 'number',
              minimum: 0.5,
              maximum: 10,
              description:
                'Path tolerance in pixels, 0.5 to 10 (default 2). Lower follows the edge more closely with more anchors.',
            },
            name: {
              type: 'string',
              description:
                'Optional: save the work path under this name so later calls do not replace it.',
            },
          },
        },
      },
      handler: async (args) => selectionToPath(connection, args),
    },
  ];
}

// ---------------------------------------------------------------------------
// ExtendScript
// ---------------------------------------------------------------------------

/** JSON literal safe to embed in ExtendScript (ES3): non-ASCII escaped. */
export function toExtendScriptLiteral(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (ch) => {
    return '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0');
  });
}

const round = (n: number) => Math.round(n * 1000) / 1000;

export interface DrawSpec {
  output: PathOutput;
  name: string;
  layer_name: string;
  fill: { red: number; green: number; blue: number } | null;
  stroke: { red: number; green: number; blue: number; width: number } | null;
  new_layer: boolean;
  keep_path: boolean;
  feather: number;
  anti_alias: boolean;
  subpaths: {
    closed: boolean;
    op: string;
    pts: number[][]; // [x, y, inX, inY, outX, outY, smooth(0|1)]
  }[];
}

export function buildDrawSpec(subpaths: PathSubpath[], options: RenderOptions): DrawSpec {
  const output = options.output ?? 'path';
  let fill = options.fill ?? null;
  const stroke = options.stroke ? { ...options.stroke, width: options.stroke.width ?? 2 } : null;
  if (output === 'shape_layer' && !fill && !stroke) fill = { red: 0, green: 0, blue: 0 };
  return {
    output,
    name: options.name ?? 'Pen Path',
    layer_name: options.layer_name ?? (output === 'shape_layer' ? 'Pen Shape' : 'Pen Stroke'),
    fill,
    stroke,
    new_layer: options.new_layer ?? true,
    keep_path: output === 'path' ? true : (options.keep_path ?? false),
    feather: options.feather ?? 0,
    anti_alias: options.anti_alias ?? true,
    subpaths: subpaths.map((sp) => ({
      closed: sp.closed,
      op: SHAPE_OPERATION[sp.operation] ?? 'SHAPEADD',
      pts: sp.points.map((p) => [
        round(p.x),
        round(p.y),
        round(p.in.x),
        round(p.in.y),
        round(p.out.x),
        round(p.out.y),
        p.smooth ? 1 : 0,
      ]),
    })),
  };
}

const PATH_HELPERS = `
function __mcp_p_c(s) { return app.charIDToTypeID(s); }
function __mcp_p_s(s) { return app.stringIDToTypeID(s); }
function __mcp_p_rgb(c) {
  var d = new ActionDescriptor();
  d.putDouble(__mcp_p_c('Rd  '), c.red);
  d.putDouble(__mcp_p_c('Grn '), c.green);
  d.putDouble(__mcp_p_c('Bl  '), c.blue);
  return d;
}
function __mcp_p_solid(c) {
  var col = new SolidColor();
  col.rgb.red = c.red; col.rgb.green = c.green; col.rgb.blue = c.blue;
  return col;
}
function __mcp_p_uniqueName(doc, base) {
  var name = base;
  var n = 2;
  for (;;) {
    var taken = false;
    for (var i = 0; i < doc.pathItems.length; i++) {
      if (doc.pathItems[i].name === name) { taken = true; break; }
    }
    if (!taken) return name;
    name = base + ' ' + n;
    n++;
  }
}
function __mcp_p_countPoints(item) {
  var subs = 0; var pts = 0;
  try {
    subs = item.subPathItems.length;
    for (var i = 0; i < subs; i++) pts += item.subPathItems[i].pathPoints.length;
  } catch (e) {}
  return { subs: subs, pts: pts };
}
`;

/** Build the ExtendScript that draws the path described by spec. */
export function buildDrawPathScript(spec: DrawSpec): string {
  return `
${PATH_HELPERS}
if (app.documents.length === 0) {
  return { ok: false, code: 'no_document', message: 'No active document' };
}
var doc = app.activeDocument;
var SPEC = ${toExtendScriptLiteral(spec)};
var __mcp_path_result = null;
var __mcp_path_fn = function() {
  var res = { ok: true, output: SPEC.output };

  if (SPEC.output === 'pixels' && !SPEC.new_layer) {
    var al = doc.activeLayer;
    if (al.typename !== 'ArtLayer' || al.kind !== LayerKind.NORMAL) {
      return { ok: false, code: 'invalid_layer', message: 'Active layer must be a normal pixel layer to paint on it (or use new_layer true)' };
    }
    if (al.allLocked || al.pixelsLocked) {
      return { ok: false, code: 'layer_locked', message: 'Active layer is locked' };
    }
  }

  var subInfos = [];
  for (var s = 0; s < SPEC.subpaths.length; s++) {
    var sp = SPEC.subpaths[s];
    var infos = [];
    for (var p = 0; p < sp.pts.length; p++) {
      var v = sp.pts[p];
      var info = new PathPointInfo();
      info.kind = v[6] ? PointKind.SMOOTHPOINT : PointKind.CORNERPOINT;
      info.anchor = [v[0], v[1]];
      info.leftDirection = [v[2], v[3]];
      info.rightDirection = [v[4], v[5]];
      infos.push(info);
    }
    var sub = new SubPathInfo();
    sub.closed = sp.closed;
    sub.operation = ShapeOperation[sp.op];
    sub.entireSubPath = infos;
    subInfos.push(sub);
  }

  var origRes = doc.resolution;
  var resChanged = false;
  var item = null;
  var pathName = __mcp_p_uniqueName(doc, SPEC.name);
  try {
    if (Math.abs(origRes - 72) > 0.0001) {
      doc.resizeImage(undefined, undefined, 72, ResampleMethod.NONE);
      resChanged = true;
    }
    item = doc.pathItems.add(pathName, subInfos);
  } finally {
    if (resChanged) {
      try { doc.resizeImage(undefined, undefined, origRes, ResampleMethod.NONE); } catch (eRes) {}
    }
  }
  res.path_name = item.name;

  if (SPEC.output === 'selection') {
    item.makeSelection(SPEC.feather, SPEC.anti_alias, SelectionType.REPLACE);
    res.has_selection = true;
  } else if (SPEC.output === 'shape_layer') {
    item.select();
    var baseColor = SPEC.fill ? SPEC.fill : SPEC.stroke;
    var mk = new ActionDescriptor();
    var mkRef = new ActionReference();
    mkRef.putClass(__mcp_p_s('contentLayer'));
    mk.putReference(__mcp_p_c('null'), mkRef);
    var usng = new ActionDescriptor();
    var typ = new ActionDescriptor();
    typ.putObject(__mcp_p_c('Clr '), __mcp_p_c('RGBC'), __mcp_p_rgb(baseColor));
    usng.putObject(__mcp_p_c('Type'), __mcp_p_s('solidColorLayer'), typ);
    mk.putObject(__mcp_p_c('Usng'), __mcp_p_s('contentLayer'), usng);
    executeAction(__mcp_p_c('Mk  '), mk, DialogModes.NO);

    if (SPEC.stroke) {
      var st = new ActionDescriptor();
      var stRef = new ActionReference();
      stRef.putEnumerated(__mcp_p_s('contentLayer'), __mcp_p_c('Ordn'), __mcp_p_c('Trgt'));
      st.putReference(__mcp_p_c('null'), stRef);
      var shapeStyle = new ActionDescriptor();
      var ss = new ActionDescriptor();
      ss.putInteger(__mcp_p_s('strokeStyleVersion'), 2);
      ss.putBoolean(__mcp_p_s('strokeEnabled'), true);
      ss.putBoolean(__mcp_p_s('fillEnabled'), SPEC.fill ? true : false);
      ss.putUnitDouble(__mcp_p_s('strokeStyleLineWidth'), __mcp_p_c('#Pxl'), SPEC.stroke.width);
      ss.putEnumerated(__mcp_p_s('strokeStyleLineAlignment'), __mcp_p_s('strokeStyleLineAlignment'), __mcp_p_s('strokeStyleAlignCenter'));
      ss.putEnumerated(__mcp_p_s('strokeStyleLineCapType'), __mcp_p_s('strokeStyleLineCapType'), __mcp_p_s('strokeStyleRoundCap'));
      ss.putEnumerated(__mcp_p_s('strokeStyleLineJoinType'), __mcp_p_s('strokeStyleLineJoinType'), __mcp_p_s('strokeStyleRoundJoin'));
      var content = new ActionDescriptor();
      content.putObject(__mcp_p_c('Clr '), __mcp_p_c('RGBC'), __mcp_p_rgb(SPEC.stroke));
      ss.putObject(__mcp_p_s('strokeStyleContent'), __mcp_p_s('solidColorLayer'), content);
      shapeStyle.putObject(__mcp_p_s('strokeStyle'), __mcp_p_s('strokeStyle'), ss);
      st.putObject(__mcp_p_c('T   '), __mcp_p_s('shapeStyle'), shapeStyle);
      try {
        executeAction(__mcp_p_c('setd'), st, DialogModes.NO);
        res.stroke_applied = true;
      } catch (eStroke) {
        res.stroke_applied = false;
        res.stroke_error = String(eStroke.message || eStroke);
      }
    }
    try { doc.activeLayer.name = SPEC.layer_name; } catch (eName) {}
    res.layer_name = doc.activeLayer.name;
  } else if (SPEC.output === 'pixels') {
    if (SPEC.new_layer) {
      var layer = doc.artLayers.add();
      layer.name = SPEC.layer_name;
    }
    res.layer_name = doc.activeLayer.name;
    if (SPEC.fill) {
      item.fillPath(__mcp_p_solid(SPEC.fill), ColorBlendMode.NORMAL, 100, false, 0, SPEC.anti_alias, true);
      res.filled = true;
    }
    if (SPEC.stroke) {
      var origFg = null;
      try { origFg = app.foregroundColor; } catch (eFg) {}
      app.foregroundColor = __mcp_p_solid(SPEC.stroke);
      try {
        var tool = new ActionDescriptor();
        var toolRef = new ActionReference();
        toolRef.putClass(__mcp_p_s('paintbrushTool'));
        tool.putReference(__mcp_p_c('null'), toolRef);
        executeAction(__mcp_p_c('slct'), tool, DialogModes.NO);
        var br = new ActionDescriptor();
        var brRef = new ActionReference();
        brRef.putEnumerated(__mcp_p_c('Brsh'), __mcp_p_c('Ordn'), __mcp_p_c('Trgt'));
        br.putReference(__mcp_p_c('null'), brRef);
        var brSize = new ActionDescriptor();
        brSize.putUnitDouble(__mcp_p_s('masterDiameter'), __mcp_p_c('#Pxl'), SPEC.stroke.width);
        brSize.putUnitDouble(__mcp_p_c('Hrdn'), __mcp_p_c('#Prc'), 100);
        br.putObject(__mcp_p_c('T   '), __mcp_p_c('Brsh'), brSize);
        executeAction(__mcp_p_c('setd'), br, DialogModes.NO);
        res.brush_size_set = true;
      } catch (eBrush) {
        res.brush_size_set = false;
      }
      try {
        item.strokePath(ToolType.BRUSH, false);
        res.stroked = true;
      } finally {
        if (origFg) { try { app.foregroundColor = origFg; } catch (eRestore) {} }
      }
    }
    if (!SPEC.fill && !SPEC.stroke) {
      return { ok: false, code: 'invalid_arguments', message: 'output pixels needs fill or stroke' };
    }
  }

  var counts = __mcp_p_countPoints(item);
  res.subpath_count = counts.subs;
  res.point_count = counts.pts;

  if (!SPEC.keep_path) {
    try { item.remove(); res.path_name = null; } catch (eRm) {}
  }
  return res;
};
doc.suspendHistory('Pen Tool (MCP)', 'try { __mcp_path_result = __mcp_path_fn(); } catch (ePath) { __mcp_path_result = { ok: false, code: "path_runtime_error", message: ePath.message || String(ePath) }; }');
if (!__mcp_path_result) {
  __mcp_path_result = { ok: false, code: 'path_runtime_error', message: 'Path step produced no result' };
}
return __mcp_path_result;
`;
}

export function buildListPathsScript(): string {
  return `
${PATH_HELPERS}
if (app.documents.length === 0) {
  return { ok: false, code: 'no_document', message: 'No active document' };
}
var doc = app.activeDocument;
var paths = [];
for (var i = 0; i < doc.pathItems.length; i++) {
  var it = doc.pathItems[i];
  var c = __mcp_p_countPoints(it);
  var kind = '';
  try { kind = String(it.kind).replace('PathKind.', '').toLowerCase(); } catch (eKind) {}
  paths.push({ name: it.name, kind: kind, subpath_count: c.subs, point_count: c.pts });
}
return { ok: true, count: paths.length, paths: paths };
`;
}

export function buildSelectionToPathScript(tolerance: number, name: string | null): string {
  return `
${PATH_HELPERS}
if (app.documents.length === 0) {
  return { ok: false, code: 'no_document', message: 'No active document' };
}
var doc = app.activeDocument;
var hasSel = false;
try { hasSel = !!(doc.selection && doc.selection.bounds); } catch (eSel) { hasSel = false; }
if (!hasSel) {
  return { ok: false, code: 'selection_required', message: 'No active selection to convert' };
}
var NAME = ${toExtendScriptLiteral(name)};
doc.selection.makeWorkPath(${tolerance});
var item = null;
for (var i = 0; i < doc.pathItems.length; i++) {
  if (doc.pathItems[i].kind === PathKind.WORKPATH) { item = doc.pathItems[i]; break; }
}
if (!item) {
  return { ok: false, code: 'path_runtime_error', message: 'Work path was not created' };
}
if (NAME) {
  try { item.name = __mcp_p_uniqueName(doc, NAME); } catch (eName) {}
}
var c = __mcp_p_countPoints(item);
return { ok: true, path_name: item.name, subpath_count: c.subs, point_count: c.pts };
`;
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

function invalid(message: string, suggested = 'photoshop_get_state'): ToolResult {
  return atomicFailure({
    ok: false,
    code: 'invalid_arguments',
    message,
    suggested_next_tool: suggested,
  });
}

function mapFailure(parsed: Record<string, unknown>, fallback: string): ToolResult | null {
  if (parsed.ok !== false) return null;
  const raw = typeof parsed.code === 'string' ? parsed.code : '';
  const code: PhotoshopErrorCode =
    raw === 'no_document'
      ? 'no_active_document'
      : raw === 'selection_required'
        ? 'selection_required'
        : raw === 'invalid_arguments' || raw === 'invalid_layer' || raw === 'layer_locked'
          ? 'invalid_arguments'
          : 'extendscript_runtime_error';
  return atomicFailure({
    ok: false,
    code,
    message: String(parsed.message || fallback),
    suggested_next_tool:
      code === 'selection_required' ? 'photoshop_select_subject' : 'photoshop_get_state',
  });
}

async function runDraw(
  connection: PhotoshopConnection,
  subpaths: PathSubpath[],
  options: RenderOptions
): Promise<ToolResult> {
  const problem = checkSubpaths(subpaths);
  if (problem) return invalid(problem);
  const output = options.output ?? 'path';
  if (output === 'pixels' && !options.fill && !options.stroke) {
    return invalid('output pixels needs fill and/or stroke');
  }

  const spec = buildDrawSpec(subpaths, options);
  const bounds = pathBounds(subpaths);
  try {
    const raw = await runSnippet(connection, buildDrawPathScript(spec));
    const parsed = parseSnippetResult(raw);
    if (!parsed) {
      return atomicFailureFromError(
        new Error(`Snippet returned unparseable payload: ${String(raw)}`)
      );
    }
    const failure = mapFailure(parsed, 'Drawing the path failed');
    if (failure) return failure;

    const details: Record<string, unknown> = {
      output,
      subpath_count: parsed.subpath_count ?? subpaths.length,
      point_count: parsed.point_count ?? countPoints(subpaths),
      bounds,
    };
    for (const key of [
      'path_name',
      'layer_name',
      'stroke_applied',
      'stroke_error',
      'brush_size_set',
      'filled',
      'stroked',
      'has_selection',
    ]) {
      if (parsed[key] !== undefined && parsed[key] !== null) details[key] = parsed[key];
    }
    const summary =
      output === 'path'
        ? `Path "${String(parsed.path_name)}" created`
        : output === 'shape_layer'
          ? `Shape layer "${String(parsed.layer_name)}" created from path`
          : output === 'pixels'
            ? `Path painted on layer "${String(parsed.layer_name)}"`
            : 'Path loaded as selection';
    return atomicSuccess(
      summary,
      details,
      output === 'path' ? 'photoshop_list_paths' : 'photoshop_get_preview'
    );
  } catch (error) {
    return atomicFailureFromError(error);
  }
}

async function drawPath(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const parsed = drawPathArgsSchema.safeParse(args);
  if (!parsed.success) return invalid(formatZodError(parsed.error));
  const a = parsed.data;
  if (!a.subpaths && !a.points) return invalid('give points (one shape) or subpaths');
  if (a.subpaths && a.points) return invalid('give either points or subpaths, not both');
  const input = a.subpaths ?? [{ points: a.points!, closed: a.closed ?? false }];
  return runDraw(connection, normalizeSubpaths(input), a);
}

async function drawSvgPath(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const parsed = drawSvgPathArgsSchema.safeParse(args);
  if (!parsed.success) return invalid(formatZodError(parsed.error));
  const a = parsed.data;
  let subpaths: PathSubpath[];
  try {
    subpaths = parseSvgPath(a.svg_path);
  } catch (error) {
    if (error instanceof SvgPathError) return invalid(`svg_path: ${error.message}`);
    throw error;
  }
  if (a.fit_to) {
    subpaths = fitSubpaths(subpaths, a.fit_to);
  } else {
    const s = a.scale ?? 1;
    const ox = a.offset_x ?? 0;
    const oy = a.offset_y ?? 0;
    if (s !== 1 || ox !== 0 || oy !== 0) {
      subpaths = transformSubpaths(subpaths, (v) => ({ x: v.x * s + ox, y: v.y * s + oy }));
    }
  }
  return runDraw(connection, subpaths, a);
}

async function listPaths(connection: PhotoshopConnection): Promise<ToolResult> {
  try {
    const raw = await runSnippet(connection, buildListPathsScript());
    const parsed = parseSnippetResult(raw);
    if (!parsed) {
      return atomicFailureFromError(
        new Error(`Snippet returned unparseable payload: ${String(raw)}`)
      );
    }
    const failure = mapFailure(parsed, 'Failed to list paths');
    if (failure) return failure;
    const count = typeof parsed.count === 'number' ? parsed.count : 0;
    return atomicSuccess(
      count === 0 ? 'No paths in the document' : `${count} path(s) in the document`,
      { count, paths: parsed.paths ?? [] },
      count === 0 ? 'photoshop_draw_path' : 'photoshop_get_preview'
    );
  } catch (error) {
    return atomicFailureFromError(error);
  }
}

async function selectionToPath(
  connection: PhotoshopConnection,
  args: Record<string, unknown>
): Promise<ToolResult> {
  const rawTol = args.tolerance;
  let tolerance = 2;
  if (rawTol !== undefined) {
    if (typeof rawTol !== 'number' || !Number.isFinite(rawTol)) {
      return invalid('tolerance must be a number between 0.5 and 10');
    }
    tolerance = Math.min(10, Math.max(0.5, rawTol));
  }
  const name =
    typeof args.name === 'string' && args.name.trim() ? args.name.trim().slice(0, 200) : null;
  try {
    const raw = await runSnippet(connection, buildSelectionToPathScript(tolerance, name));
    const parsed = parseSnippetResult(raw);
    if (!parsed) {
      return atomicFailureFromError(
        new Error(`Snippet returned unparseable payload: ${String(raw)}`)
      );
    }
    const failure = mapFailure(parsed, 'Failed to convert selection to path');
    if (failure) return failure;
    return atomicSuccess(
      `Selection converted to path "${String(parsed.path_name)}"`,
      {
        path_name: parsed.path_name,
        tolerance,
        subpath_count: parsed.subpath_count,
        point_count: parsed.point_count,
      },
      'photoshop_list_paths'
    );
  } catch (error) {
    return atomicFailureFromError(error);
  }
}
