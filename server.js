/*
  MGM EV relay  -  MGM JNEC teleoperated EV cart, server v3.2
  ==========================================================================
  Wire protocol (backwards-compatible with v2 5-field ESP32 firmware):

    POST /cmd   body: text/plain containing JSON  {sid,n,t,b,s,r,k}
                (JSON inside text/plain => no CORS preflight; a plain
                 "t,b,s[,n[,r]]" CSV body is also accepted; r defaults to 0)
                reply: JSON status snapshot (see statusJson())
    POST /esp   body: "since,fs,sf,pm,pos,ta,ba,key"   (text/plain)
                reply: "t,b,s,rev,age,r"               (text/plain, r: 0=FWD, 1=REV)
                Long-poll: if a command newer than `since` already exists the
                reply is immediate; otherwise the request is held up to
                HOLD_MS (default 250 ms) and answered the instant a new
                command arrives.

  Updates in v3.2:
   * REV_MAX defaults to 30% (matches server-side reverse safety ceiling).
   * CART_ONLINE_MS raised to 5500 ms so a brief cellular TLS reconnect never
     flashes false "CART LINK DOWN".
   * Adaptive governor separates EMA from single spikes so one cellular blip
     does not drop throttle ceiling to 0%.

  Env:  PORT (Render sets it), CART_KEY (required), HOLD_MS (default 250),
        ADAPTIVE (default on), MAX_LOG (default 8000 rows), REV_MAX (default 30)
  ==========================================================================
*/

'use strict';

const express = require('express');
const path = require('path');

// ------------------------------- config ---------------------------------
const PORT       = Number(process.env.PORT || 3000);
const CART_KEY   = process.env.CART_KEY || '';
const HOLD_MS    = clampNum(process.env.HOLD_MS ?? 250, 0, 2000);
const ADAPTIVE   = process.env.ADAPTIVE !== '0';
const MAX_LOG    = clampNum(process.env.MAX_LOG ?? 8000, 100, 200000);
const REV_MAX    = clampNum(process.env.REV_MAX ?? 30, 0, 100);
const CART_ONLINE_MS = 5500;   // tolerates a brief cellular TLS reconnect
const BRAKE_INTERLOCK = 3;     // b > 3  =>  t = 0   (mirrors the firmware)

if (!CART_KEY) {
  console.error('[FATAL] CART_KEY environment variable is not set.');
  console.error('        Local run:   CART_KEY=mysecret npm start');
  console.error('        Render:      Environment  ->  add CART_KEY');
  process.exit(1);
}

function clampNum(v, lo, hi) { const n = Number(v); if (!Number.isFinite(n)) return lo; return Math.min(hi, Math.max(lo, n)); }
function clampI(v, lo, hi)   { const n = Math.round(Number(v)); if (!Number.isFinite(n)) return 0; return Math.min(hi, Math.max(lo, n)); }

// ------------------------------- state ----------------------------------
const state = {
  rev: 0, seq: 0,
  raw: { t: 0, b: 0, s: 0, r: 0 },   // last accepted operator command (clamped)
  cmd: { t: 0, b: 0, s: 0, r: 0 },   // effective = raw + interlock + adaptive limit
  sid: null, lastN: 0,
  lastOpAt: 0, opIntEma: null,
  cart: {
    lastSeen: 0, lastRespondAt: 0,
    rtt: null, rttEma: null,
    fs: 2, sf: 0, pm: 0, pos: 0, ta: 0, ba: 0,
  },
  limit: 100, limitReason: 'ok',
  cartOnline: false,
  bootAt: Date.now(),
};

const waiters = new Set();     // parked /esp long-polls
const blackbox = [];
let lastCmdLogKey = '';
let lastTelLogAt = 0;

function logEvent(type, fields) {
  const e = Object.assign({ ts: Date.now(), type }, fields || {});
  blackbox.push(e);
  if (blackbox.length > MAX_LOG) blackbox.splice(0, blackbox.length - MAX_LOG);
}

// --------------------- latency-adaptive governor ------------------------
function updateLimit() {
  let limit = 100, reason = 'ok';
  if (!ADAPTIVE) {
    limit = 100; reason = 'adaptive disabled';
  } else if (!state.cart.lastSeen || Date.now() - state.cart.lastSeen > CART_ONLINE_MS) {
    limit = 0; reason = 'cart link lost';
  } else if (state.cart.rttEma == null && state.cart.rtt == null) {
    limit = 100; reason = 'cart link ok';
  } else {
    const ema = state.cart.rttEma ?? state.cart.rtt ?? 0;
    const spike = state.cart.rtt ?? 0;
    if (ema > 2800 || spike > 4200)      limit = 0,  reason = `cart RTT ${Math.round(ema)} ms`;
    else if (ema > 2000 || spike > 3000) limit = 25, reason = `cart RTT ${Math.round(ema)} ms`;
    else if (ema > 1300)                 limit = 50, reason = `cart RTT ${Math.round(ema)} ms`;
  }
  if (limit !== state.limit) {
    logEvent('limit', { limit, reason, cartRtt: Math.round(state.cart.rttEma ?? -1) });
    console.log(`[governor] throttle ceiling ${state.limit}% -> ${limit}%  (${reason})`);
  }
  state.limit = limit;
  state.limitReason = reason;
}

function effectiveCmd() {
  const { t, b, s, r } = state.raw;
  let te = t;
  if (b > BRAKE_INTERLOCK) te = 0;   // brake always wins (also enforced in firmware)
  te = Math.min(te, state.limit);    // adaptive envelope
  if (r) te = Math.min(te, REV_MAX); // server-side reverse ceiling
  return { t: te, b, s, r: r ? 1 : 0 };
}

// ------------------------------ status ----------------------------------
function statusJson(applied) {
  const c = state.cart;
  return {
    ok: true,
    applied: !!applied,
    n: state.lastN,
    rev: state.rev,
    t: state.cmd.t, b: state.cmd.b, s: state.cmd.s, r: state.cmd.r,
    raw: { t: state.raw.t, b: state.raw.b, s: state.raw.s, r: state.raw.r },
    limit: state.limit,
    limitReason: state.limitReason,
    revMax: REV_MAX,
    adaptive: ADAPTIVE,
    ageMs: state.lastOpAt ? Date.now() - state.lastOpAt : -1,
    opIntervalMs: state.opIntEma == null ? -1 : Math.round(state.opIntEma),
    holdMs: HOLD_MS,
    srvTime: Date.now(),
    uptimeMs: Date.now() - state.bootAt,
    cart: {
      online: !!c.lastSeen && Date.now() - c.lastSeen <= CART_ONLINE_MS,
      seenMs: c.lastSeen ? Date.now() - c.lastSeen : -1,
      rtt: c.rtt == null ? -1 : Math.round(c.rtt),
      rttEma: c.rttEma == null ? -1 : Math.round(c.rttEma),
      fs: c.fs, sf: c.sf, pm: c.pm, pos: c.pos, ta: c.ta, ba: c.ba,
    },
  };
}

// ------------------------------- app ------------------------------------
const app = express();
app.disable('x-powered-by');
app.use(express.text({ type: () => true, limit: '1kb' }));

app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ------------------------------ /cmd ------------------------------------
app.post('/cmd', (req, res) => {
  const body = typeof req.body === 'string' ? req.body.trim() : '';
  let m = null;
  if (body.startsWith('{')) { try { m = JSON.parse(body); } catch (e) { /* fall through */ } }
  if (!m && body.length) {
    const p = body.split(',');
    if (p.length >= 3) m = { t: p[0], b: p[1], s: p[2], n: p[3], r: p[4] };
  }
  if (!m) return res.status(400).json({ ok: false, error: 'bad body' });

  if (String(m.k ?? '') !== CART_KEY) return res.status(401).json({ ok: false, error: 'bad key' });

  const sid = String(m.sid ?? 'op').slice(0, 24);
  const n = Math.trunc(Number(m.n) || 0);
  const t = clampI(m.t, 0, 100);
  const b = clampI(m.b, 0, 100);
  const s = clampI(m.s, -100, 100);
  const r = (m.r === true || Number(m.r) > 0) ? 1 : 0;

  let applied = false;
  if (sid !== state.sid) {
    if (state.sid !== null) logEvent('session', { sid, note: 'new operator session' });
    state.sid = sid;
    state.lastN = n - 1;
  }
  if (n > state.lastN) {
    state.lastN = n;
    state.seq++;
    const prev = state.lastOpAt;
    state.lastOpAt = Date.now();
    if (prev) {
      const gap = state.lastOpAt - prev;
      state.opIntEma = state.opIntEma == null ? gap : state.opIntEma * 0.8 + gap * 0.2;
    }
    state.raw = { t, b, s, r };
    updateLimit();
    state.cmd = effectiveCmd();
    state.rev = state.seq;

    const key = `${state.cmd.t},${state.cmd.b},${state.cmd.s},${state.cmd.r},${state.limit}`;
    if (key !== lastCmdLogKey) {
      lastCmdLogKey = key;
      logEvent('cmd', { t: state.cmd.t, b: state.cmd.b, s: state.cmd.s, r: state.cmd.r,
                        rawT: t, limit: state.limit, fs: state.cart.fs, ta: state.cart.ta, ba: state.cart.ba });
    }
    wakeCart();
    applied = true;
  }
  res.json(statusJson(applied));
});

// ------------------------------ /esp ------------------------------------
app.post('/esp', (req, res) => {
  const raw = typeof req.body === 'string' ? req.body.trim() : '';
  const parts = raw.split(',');
  if (parts.length < 8 || parts[7] !== CART_KEY) {
    return res.status(401).type('text/plain').send('bad key');
  }
  const num = (i) => { const v = Number(parts[i]); return Number.isFinite(v) ? v : 0; };
  const since = Math.trunc(num(0));

  const c = state.cart;
  const nowMs = Date.now();

  if (c.lastRespondAt && nowMs - c.lastRespondAt < 10000) {
    const sample = Math.max(0, nowMs - c.lastRespondAt);
    c.rtt = sample;
    c.rttEma = c.rttEma == null ? sample : c.rttEma * 0.75 + sample * 0.25;
  }
  c.lastSeen = nowMs;
  const fsPrev = c.fs;
  c.fs = clampI(num(1), 0, 99);  c.sf = clampI(num(2), 0, 99);
  c.pm = clampI(num(3), 0, 1);   c.pos = clampI(num(4), -100, 100);
  c.ta = clampI(num(5), 0, 100); c.ba = clampI(num(6), 0, 100);
  if (c.fs !== fsPrev) logEvent('cartfs', { fs: c.fs, sf: c.sf, note: `cart failsafe ${fsPrev} -> ${c.fs}` });

  if (nowMs - lastTelLogAt >= 1000) {
    lastTelLogAt = nowMs;
    logEvent('tel', { fs: c.fs, sf: c.sf, pm: c.pm, pos: c.pos, ta: c.ta, ba: c.ba,
                      t: state.cmd.t, b: state.cmd.b, s: state.cmd.s, r: state.cmd.r, limit: state.limit });
  }

  if (since >= state.rev) {
    const w = { res, timer: null, since };
    w.timer = setTimeout(() => { waiters.delete(w); respondEsp(w.res); }, HOLD_MS);
    waiters.add(w);
    res.on('close', () => {
      if (waiters.has(w)) { clearTimeout(w.timer); waiters.delete(w); }
    });
    return;
  }
  respondEsp(res);
});

function wakeCart() {
  for (const w of waiters) {
    clearTimeout(w.timer);
    waiters.delete(w);
    respondEsp(w.res);
  }
}

function respondEsp(res) {
  updateLimit();
  state.cmd = effectiveCmd();
  const age = state.lastOpAt ? Math.min(60000, Date.now() - state.lastOpAt) : 60000;
  state.cart.lastRespondAt = Date.now();
  res.type('text/plain').send(`${state.cmd.t},${state.cmd.b},${state.cmd.s},${state.rev},${age},${state.cmd.r}`);
}

// ------------------------- logs & utilities -----------------------------
const CSV_COLS = ['time_iso', 'time_ms', 'type', 't', 'b', 's', 'r', 'fs', 'sf', 'pm', 'pos', 'ta', 'ba', 'limit', 'note'];
app.get('/log', (req, res) => {
  const rows = [CSV_COLS.join(',')];
  for (const e of blackbox) {
    const f = [];
    for (const col of CSV_COLS) {
      let v = e[col];
      if (col === 'time_iso') v = new Date(e.ts).toISOString();
      if (col === 'time_ms') v = e.ts;
      if (v === undefined) v = '';
      v = String(v).replace(/"/g, '""');
      if (/[",]/.test(v)) v = `"${v}"`;
      f.push(v);
    }
    rows.push(f.join(','));
  }
  res.type('text/csv').attachment(`mgm-ev-session-${Date.now()}.csv`).send(rows.join('\r\n'));
});

app.get('/state', (req, res) => res.json(Object.assign(statusJson(false), {
  waiters: waiters.size, logRows: blackbox.length, keySet: true,
})));

app.get('/health', (req, res) => res.type('text/plain').send('ok'));

// ------------------------------- /vid -----------------------------------
const vid = { url: null, at: 0 };
app.post('/vid', (req, res) => {
  let url = null, key = null;
  if (req.query && (req.query.url || req.query.key)) { url = req.query.url; key = req.query.key; }
  const body = typeof req.body === 'string' ? req.body.trim() : '';
  if (!url && body.startsWith('{')) {
    try { const m = JSON.parse(body); url = m.url; key = m.k ?? m.key ?? key; } catch (e) { /* fall through */ }
  }
  if (!url && body.length) {
    const i = body.lastIndexOf(',');
    if (i > 0) { url = body.slice(0, i); key = body.slice(i + 1); }
  }
  if (!key || key !== CART_KEY) return res.status(401).json({ ok: false, error: 'bad key' });
  if (typeof url !== 'string' || !/^https?:\/\/[^\s]+$/i.test(url) || url.length > 200)
    return res.status(400).json({ ok: false, error: 'url must be http(s)://…' });
  const clean = url.replace(/\/+$/, '');
  if (clean !== vid.url) {
    logEvent('video', { note: 'tunnel url registered', url: clean });
    console.log(`[video] tunnel url registered: ${clean}`);
  }
  vid.url = clean; vid.at = Date.now();
  res.json({ ok: true, url: vid.url, ageMs: 0 });
});
app.get('/vid', (req, res) => {
  const key = (req.query && req.query.key) || '';
  if (key !== CART_KEY) return res.status(401).json({ ok: false, error: 'bad key' });
  res.json({ ok: true, url: vid.url, ageMs: vid.url ? Date.now() - vid.at : -1 });
});

app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html', maxAge: 0 }));

app.use((req, res) => res.status(404).json({ ok: false, error: 'no such endpoint' }));

// --------------------------- housekeeping -------------------------------
setInterval(() => {
  updateLimit();
  const online = !!state.cart.lastSeen && Date.now() - state.cart.lastSeen <= CART_ONLINE_MS;
  if (online !== state.cartOnline) {
    state.cartOnline = online;
    logEvent('cartlink', { online, note: online ? 'cart link up' : 'cart link down' });
    console.log(`[link] cart ${online ? 'ONLINE' : 'OFFLINE'}`);
  }
}, 1000);

const srv = app.listen(PORT, '0.0.0.0', () => {
  console.log(`MGM EV relay v3.2 (F/R + Stable Link) listening on :${PORT}`);
  console.log(`  hold=${HOLD_MS} ms  adaptive=${ADAPTIVE ? 'ON' : 'OFF'}  revMax=${REV_MAX}%  onlineMs=${CART_ONLINE_MS}  key=***${CART_KEY.length} chars  log<=${MAX_LOG} rows`);
  console.log(`  cockpit:  http://localhost:${PORT}/`);
});
srv.keepAliveTimeout = 65000;
srv.headersTimeout = 70000;

process.on('SIGTERM', () => { console.log('SIGTERM, shutting down'); srv.close(() => process.exit(0)); });
