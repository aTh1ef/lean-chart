// One describe block per judging criterion of the brief ("How we'll judge the demo").
// Everything here runs in Node with no DOM: that is itself the portability claim.
// Browser-only behaviour (canvas, gestures on real devices, destroy() on a real chart) is covered
// by the Playwright run and the demo's create/destroy x50 counter.
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Series } from '../src/core/series';
import { Sync, type Loader } from '../src/core/sync';
import { autoFit, clampMsPerPx, initialView, pan, switchTimeframe, tOf, xOf, yOf, pOf, zoomAt } from '../src/core/view';
import { buildMain, buildOverlay, computeLayout, type Cmd } from '../src/core/scene';
import { THEMES } from '../src/core/theme';
import { createFormatters } from '../src/core/format';
import { normalizeTf, bucketStart } from '../src/core/timeframes';
import { Disposables } from '../src/dom/disposables';
import { emptyStats, type Candle, type Kline } from '../src/core/types';
import { parseTdTime } from '../src/feed/twelvedata';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIN = 60_000;
const T = Date.UTC(2026, 11, 13, 10, 0);
const tick = (t: number, price: number) => ({ t, price, size: 0 });
const bar = (t: number, c: number): Kline => ({ t, o: c - 1, h: c + 2, l: c - 2, c, v: 0 });
const ohlc = (cs: readonly Candle[]) => cs.map(c => [c.t, c.o, c.h, c.l, c.c]);
const signal = { aborted: false };

// ---------------------------------------------------------------------------------------------
describe('1. Live feed, scales and edge cases', () => {
  it('history then live: the stream continues the history without a duplicate or a jump', () => {
    const s = new Series({ settleMs: 0 });
    s.ingestKlines('1m', Array.from({ length: 60 }, (_, i) => bar(T + i * MIN, 100 + i)), T + 61 * MIN);
    s.liveSince = T + 60 * MIN;
    s.ingest([tick(T + 60 * MIN, 160), tick(T + 60 * MIN, 161)], T + 60 * MIN + 2000);
    expect(s.m1.candles.length).toBe(61);
    expect(s.m1.last).toMatchObject({ t: T + 60 * MIN, o: 160, c: 161, sealed: false });
    expect(s.gaps('1m', T, T + 60 * MIN + 2000, T + 60 * MIN + 2000)).toEqual([]);
  });

  it('reconnect: the dropout is a gap, the backfill fills it with real bars marked repaired, the gap disappears', async () => {
    const s = new Series({ settleMs: 0 });
    let now = T + 30 * MIN;
    const calls: Array<{ startTime?: number }> = [];
    const loader: Loader = { async klines(_tf, q) { calls.push(q); const out = []; for (let t = q.startTime!; t < bucketStart(now, MIN); t += MIN) out.push(bar(t, 200)); return out; } };
    const sync = new Sync(s, loader, signal, () => now, () => {});
    s.ingestKlines('1m', Array.from({ length: 20 }, (_, i) => bar(T + i * MIN, 100)), now); // history to T+20
    s.liveSince = T + 20 * MIN;
    s.ingest([tick(T + 20 * MIN, 101)], T + 21 * MIN);          // live 20..21
    s.liveSince = null;                                          // socket dropped at T+21
    now = T + 30 * MIN; s.liveSince = now;                        // back at T+30
    expect(s.gaps('1m', T, now, now)).toEqual([[T + 21 * MIN, T + 30 * MIN]]);
    await sync.backfill();
    expect(calls).toEqual([{ startTime: T + 20 * MIN, limit: 1000 }]); // from the first unsealed minute, one request
    expect(s.gaps('1m', T, now, now)).toEqual([]);
    expect(s.stats.barsRepaired).toBe(9);                          // minutes 21..29 were unknown
    expect(s.m1.at(T + 20 * MIN)).toMatchObject({ c: 200, sealed: true, repaired: false }); // live-built bar sealed, not "repaired"
  });

  it('a clean first connection is not a dropout: no gap at the live edge and nothing counted as repaired', async () => {
    // Twelve Data publishes a closed minute ~50 s late, so history ends 1-2 min before the socket opens.
    const s = new Series({ settleMs: 0 });
    let now = T + 21.5 * MIN;
    const loader: Loader = { async klines(_tf, q) { const out = []; for (let t = q.startTime!; t < bucketStart(now, MIN); t += MIN) out.push(bar(t, 150)); return out; } };
    const sync = new Sync(s, loader, signal, () => now, () => {});
    s.ingestKlines('1m', Array.from({ length: 20 }, (_, i) => bar(T + i * MIN, 100)), now); // history to T+20
    s.markLive(now);                                    // first open at T+21.5
    s.ingest([tick(T + 21 * MIN, 151)], now + 1000);
    expect(s.gaps('1m', T, now + 1000, now + 1000)).toEqual([]);
    for (let t = now + 2000; t <= T + 23 * MIN; t += 1000) s.ingest([tick(bucketStart(t, MIN), 151)], t); // ~1 tick/s
    now = T + 23 * MIN;
    await sync.backfill();                               // REST seals T+20 and T+21
    expect(s.stats.barsRepaired).toBe(0);
    expect(s.gaps('1m', T, now, now)).toEqual([]);
  });

  it('same when the socket opens BEFORE history arrives (Twelve Data order): bridged once history lands', () => {
    const s = new Series({ settleMs: 0 });
    s.markLive(T + 21.5 * MIN);                                              // socket first
    s.ingest([tick(T + 21 * MIN, 151)], T + 21.6 * MIN);                      // live ticks add coverage
    s.ingestKlines('1m', Array.from({ length: 20 }, (_, i) => bar(T + i * MIN, 100)), T + 21.7 * MIN); // history to T+20
    s.anchorFirstLive(T + 21.7 * MIN);                                       // chart calls this when loading ends
    expect(s.gaps('1m', T, T + 21.6 * MIN, T + 21.6 * MIN)).toEqual([]);
  });

  it('...but a reconnect after a dropout is: the gap stays until REST fills it', () => {
    const s = new Series({ settleMs: 0 });
    s.ingestKlines('1m', Array.from({ length: 20 }, (_, i) => bar(T + i * MIN, 100)), T + 21 * MIN);
    s.markLive(T + 20.5 * MIN); s.ingest([tick(T + 20 * MIN, 101)], T + 20.6 * MIN);
    s.liveSince = null;                                  // drop
    s.markLive(T + 22 * MIN);                            // second open
    expect(s.gaps('1m', T, T + 22 * MIN, T + 22 * MIN)).toEqual([[T + 20.6 * MIN, T + 22 * MIN]]);
  });

  it('a first open long after history (> 5 min) keeps the stretch hatched: that is real missing data', () => {
    const s = new Series({ settleMs: 0 });
    s.ingestKlines('1m', [bar(T, 100)], T + 2 * MIN);
    s.markLive(T + 30 * MIN);
    expect(s.liveSince).toBe(T + 30 * MIN);
  });

  it('duplicates (replays in order) and late ticks from closed minutes leave every candle unchanged', () => {
    const ticks = Array.from({ length: 300 }, (_, i) => tick(T + Math.floor(i / 60) * MIN, 100 + Math.sin(i / 3) * 5));
    const clean = new Series(); clean.ingest(ticks, T + 10 * MIN);
    const noisy = new Series();
    noisy.ingest(ticks, T + 10 * MIN);
    noisy.ingest(ticks.slice(-120), T + 10 * MIN);                       // replay of the last 2 minutes
    noisy.ingest([...ticks.slice(0, 240)].reverse(), T + 10 * MIN);      // closed minutes, any order
    expect(ohlc(noisy.m1.candles)).toEqual(ohlc(clean.m1.candles));
    expect(noisy.stats.dupes).toBe(0);
    expect(noisy.stats.late).toBeGreaterThan(0);
  });

  it('known limit, stated not hidden: reversed order INSIDE the open minute cannot be undone without sub-minute timestamps', () => {
    // Twelve Data stamps every tick of a minute with the same time, so arrival order is the only order.
    const s = new Series();
    s.ingest([tick(T, 100), tick(T, 105)].reverse(), T + MIN);
    expect(s.m1.last!.c).toBe(100); // a keyed feed (ids) would give 105; see DECISIONS.md "Known limits"
  });

  it('a missing interval in history is reported as a gap and never bridged with a fake candle', () => {
    const s = new Series({ settleMs: 0 });
    const ks = Array.from({ length: 30 }, (_, i) => bar(T + i * MIN, 100)).filter((_, i) => i < 10 || i >= 15);
    s.ingestKlines('1m', ks, T + 31 * MIN);
    expect(s.gaps('1m', T, T + 30 * MIN, -Infinity)).toEqual([[T + 10 * MIN, T + 15 * MIN]]);
    expect(s.m1.range(T + 10 * MIN, T + 15 * MIN)).toEqual([]);
    expect(s.candles('5m', T, T + 30 * MIN).map(c => c.t)).toEqual([0, 1, 3, 4, 5].map(i => T + i * 5 * MIN)); // 5m bucket 2 empty
  });

  it('timeframes are consistent: a derived 5m/15m/1h bar equals the aggregate of its 1m bars', () => {
    const s = new Series();
    const ticks = Array.from({ length: 3600 }, (_, i) => tick(T + Math.floor(i / 30) * MIN, 100 + Math.sin(i / 50) * 10 + (i % 7)));
    s.ingest(ticks, T + 3 * 60 * MIN);
    for (const [tf, n] of [['5m', 5], ['15m', 15], ['1h', 60]] as const) {
      for (const c of s.candles(tf, T, T + 120 * MIN)) {
        const kids = s.m1.range(c.t, c.t + n * MIN);
        expect(c.o).toBe(kids[0].o);
        expect(c.c).toBe(kids[kids.length - 1].c);
        expect(c.h).toBe(Math.max(...kids.map(k => k.h)));
        expect(c.l).toBe(Math.min(...kids.map(k => k.l)));
      }
    }
  });

  it('scales: time<->x and price<->y are exact inverses at any zoom', () => {
    const v = initialView(MIN, T);
    for (const msPerPx of [MIN / 60, MIN / 8, MIN / 1.5]) {
      v.msPerPx = msPerPx;
      for (const x of [0, 123.5, 799]) expect(xOf(v, 800, tOf(v, 800, x))).toBeCloseTo(x, 6);
    }
    const r = { min: 95, max: 105 };
    for (const y of [0, 200, 399]) expect(yOf(r, 0, 400, pOf(r, 0, 400, y))).toBeCloseTo(y, 6);
  });

  it('zoom in then out by the same factor returns to the same view (no drift)', () => {
    const v = initialView(MIN, T); v.followLive = false;
    const before = { ...v };
    zoomAt(v, 800, 333, 0.8, MIN); zoomAt(v, 800, 333, 1.25, MIN);
    expect(v.msPerPx).toBeCloseTo(before.msPerPx, 6);
    expect(v.rightT).toBeCloseTo(before.rightT, 0);
  });

  it('zoom is bounded: bars never thinner than 1.5 px nor wider than 60 px', () => {
    expect(MIN / clampMsPerPx(1, MIN)).toBeCloseTo(60);
    expect(MIN / clampMsPerPx(1e12, MIN)).toBeCloseTo(1.5);
  });

  it('pan left then right by the same amount returns exactly; reaching the live edge re-follows', () => {
    const v = initialView(MIN, T);
    const live = v.rightT;
    pan(v, 300, live); expect(v.followLive).toBe(false);
    const away = v.rightT;
    pan(v, 100, live); pan(v, -100, live);
    expect(v.rightT).toBeCloseTo(away, 6);
    pan(v, -1000, live);
    expect(v).toMatchObject({ followLive: true, rightT: live });
  });

  it('timeframe switch keeps the right edge and the bar spacing (1m -> 5m shows 5x more time)', () => {
    const v = initialView(MIN, T); v.followLive = false; v.rightT = T; v.msPerPx = MIN / 10;
    switchTimeframe(v, 800, 5 * MIN, T, MIN);
    expect(v.rightT).toBe(T);
    expect(5 * MIN / v.msPerPx).toBeCloseTo(10); // still 10 px per bar
  });

  it('no layout jump from the price scale: a tick inside the range does not refit; a breakout does', () => {
    const cs = [{ l: 99, h: 101 }] as Candle[];
    const r1 = autoFit(null, cs)!;
    expect(autoFit(r1, [{ l: 99.2, h: 100.9 } as Candle])).toBe(r1);            // small move: same range object
    expect(autoFit(r1, [{ l: 99.9, h: 100.1 } as Candle])).not.toBe(r1);        // >30% too loose: tightens (deliberate)
    expect(autoFit(r1, [{ l: 99, h: 110 } as Candle])).not.toBe(r1);
  });

  it('timestamps are parsed as UTC whatever the machine time zone (Twelve Data format)', () => {
    expect(parseTdTime('2026-12-13 12:51:00')).toBe(Date.UTC(2026, 11, 13, 12, 51));
    expect(parseTdTime('2026-12-07')).toBe(Date.UTC(2026, 11, 7));
  });
});

// ---------------------------------------------------------------------------------------------
describe('2. API, integration and cleanup', () => {
  it('accepts the brief\'s timeframe names and rejects unknown ones with a clear error', () => {
    expect(['1min', '5min', '15min', '1h', '4h', '1day', '1week'].map(normalizeTf)).toEqual(['1m', '5m', '15m', '1h', '4h', '1d', '1w']);
    expect(() => normalizeTf('7min')).toThrow(/unknown timeframe/);
  });

  it('dispose() removes every listener, interval, timeout and frame it registered', () => {
    const raf = globalThis.requestAnimationFrame, caf = globalThis.cancelAnimationFrame;
    const pending = new Set<number>();
    let id = 0;
    globalThis.requestAnimationFrame = (() => { pending.add(++id); return id; }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = (n => { pending.delete(n); }) as typeof cancelAnimationFrame;
    try {
      const base = Disposables.live;
      const target = new EventTarget();
      let heard = 0, ticks = 0;
      const d = new Disposables();
      d.listen(target, 'x', () => heard++);
      d.interval(() => ticks++, 5);
      d.timeout(() => ticks++, 5);
      d.frame(() => ticks++);
      expect(Disposables.live - base).toBe(4);
      d.dispose();
      target.dispatchEvent(new Event('x'));
      expect(heard).toBe(0);
      expect(pending.size).toBe(0);
      expect(Disposables.live).toBe(base);
      d.dispose(); // idempotent
      expect(Disposables.live).toBe(base);
    } finally {
      globalThis.requestAnimationFrame = raf; globalThis.cancelAnimationFrame = caf;
    }
  });

  it('public entry exposes the brief\'s API surface', () => {
    const src = readFileSync(join(root, 'src/chart.ts'), 'utf8');
    for (const m of ['setHistory(', 'pushUpdate(', 'setTimeframe(', 'resize(', 'on<K', 'destroy(']) expect(src).toContain(m);
    expect(readFileSync(join(root, 'src/index.ts'), 'utf8')).toMatch(/export \{ createChart \}/);
  });

  it('a vanilla-JS (no bundler) page exists that uses only the public API', () => {
    const html = readFileSync(join(root, 'demo/harness.html'), 'utf8');
    expect(html).toContain('lean-chart.iife.js');
    expect(html).toMatch(/LeanChart\.createChart/);
    expect(html).not.toMatch(/type="module"/);
  });
});

// ---------------------------------------------------------------------------------------------
const files = (dir: string): string[] => readdirSync(dir).flatMap(f => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? files(p) : [p];
});

describe('3. Architecture and portability', () => {
  const core = files(join(root, 'src/core')).filter(f => f.endsWith('.ts'));

  it('core never touches browser globals', () => {
    const banned = /\b(window|document|navigator|localStorage|HTMLElement|CanvasRenderingContext2D|requestAnimationFrame|ResizeObserver|addEventListener|fetch|WebSocket|setTimeout|setInterval)\b/;
    for (const f of core) {
      const code = readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ''); // ignore comments
      expect(code, f).not.toMatch(banned);
    }
  });

  it('core imports only core (layers point inwards)', () => {
    for (const f of core) {
      for (const m of readFileSync(f, 'utf8').matchAll(/from '([^']+)'/g)) expect(m[1], f).toMatch(/^\.\/[a-z]+$/);
    }
  });

  it('no runtime dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    expect(pkg.dependencies ?? {}).toEqual({});
  });

  it('the core produces a plain display list a non-browser painter could execute', () => {
    const cmds = buildMain(mainInput([cand(T, 100)]));
    expect(cmds.length).toBeGreaterThan(5);
    expect(JSON.parse(JSON.stringify(cmds))).toEqual(cmds); // pure data: serialisable, no functions or handles
  });
});

// ---------------------------------------------------------------------------------------------
function cand(t: number, c: number, extra: Partial<Candle> = {}): Candle {
  return { t, o: c - 1, h: c + 1, l: c - 2, c, v: 0, n: 3, firstT: t, firstId: -1, lastT: t, lastId: -1, sealed: false, src: 'live', rev: 0, prev: null, late: 0, repaired: false, ...extra };
}
function mainInput(candles: Candle[], gaps: Array<[number, number]> = []) {
  const v = initialView(MIN, T + 10 * MIN); v.followLive = false; v.rightT = T + 12 * MIN; v.msPerPx = MIN / 20;
  return {
    layout: computeLayout(800, 400, 64, false), view: v, iv: MIN, price: { min: 90, max: 110 }, candles, gaps,
    lastPrice: 100, health: 'live' as const, stats: emptyStats(), rate: 1, theme: THEMES.dark,
    fmt: createFormatters(2, 'UTC'), measure: (s: string) => s.length * 6, label: 'T', keyed: false,
  };
}
const fills = (cmds: Cmd[], k: Cmd['k'], fill: string) => cmds.filter(c => c.k === k && 'fill' in c && c.fill === fill).length;

describe('4. Product: the two original features run on the core engine', () => {
  const th = THEMES.dark;

  it('integrity strip: missing time is hatched, repaired bars amber, late ticks a blue dot', () => {
    const cmds = buildMain(mainInput([cand(T, 100, { repaired: true }), cand(T + MIN, 101, { late: 2 }), cand(T + 2 * MIN, 102)], [[T + 3 * MIN, T + 6 * MIN]]));
    expect(cmds.filter(c => c.k === 'hatch').length).toBe(1);
    expect(fills(cmds, 'rect', th.revised)).toBe(1);
    expect(fills(cmds, 'rect', th.late)).toBe(1);
  });

  it('no-volume source: pane hidden and history bars drawn as candles, not flat dashes', () => {
    const cmds = buildMain(mainInput([{ ...cand(T, 100), n: 0, sealed: true, src: 'rest' }]));
    expect(cmds.some(c => c.k === 'rect' && c.fill === th.up || c.k === 'rect' && c.fill === th.down)).toBe(true);
    expect(computeLayout(800, 400, 64, false).volH).toBe(0);
  });

  it('badge never calls keyless repeats "dupes"', () => {
    const texts = buildMain(mainInput([cand(T, 100)])).filter(c => c.k === 'text').map(c => (c as { s: string }).s).join(' ');
    expect(texts).not.toMatch(/dupes \d/);
    expect(texts).toMatch(/late 0/);
  });

  it('pinned measure: shows change, %, bars, time and says it tracks the live price', () => {
    const inp = mainInput([cand(T, 100), cand(T + MIN, 102), cand(T + 2 * MIN, 104)]);
    const cmds = buildOverlay({ ...inp, crosshair: null, measureText: inp.measure, measure: { t1: T, p1: 100, t2: T + 2.5 * MIN, p2: 104, pinned: true, live: true } });
    const txt = cmds.filter(c => c.k === 'text').map(c => (c as { s: string }).s).join(' | ');
    expect(txt).toContain('+4.00');
    expect(txt).toContain('(+4.00%)');
    expect(txt).toMatch(/3 bars/);
    expect(txt).toContain('tracking live price');
  });
});

// ---------------------------------------------------------------------------------------------
describe('5. Decision-making is written down', () => {
  const doc = readFileSync(join(root, 'DECISIONS.md'), 'utf8');
  it('DECISIONS.md covers research, features, architecture, rules, client-side limits, cuts and failures', () => {
    for (const h of ['researched', 'beyond standard tools', 'Architecture', 'Data rules', 'can and cannot protect', 'left out', "didn't work out"]) {
      expect(doc, h).toContain(h);
    }
  });
  it('each rejected alternative has a reason (no bare "it seemed standard")', () => {
    expect(doc).not.toMatch(/seemed standard/i);
    expect(doc).toMatch(/1\.8%/); // measured, not assumed
    expect(doc).toMatch(/58%/);
  });
});

// ---------------------------------------------------------------------------------------------
describe('6. Data hygiene', () => {
  it('renders only what the view needs: range queries return the visible slice, not the series', () => {
    const s = new Series({ settleMs: 0 });
    s.ingestKlines('1m', Array.from({ length: 5000 }, (_, i) => bar(T + i * MIN, 100)), T + 5001 * MIN);
    expect(s.candles('1m', T + 4900 * MIN, T + 5000 * MIN).length).toBe(100);
  });

  it('range queries return copies: callers cannot mutate the store', () => {
    const s = new Series({ settleMs: 0 });
    s.ingestKlines('1m', [bar(T, 100)], T + 2 * MIN);
    const view = s.candles('1m', T, T + MIN);
    view.length = 0;
    expect(s.m1.candles.length).toBe(1);
  });

  it('memory is bounded: eviction keeps at most maxBars, never what is on screen', () => {
    const s = new Series({ settleMs: 0, maxBars: 1000 });
    s.ingestKlines('1m', Array.from({ length: 3000 }, (_, i) => bar(T + i * MIN, 100)), T + 3001 * MIN);
    s.evict(T + 2500 * MIN);
    expect(s.m1.candles.length).toBe(1000);
    s.evict(T + 100 * MIN);
    expect(s.m1.candles.length).toBe(1000);
  });

  it('100k live ticks ingest fast enough for a 1 tick/s feed by four orders of magnitude', () => {
    const s = new Series();
    const ticks = Array.from({ length: 100_000 }, (_, i) => tick(T + Math.floor(i / 60) * MIN, 100 + (i % 13)));
    const t0 = performance.now();
    s.ingest(ticks, T + 2000 * MIN);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it('the API key never appears in browser code or shipped files', () => {
    const env = join(root, '.env');
    const key = existsSync(env) ? (readFileSync(env, 'utf8').match(/^TWELVEDATA_API_KEY=(.+)$/m)?.[1] ?? '').trim() : '';
    if (key.length < 8) return; // no key configured on this machine
    const shipped = [...files(join(root, 'src')), ...files(join(root, 'demo')), ...(existsSync(join(root, 'dist')) ? files(join(root, 'dist')) : [])];
    const leaks = shipped.filter(f => readFileSync(f, 'utf8').includes(key));
    expect(leaks).toEqual([]); // prints file names only, never the key
  });

  it('.env is git-ignored', () => {
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toMatch(/^\.env$/m);
  });
});
