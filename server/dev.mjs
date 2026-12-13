// Dev server + Twelve Data proxy. The API key lives HERE (read from .env), never in the browser.
//
//   GET  /td/time_series?symbol=&interval=&outputsize=&start_date=&end_date=   allow-listed params, 60 s cache,
//                                                                              credit limiter (7 req / rolling 60 s)
//   WS   /td/ws       speaks Twelve Data's own protocol (subscribe / unsubscribe / heartbeat) to the browser.
//                     ONE shared upstream socket, ref-counted symbols: Basic plans allow 1 connection, so
//                     reloads, split view and "kill socket" in the demo never fight over it.
//   GET  /*           static files from demo/ (esbuild rebuilds demo/dist on change)
//
// Binds to 127.0.0.1 only. Not a production server: a real deployment would add auth and per-user limits.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { WebSocketServer, WebSocket } from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT || 5173);
const env = Object.fromEntries(
  (fs.existsSync(path.join(root, '.env')) ? fs.readFileSync(path.join(root, '.env'), 'utf8') : '')
    .split(/\r?\n/).map(l => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/)).filter(Boolean).map(m => [m[1], m[2]]),
);
const KEY = process.env.TWELVEDATA_API_KEY || env.TWELVEDATA_API_KEY || '';
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
log(KEY ? 'Twelve Data key loaded from .env (not printed)' : 'no TWELVEDATA_API_KEY: /td/* disabled, mock feed still works');

// ---------- build ----------
const ctx = await esbuild.context({
  absWorkingDir: root, entryPoints: ['demo/main.ts'], bundle: true, sourcemap: true, target: 'es2020',
  format: 'esm', outfile: 'demo/dist/demo.js', logLevel: 'warning',
});
await ctx.watch();
// plain <script> build for demo/harness.html (no bundler on the consumer side)
const iife = await esbuild.context({
  absWorkingDir: root, entryPoints: ['src/index.ts'], bundle: true, sourcemap: true, target: 'es2020',
  format: 'iife', globalName: 'LeanChart', outfile: 'demo/dist/lean-chart.iife.js', logLevel: 'warning',
});
await iife.watch();

// ---------- REST proxy ----------
const SYMBOLS = new Set(['BTC/USD', 'ETH/USD', 'SOL/USD', 'XRP/USD', 'EUR/USD', 'AAPL']);
const INTERVALS = new Set(['1min', '5min', '15min', '30min', '1h', '4h', '1day', '1week']);
const cache = new Map(); // url -> { at, status, body }
const spent = []; // timestamps of upstream REST calls (credits)
const LIMIT = 7, WINDOW = 60_000;

async function timeSeries(q, res) {
  const symbol = q.get('symbol'), interval = q.get('interval');
  if (!SYMBOLS.has(symbol) || !INTERVALS.has(interval)) return send(res, 400, { status: 'error', message: 'symbol/interval not allowed' });
  const p = new URLSearchParams({ symbol, interval, timezone: 'UTC', order: 'ASC' });
  const os = Math.min(5000, Math.max(1, Number(q.get('outputsize')) || 500));
  p.set('outputsize', String(os));
  for (const k of ['start_date', 'end_date']) {
    const v = q.get(k);
    if (v && /^\d{4}-\d\d-\d\d( \d\d:\d\d:\d\d)?$/.test(v)) p.set(k, v);
  }
  const keyNoSecret = p.toString();
  const hit = cache.get(keyNoSecret);
  if (hit && Date.now() - hit.at < 60_000) return send(res, hit.status, hit.body, 'HIT');
  const now = Date.now();
  while (spent.length && now - spent[0] > WINDOW) spent.shift();
  if (spent.length >= LIMIT) {
    return send(res, 429, { status: 'error', message: 'local credit limiter', retry_ms: WINDOW - (now - spent[0]) });
  }
  spent.push(now);
  p.set('apikey', KEY);
  const r = await fetch(`https://api.twelvedata.com/time_series?${p}`);
  const body = await r.json();
  const status = body.status === 'error' ? (body.code || 502) : 200;
  log(`REST ${symbol} ${interval} os=${os}${q.get('start_date') ? ' from ' + q.get('start_date') : ''} -> ${status} (${body.values?.length ?? 0} bars, ${spent.length}/${LIMIT} credits in 60 s)`);
  if (status === 200) cache.set(keyNoSecret, { at: Date.now(), status, body });
  send(res, status, body, 'MISS');
}

function send(res, status, body, cacheTag) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(cacheTag ? { 'x-cache': cacheTag } : {}) });
  res.end(JSON.stringify(body));
}

// ---------- static ----------
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.map': 'application/json', '.css': 'text/css', '.json': 'application/json' };
function serveStatic(urlPath, res) {
  const rel = urlPath === '/' ? 'index.html' : decodeURIComponent(urlPath).replace(/^\/+/, '');
  const file = path.resolve(root, 'demo', rel);
  if (!file.startsWith(path.resolve(root, 'demo') + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/td/time_series') {
    if (!KEY) return send(res, 503, { status: 'error', message: 'no key configured' });
    return void timeSeries(u.searchParams, res).catch(e => send(res, 502, { status: 'error', message: String(e?.message || e) }));
  }
  // no key configured (e.g. a fresh clone): open the offline mock instead of a feed that cannot load
  if (!KEY && u.pathname === '/' && !u.searchParams.has('source')) { res.writeHead(302, { location: '/?source=mock' }); return res.end(); }
  if (u.pathname === '/td/status') return send(res, 200, { upstream: up.state, clients: clients.size, symbols: [...refs.keys()], credits60s: spent.length });
  serveStatic(u.pathname, res);
});

// ---------- WebSocket fan-out ----------
const clients = new Map(); // ws -> Set<symbol>
const refs = new Map(); // symbol -> count
const up = { ws: null, state: 'idle', attempt: 0, timer: null, hb: null };

function upstreamOpen() {
  if (!KEY || up.ws || up.timer) return;
  up.state = 'connecting';
  const ws = new WebSocket(`wss://ws.twelvedata.com/v1/quotes/price?apikey=${encodeURIComponent(KEY)}`);
  up.ws = ws;
  ws.on('open', () => {
    up.state = 'open'; up.attempt = 0;
    log('upstream open');
    if (refs.size) ws.send(JSON.stringify({ action: 'subscribe', params: { symbols: [...refs.keys()].join(',') } }));
    up.hb = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ action: 'heartbeat' })), 10_000);
  });
  ws.on('message', buf => {
    let m; try { m = JSON.parse(buf.toString()); } catch { return; }
    if (m.event === 'price') {
      const s = JSON.stringify(m);
      for (const [c, syms] of clients) if (syms.has(m.symbol) && c.readyState === 1) c.send(s);
    } else if (m.event === 'subscribe-status') {
      log('upstream subscribe-status', m.status, (m.success || []).map(x => x.symbol).join(','), (m.fails || []).length ? 'fails ' + JSON.stringify(m.fails) : '');
    }
  });
  ws.on('close', code => {
    clearInterval(up.hb); up.ws = null; up.state = 'closed';
    log('upstream closed', code);
    // tell browsers honestly: their feed is down, so their charts go RECONNECTING and backfill afterwards
    for (const c of clients.keys()) c.close(1012, 'upstream lost');
    if (!refs.size) { up.state = 'idle'; return; }
    const delay = Math.min(30_000, 1000 * 2 ** up.attempt++);
    up.timer = setTimeout(() => { up.timer = null; upstreamOpen(); }, delay);
  });
  ws.on('error', e => log('upstream error', e.message));
}

function upSend(action, syms) {
  if (up.ws?.readyState === 1 && syms.length) up.ws.send(JSON.stringify({ action, params: { symbols: syms.join(',') } }));
}

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, sock, head) => {
  if (new URL(req.url, 'http://x').pathname !== '/td/ws' || !KEY) return sock.destroy();
  wss.handleUpgrade(req, sock, head, ws => wss.emit('connection', ws));
});
wss.on('connection', ws => {
  clients.set(ws, new Set());
  ws.on('message', buf => {
    let m; try { m = JSON.parse(buf.toString()); } catch { return; }
    const mine = clients.get(ws);
    if (m.action === 'heartbeat') return ws.send(JSON.stringify({ event: 'heartbeat', status: 'ok' }));
    if (m.action !== 'subscribe' && m.action !== 'unsubscribe') return;
    const syms = String(m.params?.symbols || '').split(',').map(s => s.trim()).filter(s => SYMBOLS.has(s));
    const added = [], removed = [];
    for (const s of syms) {
      if (m.action === 'subscribe' && !mine.has(s)) { mine.add(s); const n = (refs.get(s) || 0) + 1; refs.set(s, n); if (n === 1) added.push(s); }
      if (m.action === 'unsubscribe' && mine.has(s)) { mine.delete(s); const n = refs.get(s) - 1; if (n) refs.set(s, n); else { refs.delete(s); removed.push(s); } }
    }
    upSend('subscribe', added); upSend('unsubscribe', removed);
    if (m.action === 'subscribe') {
      upstreamOpen();
      // ack once upstream is actually open, so "open" in the browser means data can flow
      const ack = () => ws.readyState === 1 && ws.send(JSON.stringify({ event: 'subscribe-status', status: 'ok', success: syms.map(symbol => ({ symbol })), fails: [] }));
      if (up.state === 'open') ack();
      else { const t = setInterval(() => { if (up.state === 'open' || ws.readyState !== 1) { clearInterval(t); ack(); } }, 200); }
    }
  });
  ws.on('close', () => {
    const mine = clients.get(ws) || new Set();
    clients.delete(ws);
    const removed = [];
    for (const s of mine) { const n = refs.get(s) - 1; if (n) refs.set(s, n); else { refs.delete(s); removed.push(s); } }
    upSend('unsubscribe', removed);
  });
});

// HOST=0.0.0.0 to try it on a phone over Wi-Fi (only do that without a key: the proxy would spend credits for anyone on the network)
const HOST = process.env.HOST || '127.0.0.1';
server.listen(PORT, HOST, () => log(`demo + proxy: http://${HOST === '127.0.0.1' ? 'localhost' : HOST}:${PORT}`));
