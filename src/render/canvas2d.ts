import type { Cmd } from '../core/scene';

/**
 * The only file that knows about CanvasRenderingContext2D. It executes a display list; it makes
 * no decisions. (Flutter: the same switch inside CustomPainter.paint.)
 */
const patternCache = new WeakMap<CanvasRenderingContext2D, Map<string, CanvasPattern | null>>();

function hatchPattern(ctx: CanvasRenderingContext2D, color: string, dpr: number): CanvasPattern | null {
  let m = patternCache.get(ctx);
  if (!m) { m = new Map(); patternCache.set(ctx, m); }
  const key = color + dpr;
  if (m.has(key)) return m.get(key)!;
  const s = Math.round(8 * dpr);
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d')!;
  g.strokeStyle = color + '66';
  g.lineWidth = Math.max(1, dpr);
  g.beginPath();
  g.moveTo(0, s); g.lineTo(s, 0);
  g.moveTo(-s / 2, s / 2); g.lineTo(s / 2, -s / 2);
  g.moveTo(s / 2, s * 1.5); g.lineTo(s * 1.5, s / 2);
  g.stroke();
  const p = ctx.createPattern(c, 'repeat');
  m.set(key, p);
  return p;
}

export function paint(ctx: CanvasRenderingContext2D, cmds: readonly Cmd[], dpr: number, clear: boolean): void {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (clear) ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  let font = '';
  for (const c of cmds) {
    switch (c.k) {
      case 'rect':
        ctx.fillStyle = c.fill;
        ctx.fillRect(c.x, c.y, c.w, c.h);
        break;
      case 'strokeRect':
        ctx.strokeStyle = c.stroke;
        ctx.lineWidth = 1;
        ctx.setLineDash(c.dash ?? []);
        ctx.strokeRect(c.x, c.y, c.w, c.h);
        ctx.setLineDash([]);
        break;
      case 'line':
        ctx.strokeStyle = c.stroke;
        ctx.lineWidth = c.width ?? 1;
        ctx.setLineDash(c.dash ?? []);
        ctx.beginPath();
        ctx.moveTo(c.x1, c.y1);
        ctx.lineTo(c.x2, c.y2);
        ctx.stroke();
        if (c.dash) ctx.setLineDash([]);
        break;
      case 'hatch': {
        const p = hatchPattern(ctx, c.color, dpr);
        ctx.fillStyle = c.color + '14';
        ctx.fillRect(c.x, c.y, c.w, c.h);
        if (p) {
          ctx.save();
          ctx.setTransform(1, 0, 0, 1, 0, 0); // pattern in device pixels so it stays crisp
          ctx.fillStyle = p;
          ctx.fillRect(c.x * dpr, c.y * dpr, c.w * dpr, c.h * dpr);
          ctx.restore();
        }
        break;
      }
      case 'text':
        if (c.font !== font) { ctx.font = c.font; font = c.font; }
        ctx.fillStyle = c.fill;
        ctx.textAlign = c.align;
        ctx.textBaseline = c.baseline;
        ctx.fillText(c.s, c.x, c.y);
        break;
      case 'clip':
        ctx.save();
        ctx.beginPath();
        ctx.rect(c.x, c.y, c.w, c.h);
        ctx.clip();
        break;
      case 'unclip':
        ctx.restore();
        font = '';
        break;
    }
  }
}

/** Cached text measurement (measureText is one of the costlier canvas calls). */
export function createMeasurer(ctx: CanvasRenderingContext2D): (s: string, font: string) => number {
  const cache = new Map<string, number>();
  return (s, font) => {
    const key = font + '|' + s;
    let w = cache.get(key);
    if (w === undefined) {
      ctx.font = font;
      w = ctx.measureText(s).width;
      if (cache.size > 2000) cache.clear();
      cache.set(key, w);
    }
    return w;
  };
}
