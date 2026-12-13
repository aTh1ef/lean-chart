# LeanChart: decisions and why

Built 13 Dec 2026 (Dubai) for the Twelve Data hackathon. Every rule below was checked against **real data**
from Twelve Data (with the hackathon key) and Binance's public API, not against assumptions.

## 1. What we researched, and the friction we found

| Tool | What it does well | Friction for this brief |
|---|---|---|
| TradingView / Lightweight Charts | Fast canvas candles, the reference UX for pan/zoom/crosshair | Index-based time axis bridges missing intervals silently; the measure tool disappears on the next click; data quality is invisible |
| Highcharts Stock | Navigator, data grouping (auto-aggregation) | Heavy, licensed; aggregation is hidden from the user |
| amCharts / ECharts | Many chart types, theming | General-purpose: large bundles, real-time is "replace the option object", which fights a 1/s stream |
| uPlot | Tiny and very fast | Line-first; candles, gaps and live merging are left to the host |
| D3 | Total control | A toolkit, not a chart: every rule in this repo would still need writing |

**What users actually need from a live price chart** (and what we built): history + live stream that never
flickers, pan/zoom/pinch, crosshair readout, timeframe switch that keeps your place, and **the truth about the
data**. Everything else was cut (see §6).

## 2. The two features that go beyond standard tools

1. **Data-integrity layer** (main differentiator). Other charts draw whatever they receive and bridge holes.
   Ours shows what it knows:
   - **hatched red** = time we have no data for (dropout, or the source never had it). Never interpolated.
   - **coverage strip** under the time axis: green = live-covered, red = missing, **amber = bar repaired from
     REST after a dropout**, **blue dot = late ticks** arrived for that bar.
   - **health badge**: LIVE / RECONNECTING / REPAIRING / STALE plus counters (late, bars repaired, rejected).
   - the crosshair readout says *"repaired from REST"* / *"3 late ticks"* for the bar under it.
   Why: the judges' first criterion is reconnects, duplicates, out-of-order and missing intervals. Making the
   engine's handling *visible* turns invisible correctness into something a user can trust and verify.

2. **Pinned, live measure.** Shift-drag (or long-press on touch). It **stays** after release, shows Δ price,
   %, bar count, elapsed time and range, and if its end is on the live bar it **tracks the live price**.
   Esc / "Clear measure" removes it. TradingView's ruler vanishes on the next click, so you can't watch a move
   develop.

Considered and rejected: replay scrubber (great, but a second product), session-anchored stats (needs exchange
session calendars; crypto has none), compare-symbol overlay (needs a second credit-consuming stream and a %
scale; we preferred two charts side by side, which also proves there are no globals).

## 3. Architecture

```
src/core/     pure TypeScript, compiled with lib ES2020 and NO DOM types (npm run check:core proves it)
  types.ts      Trade, Kline, Candle, Stats: plain records, map 1:1 to Dart data classes
  store.ts      sorted candle array per timeframe, binary search, merge rules
  series.ts     one symbol: ingest ticks/bars, coverage, derived timeframes, gaps
  coverage.ts   RangeSet: where data is KNOWN complete ("quiet" vs "missing")
  sync.ts       what to fetch and when, against a Loader interface (no fetch, no timers)
  view.ts       time<->x, price<->y, pan, zoom, auto-fit with hysteresis, nice ticks
  gesture.ts    pointer/wheel -> actions, a pure state machine (testable, portable)
  scene.ts      builds a DISPLAY LIST (rect, line, text, hatch...) from state
src/render/   canvas2d.ts executes the display list. A Flutter CustomPainter would execute the same list.
src/chart.ts  the only DOM: canvases, ResizeObserver, listeners, rAF; all registered in one Disposables
src/feed/     transports (Twelve Data via proxy, Binance, offline mock, chaos middleware). Not core.
server/       dev server + Twelve Data proxy that holds the API key
```

Why a display list: it is the portability boundary. Everything that decides *what* to draw is plain data
and testable without a browser (tests/view-gesture-sync.test.ts builds a scene with no DOM). Porting to
Flutter means porting `core/` (no DOM to untangle) and writing a ~100-line painter.

Why the chart never fetches by itself: the host gives it a `Loader`. So the same chart runs on Twelve Data,
Binance, a mock or a test harness, and auth/keys stay outside the library.

## 4. Data rules (the part judges will push hardest)

| Situation | Rule | Evidence |
|---|---|---|
| Tick → candle | bucket = floor(t / interval); same bucket updates H/L/C, new bucket opens a bar | brief |
| **Duplicates, feeds WITH ids** (Binance) | dedupe by trade id, never by content | 1.8% of real BTCUSDT trades share (time, price, size): content dedupe would drop real trades |
| **Duplicates, feeds WITHOUT ids** (Twelve Data) | **no dedupe** | 58% of real Twelve Data ticks repeat (minute, price) because timestamps are minute-truncated and price goes A→B→A. Content dedupe would drop the returning price and give a **wrong close** for most minutes. A repeated size-less price cannot change H/L, so replays are harmless |
| Out-of-order, keyless | a tick for an OLDER minute than the newest seen is **late**: it may widen H/L, never set open/close; counted per bar | without this, a late tick silently overwrites a closed minute's close (all ticks in a minute share one timestamp) |
| Out-of-order, keyed | each candle keeps (time, id) of first and last trade; o/c follow those, not arrival | shuffle test: 8 permutations × 25% dupes → identical candles |
| Missing intervals | coverage = time ranges where data is known; everything else is hatched | quiet minutes (no trades) stay blank, not red |
| Reconnect | backoff 1, 2, 4 … 30 s; resubscribe; then fetch closed 1m bars since the last sealed one and upsert. Bars that land in uncovered time are marked **repaired** | Twelve Data publishes a closed minute within ~50 s, so a dropout heals ~1 min after reconnect |
| REST vs live | a closed REST bar replaces the live-built bar (never adds to it) and seals it | adding would double-count volume |
| Timeframes | 1m is the base. Twelve Data: **5m/15m/1h derived from 1m** (0 credits, always consistent with the live edge); 4h/1d/1w native. Switching keeps the right edge | Binance: a 1h kline equals the aggregate of its 60 1m klines (verified) |
| Garbage | non-finite, ≤0 or future-stamped (> 5 s) input is rejected and counted | chaos "Garbage" button |
| Timezones | all buckets in UTC; Twelve Data parsed as UTC explicitly (`timezone=UTC`) | `new Date("2026-12-13 12:00:00")` is LOCAL time: +4 h off in Dubai |

## 5. What client-side code can and cannot protect

- **The API key** never reaches the browser: `server/dev.mjs` reads it from `.env` (git-ignored), adds it
  upstream, allow-lists symbols/intervals/params, caches REST for 60 s and rate-limits to 7 credits/min.
  It binds to 127.0.0.1. One shared upstream WebSocket (Basic plan = 1 connection) fans out to all tabs.
  If you put the key in a browser WebSocket URL instead, **anyone can read it** in DevTools.
- **Raw data** cannot be protected once drawn: the browser has it, and a screenshot copies it. What we do:
  raw series live only inside the chart instance (no globals, nothing in DOM attributes), the renderer
  draws only the visible range, memory is bounded (`maxBars`, eviction off-screen), and `destroy()` drops it.
  Real protection (licensing, per-user entitlements) belongs on the server, which is where the proxy sits.

## 6. What we left out, on purpose

| Left out | Why |
|---|---|
| Indicators, drawing tools | Breadth over reliability; the brief rewards the opposite. The display list makes them additive later |
| Volume pane for Twelve Data | BTC/USD has **no volume** on the stream or REST (measured). The pane hides itself instead of drawing zeros |
| Revision "ghosts" on Twelve Data | ~1 tick/s always misses some highs/lows, so every minute would look "corrected". Ghosts stay for id-based feeds where a correction is real |
| WebGL | Canvas 2D draws thousands of bars at 60 fps; a 1/s feed doesn't need more |
| React/Vue, Vite/Webpack | esbuild + tsc only. Zero runtime dependencies, ~13 KB gzipped |
| Per-minute REST verification on Twelve Data | Would cost ~60 credits/hour. We seal live minutes every 2 min and after reconnects instead |

## 7. Things that didn't work out

- **Content dedupe**: our first rule, and the brief's own suggestion. Real data killed it on
  both feeds (see §4).
- **Counters lied** in the first build: history loads showed as "verified 999", repair fetches inflated
  "dupes", pending animation frames looked like leaks. Each counter now says only what it means.
- **Gap shading was invisible for Twelve Data** at first: gap logic assumed trade ids prove coverage.
  Keyless feeds now use receive time since the socket opened.
- **Twelve Data history drew as flat dashes**: "no volume" was read as "no trades". Fixed: only a bar with
  o=h=l=c and no ticks is a flat tick.

- **An independent Playwright QA pass (52 checks) found four real bugs**, all fixed with a regression test:
  1. a clean load flagged one bar "repaired": the minutes between the end of history and the socket opening
     were treated as a dropout. The first connection now bridges to the history edge (≤ 5 min); reconnects don't.
     The first fix missed that Twelve Data's socket opens *before* history arrives; caught in the browser.
  2. the `health` event never reported "live" after the initial load, and fired "reconnecting" twice per drop.
  3. on touch, long-press did nothing while the crosshair was pinned.
  4. the demo page scrolled sideways at 375 px (toolbar groups didn't wrap).

## 8. Known limits (honest list)

- **Order inside one minute on Twelve Data.** Every tick of a minute carries the same timestamp, so if ticks of
  the *open* minute arrive reordered, the close follows arrival. A single WebSocket delivers in order, so only
  our own chaos "Shuffle" can cause it, and the next REST seal corrects the bar. Feeds with trade ids
  (Binance) are exact in any order. Tested in tests/judging.test.ts.
- **A silently lost tick on Twelve Data is undetectable** (no ids). The periodic REST seal (every 2 min)
  repairs the bar's OHLC; we do not claim to detect it.
- **Firefox** is untested (its automation build would not start on the test machine). Chromium, WebKit and a real phone are tested.

## 9. Versions

| | |
|---|---|
| Node | 22.15 (engines `>=20`) |
| TypeScript | 7.0.2 |
| esbuild | 0.28.2 |
| vitest | 5.1.2 |
| ws (dev server only) | 8.23 |
| Runtime dependencies | **none** |
