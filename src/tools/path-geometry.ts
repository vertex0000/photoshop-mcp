import { z } from 'zod';

/**
 * Pure geometry for the pen/path tools: input validation, SVG path-data parsing
 * and bounds. No Photoshop access here so all of it is unit-testable.
 *
 * Model: a path is a list of subpaths. Each subpath is a list of anchor points.
 * Every anchor has an incoming handle (`in`, controls the curve arriving from the
 * previous anchor) and an outgoing handle (`out`, controls the curve leaving
 * towards the next anchor). A handle equal to its anchor means a straight segment.
 * Coordinates are document pixels, origin top-left, y grows downwards (same as SVG).
 */

export const MAX_PATH_POINTS = 5000;
export const MAX_SUBPATHS = 500;

export interface Vec {
  x: number;
  y: number;
}

export interface PathAnchor {
  x: number;
  y: number;
  in: Vec;
  out: Vec;
  smooth: boolean;
}

export type ShapeOperationName = 'add' | 'subtract' | 'intersect' | 'exclude';

export interface PathSubpath {
  closed: boolean;
  operation: ShapeOperationName;
  points: PathAnchor[];
}

const finite = z.number().refine((n) => Number.isFinite(n), 'must be a finite number');

const vecSchema = z.object({ x: finite, y: finite });

export const pointInputSchema = z.object({
  x: finite,
  y: finite,
  in: vecSchema.optional(),
  out: vecSchema.optional(),
  smooth: z.boolean().optional(),
});

export const subpathInputSchema = z.object({
  points: z.array(pointInputSchema).min(1),
  closed: z.boolean().optional(),
  operation: z.enum(['add', 'subtract', 'intersect', 'exclude']).optional(),
});

export type PointInput = z.infer<typeof pointInputSchema>;
export type SubpathInput = z.infer<typeof subpathInputSchema>;

export const colorSchema = z.object({
  red: z.number().min(0).max(255),
  green: z.number().min(0).max(255),
  blue: z.number().min(0).max(255),
});

export const strokeSchema = colorSchema.extend({
  width: z.number().min(0.1).max(1000).optional(),
});

export const outputSchema = z.enum(['path', 'shape_layer', 'pixels', 'selection']);
export type PathOutput = z.infer<typeof outputSchema>;

/** Options shared by photoshop_draw_path and photoshop_draw_svg_path. */
export const renderOptionsSchema = z.object({
  output: outputSchema.optional(),
  name: z.string().min(1).max(200).optional(),
  layer_name: z.string().min(1).max(200).optional(),
  fill: colorSchema.optional(),
  stroke: strokeSchema.optional(),
  new_layer: z.boolean().optional(),
  keep_path: z.boolean().optional(),
  feather: z.number().min(0).max(250).optional(),
  anti_alias: z.boolean().optional(),
});

export type RenderOptions = z.infer<typeof renderOptionsSchema>;

export const drawPathArgsSchema = renderOptionsSchema.extend({
  subpaths: z.array(subpathInputSchema).min(1).max(MAX_SUBPATHS).optional(),
  points: z.array(pointInputSchema).min(1).optional(),
  closed: z.boolean().optional(),
});

export const drawSvgPathArgsSchema = renderOptionsSchema.extend({
  svg_path: z.string().min(1).max(500_000),
  scale: z.number().positive().max(1000).optional(),
  offset_x: finite.optional(),
  offset_y: finite.optional(),
  fit_to: z
    .object({
      left: finite,
      top: finite,
      width: z.number().positive(),
      height: z.number().positive(),
    })
    .optional(),
});

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.length ? issue.path.join('.') : 'arguments'}: ${issue.message}`)
    .join('; ');
}

const EPS = 1e-6;

function samePoint(a: Vec, b: Vec, eps = EPS): boolean {
  return Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps;
}

/** In and out handles point in opposite directions along one line. */
function isSmooth(p: PathAnchor): boolean {
  const ax = p.in.x - p.x;
  const ay = p.in.y - p.y;
  const bx = p.out.x - p.x;
  const by = p.out.y - p.y;
  const la = Math.hypot(ax, ay);
  const lb = Math.hypot(bx, by);
  if (la < 1e-3 || lb < 1e-3) return false;
  const cos = (ax * bx + ay * by) / (la * lb);
  return cos < -0.999;
}

/** Normalize user point input: missing handles collapse onto the anchor. */
export function normalizeSubpaths(subpaths: SubpathInput[]): PathSubpath[] {
  return subpaths.map((sp) => ({
    closed: sp.closed ?? false,
    operation: sp.operation ?? 'add',
    points: sp.points.map((p) => {
      const anchor: PathAnchor = {
        x: p.x,
        y: p.y,
        in: p.in ? { x: p.in.x, y: p.in.y } : { x: p.x, y: p.y },
        out: p.out ? { x: p.out.x, y: p.out.y } : { x: p.x, y: p.y },
        smooth: false,
      };
      anchor.smooth = p.smooth ?? isSmooth(anchor);
      return anchor;
    }),
  }));
}

export function countPoints(subpaths: PathSubpath[]): number {
  return subpaths.reduce((n, sp) => n + sp.points.length, 0);
}

/** Validation the schema cannot express. Returns a message, or null when fine. */
export function checkSubpaths(subpaths: PathSubpath[]): string | null {
  if (subpaths.length === 0) return 'at least one subpath is required';
  if (subpaths.length > MAX_SUBPATHS) return `at most ${MAX_SUBPATHS} subpaths`;
  const total = countPoints(subpaths);
  if (total > MAX_PATH_POINTS) return `at most ${MAX_PATH_POINTS} points in total (got ${total})`;
  for (let i = 0; i < subpaths.length; i++) {
    const sp = subpaths[i];
    if (sp.points.length < 2) {
      return `subpath ${i} needs at least 2 points (a single anchor draws nothing)`;
    }
  }
  return null;
}

/** Bounding box over anchors and handles (handles bound the bezier hull). */
export function pathBounds(subpaths: PathSubpath[]): {
  left: number;
  top: number;
  right: number;
  bottom: number;
} | null {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  const take = (v: Vec) => {
    if (v.x < left) left = v.x;
    if (v.y < top) top = v.y;
    if (v.x > right) right = v.x;
    if (v.y > bottom) bottom = v.y;
  };
  for (const sp of subpaths) {
    for (const p of sp.points) {
      take(p);
      take(p.in);
      take(p.out);
    }
  }
  if (!Number.isFinite(left)) return null;
  return { left, top, right, bottom };
}

export function transformSubpaths(subpaths: PathSubpath[], fn: (v: Vec) => Vec): PathSubpath[] {
  return subpaths.map((sp) => ({
    ...sp,
    points: sp.points.map((p) => {
      const a = fn(p);
      return { x: a.x, y: a.y, in: fn(p.in), out: fn(p.out), smooth: p.smooth };
    }),
  }));
}

/** Uniformly scale and center the path inside a box (aspect ratio kept). */
export function fitSubpaths(
  subpaths: PathSubpath[],
  box: { left: number; top: number; width: number; height: number }
): PathSubpath[] {
  const b = pathBounds(subpaths);
  if (!b) return subpaths;
  const w = b.right - b.left;
  const h = b.bottom - b.top;
  const s = Math.min(w > EPS ? box.width / w : Infinity, h > EPS ? box.height / h : Infinity);
  const scale = Number.isFinite(s) ? s : 1;
  const ox = box.left + (box.width - w * scale) / 2;
  const oy = box.top + (box.height - h * scale) / 2;
  return transformSubpaths(subpaths, (v) => ({
    x: ox + (v.x - b.left) * scale,
    y: oy + (v.y - b.top) * scale,
  }));
}

// ---------------------------------------------------------------------------
// SVG path data (the `d` attribute)
// ---------------------------------------------------------------------------

export class SvgPathError extends Error {}

type Token = { type: 'cmd'; value: string } | { type: 'num'; value: number };

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;

function tokenize(d: string): { tokens: Token[]; text: string } {
  const tokens: Token[] = [];
  let i = 0;
  while (i < d.length) {
    const ch = d[i];
    if (/[\s,]/.test(ch)) {
      i++;
      continue;
    }
    if (/[MmLlHhVvCcSsQqTtAaZz]/.test(ch)) {
      tokens.push({ type: 'cmd', value: ch });
      i++;
      continue;
    }
    const m = NUMBER_RE.exec(d.slice(i, i + 64));
    if (!m) throw new SvgPathError(`unexpected character "${ch}" at position ${i}`);
    tokens.push({ type: 'num', value: Number(m[0]) });
    i += m[0].length;
  }
  return { tokens, text: d };
}

/**
 * Arc flags may be written without separators ("a5 5 0 016 6"). The tokenizer
 * reads "016" as one number, so arcs re-split flag digits from the raw text.
 * To keep that simple we tokenize arcs separately in parseSvgPath.
 */
function readArcArgs(d: string, start: number): { values: number[]; end: number } | null {
  const values: number[] = [];
  let i = start;
  const skip = () => {
    while (i < d.length && /[\s,]/.test(d[i])) i++;
  };
  for (let k = 0; k < 7; k++) {
    skip();
    if (i >= d.length) return null;
    if (k === 3 || k === 4) {
      const ch = d[i];
      if (ch !== '0' && ch !== '1') return null;
      values.push(ch === '1' ? 1 : 0);
      i++;
      continue;
    }
    const m = NUMBER_RE.exec(d.slice(i, i + 64));
    if (!m) return null;
    values.push(Number(m[0]));
    i += m[0].length;
  }
  return { values, end: i };
}

/** Convert an SVG elliptical arc to cubic segments ([c1, c2, end] per segment). */
function arcToCubics(
  x1: number,
  y1: number,
  rxIn: number,
  ryIn: number,
  angleDeg: number,
  largeArc: number,
  sweep: number,
  x2: number,
  y2: number
): [Vec, Vec, Vec][] {
  if (samePoint({ x: x1, y: y1 }, { x: x2, y: y2 })) return [];
  let rx = Math.abs(rxIn);
  let ry = Math.abs(ryIn);
  if (rx < EPS || ry < EPS) {
    return [
      [
        { x: x1, y: y1 },
        { x: x2, y: y2 },
        { x: x2, y: y2 },
      ],
    ];
  }
  const phi = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const dx = (x1 - x2) / 2;
  const dy = (y1 - y2) / 2;
  const x1p = cos * dx + sin * dy;
  const y1p = -sin * dx + cos * dy;
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const s = Math.sqrt(lambda);
    rx *= s;
    ry *= s;
  }
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  let coef = den === 0 ? 0 : Math.sqrt(Math.max(0, num / den));
  if (largeArc === sweep) coef = -coef;
  const cxp = (coef * (rx * y1p)) / ry;
  const cyp = (coef * -(ry * x1p)) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2;
  const cy = sin * cxp + cos * cyp + (y1 + y2) / 2;

  const angle = (ux: number, uy: number, vx: number, vy: number) => {
    const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    return a;
  };
  const theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dtheta = angle((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && dtheta > 0) dtheta -= 2 * Math.PI;
  else if (sweep && dtheta < 0) dtheta += 2 * Math.PI;

  const segments = Math.max(1, Math.ceil(Math.abs(dtheta) / (Math.PI / 2) - 1e-9));
  const delta = dtheta / segments;
  const t = (4 / 3) * Math.tan(delta / 4);
  const point = (theta: number): Vec => ({
    x: cx + rx * Math.cos(theta) * cos - ry * Math.sin(theta) * sin,
    y: cy + rx * Math.cos(theta) * sin + ry * Math.sin(theta) * cos,
  });
  const deriv = (theta: number): Vec => ({
    x: -rx * Math.sin(theta) * cos - ry * Math.cos(theta) * sin,
    y: -rx * Math.sin(theta) * sin + ry * Math.cos(theta) * cos,
  });
  const out: [Vec, Vec, Vec][] = [];
  let th = theta1;
  for (let i = 0; i < segments; i++) {
    const p0 = point(th);
    const p1 = point(th + delta);
    const d0 = deriv(th);
    const d1 = deriv(th + delta);
    const end = i === segments - 1 ? { x: x2, y: y2 } : p1;
    out.push([
      { x: p0.x + t * d0.x, y: p0.y + t * d0.y },
      { x: p1.x - t * d1.x, y: p1.y - t * d1.y },
      end,
    ]);
    th += delta;
  }
  return out;
}

const ARG_COUNT: Record<string, number> = {
  M: 2,
  L: 2,
  H: 1,
  V: 1,
  C: 6,
  S: 4,
  Q: 4,
  T: 2,
  A: 7,
  Z: 0,
};

/**
 * Parse SVG path data into subpaths. Supports M L H V C S Q T A Z in absolute
 * and relative forms, implicit repeated commands and compact arc flags.
 * Quadratic curves and arcs are converted to cubic beziers.
 */
export function parseSvgPath(d: string): PathSubpath[] {
  // Split into command groups first, so arcs can be re-read from raw text.
  const groups: { cmd: string; args: number[] }[] = [];
  const cmdRe = /[MmLlHhVvCcSsQqTtAaZz]/g;
  const positions: { cmd: string; index: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = cmdRe.exec(d)) !== null) {
    // 'e'/'E' are exponents, never commands, so the regex cannot misfire on them.
    positions.push({ cmd: m[0], index: m.index });
  }
  if (positions.length === 0) throw new SvgPathError('no path commands found');
  const leading = d.slice(0, positions[0].index).trim();
  if (leading.length > 0) throw new SvgPathError('path data must start with a command');

  for (let p = 0; p < positions.length; p++) {
    const { cmd, index } = positions[p];
    const end = p + 1 < positions.length ? positions[p + 1].index : d.length;
    const body = d.slice(index + 1, end);
    const upper = cmd.toUpperCase();
    if (upper === 'A') {
      const args: number[] = [];
      let i = 0;
      for (;;) {
        while (i < body.length && /[\s,]/.test(body[i])) i++;
        if (i >= body.length) break;
        const read = readArcArgs(body, i);
        if (!read) throw new SvgPathError(`bad arc arguments near "${body.slice(i, i + 20)}"`);
        args.push(...read.values);
        i = read.end;
      }
      groups.push({ cmd, args });
    } else {
      const { tokens } = tokenize(body);
      const args = tokens.map((t) => {
        if (t.type !== 'num') throw new SvgPathError('unexpected command');
        return t.value;
      });
      groups.push({ cmd, args });
    }
  }

  const subpaths: PathSubpath[] = [];
  let current: PathSubpath | null = null;
  let cx = 0;
  let cy = 0;
  let startX = 0;
  let startY = 0;
  let lastCubicCtrl: Vec | null = null;
  let lastQuadCtrl: Vec | null = null;

  const begin = (x: number, y: number) => {
    current = { closed: false, operation: 'add', points: [] };
    subpaths.push(current);
    current.points.push({ x, y, in: { x, y }, out: { x, y }, smooth: false });
    startX = x;
    startY = y;
  };
  const ensureStarted = () => {
    if (!current || current.closed) begin(cx, cy);
  };
  const lastPoint = (): PathAnchor => {
    const sp = current as PathSubpath | null;
    if (!sp) throw new SvgPathError('no current point');
    return sp.points[sp.points.length - 1];
  };
  const cubicTo = (c1: Vec, c2: Vec, x: number, y: number) => {
    ensureStarted();
    const prev = lastPoint();
    prev.out = { x: c1.x, y: c1.y };
    (current as PathSubpath | null)!.points.push({
      x,
      y,
      in: { x: c2.x, y: c2.y },
      out: { x, y },
      smooth: false,
    });
    cx = x;
    cy = y;
  };
  const lineTo = (x: number, y: number) => {
    ensureStarted();
    const prev = lastPoint();
    cubicTo({ x: prev.x, y: prev.y }, { x, y }, x, y);
  };

  for (const { cmd, args } of groups) {
    const upper = cmd.toUpperCase();
    const rel = cmd !== upper;
    const n = ARG_COUNT[upper];
    if (upper === 'Z') {
      if (args.length > 0) throw new SvgPathError('Z takes no arguments');
      const sp = current as PathSubpath | null;
      if (sp && !sp.closed) {
        const first = sp.points[0];
        const last = sp.points[sp.points.length - 1];
        if (sp.points.length > 1 && samePoint(first, last, 1e-4)) {
          first.in = last.in;
          sp.points.pop();
        }
        sp.closed = true;
      }
      cx = startX;
      cy = startY;
      lastCubicCtrl = null;
      lastQuadCtrl = null;
      continue;
    }
    if (args.length === 0 || args.length % n !== 0) {
      throw new SvgPathError(`${cmd} expects arguments in groups of ${n}, got ${args.length}`);
    }
    for (let k = 0; k < args.length; k += n) {
      const a = args.slice(k, k + n);
      const ox = rel ? cx : 0;
      const oy = rel ? cy : 0;
      let isCubic = false;
      let isQuad = false;
      switch (upper) {
        case 'M': {
          const x = a[0] + ox;
          const y = a[1] + oy;
          if (k === 0) {
            begin(x, y);
            cx = x;
            cy = y;
          } else {
            lineTo(x, y);
          }
          break;
        }
        case 'L':
          lineTo(a[0] + ox, a[1] + oy);
          break;
        case 'H':
          lineTo(a[0] + ox, cy);
          break;
        case 'V':
          lineTo(cx, a[0] + oy);
          break;
        case 'C': {
          const c1 = { x: a[0] + ox, y: a[1] + oy };
          const c2 = { x: a[2] + ox, y: a[3] + oy };
          cubicTo(c1, c2, a[4] + ox, a[5] + oy);
          lastCubicCtrl = c2;
          isCubic = true;
          break;
        }
        case 'S': {
          const c1: Vec = lastCubicCtrl
            ? { x: 2 * cx - lastCubicCtrl.x, y: 2 * cy - lastCubicCtrl.y }
            : { x: cx, y: cy };
          const c2 = { x: a[0] + ox, y: a[1] + oy };
          cubicTo(c1, c2, a[2] + ox, a[3] + oy);
          lastCubicCtrl = c2;
          isCubic = true;
          break;
        }
        case 'Q': {
          const q = { x: a[0] + ox, y: a[1] + oy };
          const x = a[2] + ox;
          const y = a[3] + oy;
          const c1 = { x: cx + (2 / 3) * (q.x - cx), y: cy + (2 / 3) * (q.y - cy) };
          const c2 = { x: x + (2 / 3) * (q.x - x), y: y + (2 / 3) * (q.y - y) };
          cubicTo(c1, c2, x, y);
          lastQuadCtrl = q;
          isQuad = true;
          break;
        }
        case 'T': {
          const q: Vec = lastQuadCtrl
            ? { x: 2 * cx - lastQuadCtrl.x, y: 2 * cy - lastQuadCtrl.y }
            : { x: cx, y: cy };
          const x = a[0] + ox;
          const y = a[1] + oy;
          const c1 = { x: cx + (2 / 3) * (q.x - cx), y: cy + (2 / 3) * (q.y - cy) };
          const c2 = { x: x + (2 / 3) * (q.x - x), y: y + (2 / 3) * (q.y - y) };
          cubicTo(c1, c2, x, y);
          lastQuadCtrl = q;
          isQuad = true;
          break;
        }
        case 'A': {
          const x = a[5] + ox;
          const y = a[6] + oy;
          const segs = arcToCubics(cx, cy, a[0], a[1], a[2], a[3], a[4], x, y);
          for (const [c1, c2, e] of segs) cubicTo(c1, c2, e.x, e.y);
          cx = x;
          cy = y;
          break;
        }
        default:
          throw new SvgPathError(`unsupported command ${cmd}`);
      }
      if (!isCubic) lastCubicCtrl = null;
      if (!isQuad) lastQuadCtrl = null;
    }
  }

  const result = subpaths.filter((sp) => sp.points.length >= 2);
  for (const sp of result) {
    for (const p of sp.points) p.smooth = isSmooth(p);
  }
  if (result.length === 0) throw new SvgPathError('path data draws nothing (no segments)');
  return result;
}
