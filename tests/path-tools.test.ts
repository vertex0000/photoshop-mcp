import { describe, expect, it } from 'vitest';
import {
  checkSubpaths,
  drawPathArgsSchema,
  fitSubpaths,
  normalizeSubpaths,
  parseSvgPath,
  pathBounds,
  SvgPathError,
} from '../src/tools/path-geometry.js';
import {
  buildDrawPathScript,
  buildDrawSpec,
  buildListPathsScript,
  buildSelectionToPathScript,
  createPathTools,
  toExtendScriptLiteral,
} from '../src/tools/path-tools.js';
import type { PhotoshopConnection } from '../src/platform/connection.js';

const close = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) <= eps;

describe('SVG path parsing', () => {
  it('parses a closed triangle with absolute lines', () => {
    const [sp] = parseSvgPath('M10 10 L 110 10 L 60 90 Z');
    expect(sp.closed).toBe(true);
    expect(sp.points.map((p) => [p.x, p.y])).toEqual([
      [10, 10],
      [110, 10],
      [60, 90],
    ]);
    // straight segments: handles sit on the anchors
    for (const p of sp.points) {
      expect(p.in).toEqual({ x: p.x, y: p.y });
      expect(p.out).toEqual({ x: p.x, y: p.y });
    }
  });

  it('handles relative commands, H/V and implicit lineto after M', () => {
    const [sp] = parseSvgPath('m 0 0 10 0 v 10 h -10 z');
    expect(sp.points.map((p) => [p.x, p.y])).toEqual([
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
    ]);
    expect(sp.closed).toBe(true);
  });

  it('stores cubic controls as out handle of the start and in handle of the end', () => {
    const [sp] = parseSvgPath('M0,0 C10,-20 30,-20 40,0');
    expect(sp.points).toHaveLength(2);
    expect(sp.points[0].out).toEqual({ x: 10, y: -20 });
    expect(sp.points[1].in).toEqual({ x: 30, y: -20 });
    expect(sp.closed).toBe(false);
  });

  it('reflects the previous control for S and marks the joint smooth', () => {
    const [sp] = parseSvgPath('M0 0 C 0 -10 10 -10 10 0 S 20 10 20 0');
    const mid = sp.points[1];
    expect(mid.out).toEqual({ x: 10, y: 10 });
    expect(mid.smooth).toBe(true);
  });

  it('converts quadratics (Q/T) to cubics', () => {
    const [sp] = parseSvgPath('M0 0 Q 30 30 60 0 T 120 0');
    expect(sp.points).toHaveLength(3);
    expect(close(sp.points[0].out.x, 20)).toBe(true);
    expect(close(sp.points[0].out.y, 20)).toBe(true);
    expect(close(sp.points[1].in.x, 40)).toBe(true);
    // T reflects (30,30) about (60,0) -> (90,-30)
    expect(close(sp.points[1].out.x, 80)).toBe(true);
    expect(close(sp.points[1].out.y, -20)).toBe(true);
  });

  it('turns a full circle of two arcs into a closed smooth path', () => {
    const [sp] = parseSvgPath('M 50 0 A 50 50 0 1 1 50 100 A 50 50 0 1 1 50 0 Z');
    expect(sp.closed).toBe(true);
    // last point coincided with the first and was merged
    expect(sp.points.length).toBe(4);
    const b = pathBounds([sp])!;
    expect(close(b.left, 0, 0.5)).toBe(true);
    expect(close(b.right, 100, 0.5)).toBe(true);
    for (const p of sp.points) expect(p.smooth).toBe(true);
  });

  it('reads compact arc flags', () => {
    const subpaths = parseSvgPath('M0 0a5 5 0 0110 0');
    expect(subpaths[0].points.at(-1)).toMatchObject({ x: 10, y: 0 });
  });

  it('splits several M commands into subpaths', () => {
    const subpaths = parseSvgPath('M0 0 L10 0 L10 10 Z M20 20 L30 20 L30 30 Z');
    expect(subpaths).toHaveLength(2);
    expect(subpaths[1].points[0]).toMatchObject({ x: 20, y: 20 });
  });

  it('starts a new subpath at the close point when drawing continues after Z', () => {
    const subpaths = parseSvgPath('M0 0 L10 0 L10 10 Z L 0 10');
    expect(subpaths).toHaveLength(2);
    expect(subpaths[1].points[0]).toMatchObject({ x: 0, y: 0 });
  });

  it('parses exponents and signs without separators', () => {
    const [sp] = parseSvgPath('M1e1-5L2.5.5');
    expect(sp.points[0]).toMatchObject({ x: 10, y: -5 });
    expect(sp.points[1]).toMatchObject({ x: 2.5, y: 0.5 });
  });

  it('rejects bad input', () => {
    expect(() => parseSvgPath('10 10 L 20 20')).toThrow(SvgPathError);
    expect(() => parseSvgPath('M 10')).toThrow(SvgPathError);
    expect(() => parseSvgPath('M 10 10')).toThrow(/draws nothing/);
    expect(() => parseSvgPath('M0 0 X 1 2')).toThrow(SvgPathError);
  });
});

describe('point input', () => {
  it('defaults missing handles to the anchor and detects smooth points', () => {
    const [sp] = normalizeSubpaths([
      {
        points: [
          { x: 0, y: 0 },
          { x: 50, y: 0, in: { x: 40, y: -10 }, out: { x: 60, y: 10 } },
          { x: 100, y: 0 },
        ],
      },
    ]);
    expect(sp.closed).toBe(false);
    expect(sp.operation).toBe('add');
    expect(sp.points[0].in).toEqual({ x: 0, y: 0 });
    expect(sp.points[1].smooth).toBe(true);
    expect(sp.points[0].smooth).toBe(false);
  });

  it('needs two points per subpath', () => {
    const subpaths = normalizeSubpaths([{ points: [{ x: 1, y: 1 }] }]);
    expect(checkSubpaths(subpaths)).toMatch(/at least 2 points/);
  });

  it('rejects non-finite coordinates', () => {
    const res = drawPathArgsSchema.safeParse({ points: [{ x: Infinity, y: 0 }, { x: 1, y: 1 }] });
    expect(res.success).toBe(false);
  });

  it('fit_to scales uniformly and centers', () => {
    const fitted = fitSubpaths(parseSvgPath('M0 0 L10 0 L10 5 L0 5 Z'), {
      left: 100,
      top: 100,
      width: 200,
      height: 200,
    });
    const b = pathBounds(fitted)!;
    expect(b).toEqual({ left: 100, top: 150, right: 300, bottom: 250 });
  });
});

describe('ExtendScript for paths', () => {
  const subpaths = normalizeSubpaths([
    {
      closed: true,
      operation: 'subtract',
      points: [
        { x: 0, y: 0 },
        { x: 10, y: 0, in: { x: 5, y: -5 } },
        { x: 10, y: 10 },
      ],
    },
  ]);

  it('maps in/out handles to leftDirection/rightDirection and keeps one history step', () => {
    const jsx = buildDrawPathScript(buildDrawSpec(subpaths, {}));
    expect(jsx).toContain('info.leftDirection = [v[2], v[3]]');
    expect(jsx).toContain('info.rightDirection = [v[4], v[5]]');
    expect(jsx).toContain('doc.pathItems.add(pathName, subInfos)');
    expect(jsx).toContain('ResampleMethod.NONE');
    expect(jsx).toContain('suspendHistory');
    expect(jsx).toContain('"op":"SHAPESUBTRACT"');
    expect(jsx).toContain('[10,0,5,-5,10,0,0]');
  });

  it('defaults shape layers to black fill and keeps paths only for output path', () => {
    const shape = buildDrawSpec(subpaths, { output: 'shape_layer' });
    expect(shape.fill).toEqual({ red: 0, green: 0, blue: 0 });
    expect(shape.keep_path).toBe(false);
    expect(buildDrawSpec(subpaths, { output: 'path', keep_path: false }).keep_path).toBe(true);
    const stroked = buildDrawSpec(subpaths, { output: 'shape_layer', stroke: { red: 1, green: 2, blue: 3 } });
    expect(stroked.fill).toBeNull();
    expect(stroked.stroke?.width).toBe(2);
  });

  it('escapes names into ASCII-only literals', () => {
    const lit = toExtendScriptLiteral({ name: 'पेन "path"\u2028' });
    expect(lit).toMatch(/^[\x20-\x7e]+$/);
    expect(JSON.parse(lit)).toEqual({ name: 'पेन "path"\u2028' });
  });

  it('builds list and selection-to-path scripts', () => {
    expect(buildListPathsScript()).toContain('doc.pathItems.length');
    const jsx = buildSelectionToPathScript(1.5, 'Cutout');
    expect(jsx).toContain('makeWorkPath(1.5)');
    expect(jsx).toContain('"Cutout"');
  });
});

describe('path tool handlers', () => {
  const tools = createPathTools(undefined as unknown as PhotoshopConnection);
  const byName = new Map(tools.map((t) => [t.tool.name, t]));

  it('registers four tools', () => {
    expect([...byName.keys()].sort()).toEqual([
      'photoshop_draw_path',
      'photoshop_draw_svg_path',
      'photoshop_list_paths',
      'photoshop_selection_to_path',
    ]);
  });

  it('rejects bad arguments before reaching Photoshop', async () => {
    const draw = byName.get('photoshop_draw_path')!;
    const empty = await draw.handler({});
    expect(empty.isError).toBe(true);
    const single = await draw.handler({ points: [{ x: 1, y: 1 }] });
    expect(single.isError).toBe(true);
    const noPaint = await draw.handler({
      points: [
        { x: 1, y: 1 },
        { x: 5, y: 5 },
      ],
      output: 'pixels',
    });
    expect(String((noPaint.content[0] as { text: string }).text)).toContain('fill and/or stroke');

    const svg = byName.get('photoshop_draw_svg_path')!;
    const bad = await svg.handler({ svg_path: 'hello' });
    expect(bad.isError).toBe(true);
    expect(String((bad.content[0] as { text: string }).text)).toContain('svg_path');
  });
});

describe('generative fill and object removal scripts', () => {
  it('tries the recorded syntheticFill descriptor first and stops on account errors', async () => {
    const { ExtendScriptSnippets } = await import('../src/api/extendscript.js');
    const jsx = ExtendScriptSnippets.generativeFill('light blue studio backdrop');
    expect(jsx).toContain("var variants = ['recorded', 'minimal', 'options']");
    expect(jsx).toContain("sTID('gi_GUIDANCE'), 6");
    expect(jsx).toContain("sTID(variant === 'recorded' ? 'target' : 'null')");
    expect(jsx).toMatch(/credit\|quota\|sign in/);
    // generative remove uses a blank prompt (Adobe's remove behaviour)
    expect(ExtendScriptSnippets.generativeRemove(0, false)).toContain("__mcp_syntheticFill(doc, '')");
  });

  it('remove_object selects the box, pads it and falls back to content-aware fill', async () => {
    const { buildRemoveObjectScript } = await import('../src/tools/generative-tools.js');
    const jsx = buildRemoveObjectScript({
      target: 'box',
      box: { left: 10, top: 20, right: 110, bottom: 60 },
      shape: 'rectangle',
      padding: 8,
      feather: 2,
      method: 'auto',
    });
    expect(jsx).toContain('"box":{"left":10,"top":20,"right":110,"bottom":60}');
    expect(jsx).toContain('doc.selection.expand');
    expect(jsx).toContain("sTID('contentAware')");
    expect(jsx).toContain("__mcp_syntheticFill(doc, '')");
  });

  it('remove_object asks for a box when none is given', async () => {
    const { createGenerativeTools } = await import('../src/tools/generative-tools.js');
    const tool = createGenerativeTools(undefined as unknown as PhotoshopConnection).find(
      (t) => t.tool.name === 'photoshop_remove_object',
    )!;
    const res = await tool.handler({});
    expect(res.isError).toBe(true);
    expect(String((res.content[0] as { text: string }).text)).toContain('photoshop_get_preview');
  });
});
