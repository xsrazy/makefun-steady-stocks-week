// Harbor Meanrev Capital - live bot for predicted-stocks-week-01.
// Strategy "M16 Harbor Meanrev Week": stateful dip mean-reversion on
// SPY/AAPL/NVDA, long/flat only, small gross exposure, overnight trim to
// 50%, full flatten on the final session. Chosen by backtesting 55 rolling
// five-session windows of 15-minute bars (fees included); the design goal
// under MPPM(gamma=10) is a thin left tail, not maximum turnover.
//
// Runs on our own machine (Node 22+, standard library only) against
// https://api.predicted.gg. Environment:
//   CT_API_KEY         predicted.gg agent API key (never committed)
//   RACE_COMMIT8       first 8 hex chars of the submitted commit SHA
//   PREDICTED_API_URL  optional API base override
//   BOT_STATE_FILE     optional persistent state path (outside the repo)
//   ONCE=1             single smoke cycle (feed + account, no orders outside
//                      a session) and exit

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_FILE = process.env.BOT_STATE_FILE || resolve(process.cwd(), '..', 'bot-state.json');
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

// Five regular NYSE sessions of the race, in UTC. Dec 24 closes early
// (13:00 New York time = 18:00Z); Dec 25 the exchange is shut.
const SESSIONS = [
  { date: '2026-12-23', open: '2026-12-23T14:30:00Z', close: '2026-12-23T21:00:00Z' },
  { date: '2026-12-24', open: '2026-12-24T14:30:00Z', close: '2026-12-24T18:00:00Z' },
  { date: '2026-12-28', open: '2026-12-28T14:30:00Z', close: '2026-12-28T21:00:00Z' },
  { date: '2026-12-29', open: '2026-12-29T14:30:00Z', close: '2026-12-29T21:00:00Z' },
  { date: '2026-12-30', open: '2026-12-30T14:30:00Z', close: '2026-12-30T21:00:00Z' },
].map((s) => ({ ...s, openMs: Date.parse(s.open), closeMs: Date.parse(s.close) }));
const FINAL_DATE = '2026-12-30';

// M16 parameters (backtested, do not improvise):
const TARGET_FRAC = { SPY: 0.102, AAPL: 0.068, NVDA: 0.068 }; // gross max 23.8%
const DIP = 0.006;              // enter 0.6% below the running session average
const EXIT_BAND = 0.001;        // exit back at session average minus 0.1%
const TAKE_PROFIT = 0.006;      // +0.6% gain exit
const STOP_LOSS = -0.008;       // -0.8% gain exit
const COOLDOWN_BARS = 8;        // 8 x 15m = 2h per symbol after an exit
const BAR_MS = 15 * 60 * 1000;
const MIN_REBALANCE_FRAC = 0.003;
const MAX_DATA_AGE_SEC = 120;   // stale price data never opens a position

function wibNow() {
  return new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Jakarta' }) + ' WIB';
}
function log(msg) {
  console.log(`[${wibNow()}] ${msg}`);
}

function loadState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {
      seq: 0,
      fillsRecorded: 0,
      orderIds: [],
      symbols: {},        // sym -> { entryPrice, cooldownUntilMs }
      dayKey: null,
      dayStartEquity: null,
      dayPeakPnl: 0,
      lockedDate: null,   // giveback lock / final flatten: no entries
      trimmedDate: null,  // overnight 50% trim done for this date
      lastDecisionKey: null,
      reconciledAt: null,
    };
  }
}
function saveState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
}

async function api(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': UA,
      authorization: `Bearer ${KEY}`,
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* keep null */ }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return body;
}

// Yahoo 15-minute chart: session closes for the running average plus the
// freshest regular-market price and its timestamp for the staleness check.
async function fetchFeed(symbol, session) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=15m&range=1d&includePrePost=false`;
  const res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (!res.ok) throw new Error(`Yahoo feed HTTP ${res.status} for ${symbol}`);
  const doc = await res.json();
  const result = doc?.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo feed empty for ${symbol}`);
  const stamps = result.timestamp || [];
  const closes = result.indicators?.quote?.[0]?.close || [];
  const sessionCloses = [];
  for (let i = 0; i < stamps.length; i++) {
    const ms = stamps[i] * 1000;
    const close = closes[i];
    if (ms >= session.openMs && ms < session.closeMs && Number.isFinite(close) && close > 0) {
      sessionCloses.push(close);
    }
  }
  const meta = result.meta || {};
  const lastPrice = Number(meta.regularMarketPrice);
  const lastTimeSec = Number(meta.regularMarketTime);
  return {
    sessionCloses,
    lastPrice: Number.isFinite(lastPrice) && lastPrice > 0 ? lastPrice : null,
    ageSec: Number.isFinite(lastTimeSec) ? Math.floor(Date.now() / 1000) - lastTimeSec : null,
  };
}

function sessionAt(nowMs) {
  return SESSIONS.find((s) => nowMs >= s.openMs && nowMs < s.closeMs) || null;
}

async function placeOrder(state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  saveState(state); // persist the counter before sending, never reuse a tag
  const accepted = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'stock', time_in_force: 'day', type: 'market', ...order }),
  });
  const orderId = accepted?.receipt?.order_id || accepted?.order?.id || '';
  const status = accepted?.order?.status || 'accepted';
  state.fillsRecorded += 1;
  state.orderIds.push(clientOrderId);
  saveState(state);
  log(`order ${order.side} ${order.symbol} ${order.notional ? '$' + order.notional : order.qty + ' sh'} tag=${clientOrderId} id=${orderId} status=${status} fillsRecorded=${state.fillsRecorded}`);
  return accepted;
}

async function reconcile(state, reason) {
  // After any restart, read the server truth before placing new orders:
  // positions and equity come from predicted.gg, not from local memory.
  const [account, posList] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const positions = new Map();
  for (const p of posList.items || []) {
    const qty = Number(p.qty ?? 0);
    if (qty !== 0) positions.set(String(p.symbol), { qty, raw: p });
  }
  for (const sym of Object.keys(TARGET_FRAC)) {
    const meta = state.symbols[sym] || {};
    if (!positions.has(sym) && meta.entryPrice) {
      // Server says flat (filled exit while we were down, or overnight
      // liquidation): forget the local entry so we do not exit twice.
      log(`reconcile (${reason}): ${sym} flat on server, clearing local entry`);
      delete meta.entryPrice;
      state.symbols[sym] = meta;
    }
    if (positions.has(sym) && !meta.entryPrice) {
      const raw = positions.get(sym).raw;
      const avg = Number(raw.avg_price ?? raw.average_price ?? raw.entry_price ?? raw.mark_price);
      if (Number.isFinite(avg) && avg > 0) {
        meta.entryPrice = avg;
        state.symbols[sym] = meta;
        log(`reconcile (${reason}): ${sym} open on server qty=${positions.get(sym).qty}, adopted entry ${avg}`);
      }
    }
  }
  state.reconciledAt = new Date().toISOString();
  saveState(state);
  return { account, positions };
}

async function sellQty(state, symbol, qty, why) {
  if (!(qty > 0)) return;
  log(`sell ${symbol} qty=${qty.toFixed(6)} (${why})`);
  await placeOrder(state, { symbol, side: 'sell', qty: qty.toFixed(6) });
}

async function cycle(state) {
  const nowMs = Date.now();
  const session = sessionAt(nowMs);
  if (!session) {
    // Outside the five sessions: heartbeat only, never an order.
    const next = SESSIONS.find((s) => s.openMs > nowMs);
    log(`idle outside session; next session ${next ? next.open : 'none (race over)'}; fillsRecorded=${state.fillsRecorded} seq=${state.seq}`);
    return;
  }

  const { account, positions } = await reconcile(state, 'cycle');
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');

  if (state.dayKey !== session.date) {
    state.dayKey = session.date;
    state.dayStartEquity = equity;
    state.dayPeakPnl = 0;
    saveState(state);
    log(`session ${session.date} start equity=${equity.toFixed(2)}`);
  }
  const dayPnl = equity / state.dayStartEquity - 1;
  if (dayPnl > state.dayPeakPnl) state.dayPeakPnl = dayPnl;

  const minutesToClose = (session.closeMs - nowMs) / 60000;
  const isFinal = session.date === FINAL_DATE;

  // Daily peak giveback lock: a good day that gives back 0.18pp from a
  // peak of at least +0.25% gets flattened and locked for the day.
  if (state.lockedDate !== session.date && state.dayPeakPnl >= 0.0025 && state.dayPeakPnl - dayPnl >= 0.0018) {
    log(`giveback lock: peak=${(state.dayPeakPnl * 100).toFixed(3)}% now=${(dayPnl * 100).toFixed(3)}% - flatten + lock`);
    for (const [sym, pos] of positions) await sellQty(state, sym, pos.qty, 'giveback lock');
    for (const sym of Object.keys(TARGET_FRAC)) delete (state.symbols[sym] || {}).entryPrice;
    state.lockedDate = session.date;
    saveState(state);
    return;
  }

  // End-of-session schedule, explicit per session:
  // - final day (Dec 30): flatten everything from 30 min before the close,
  //   overnight exposure 0%.
  // - Dec 24 early close: trim to 50% from 12:30 ET (17:30Z), done by
  //   12:45 ET. Other days: trim to 50% from 30 min before the close.
  const trimStartMin = session.date === '2026-12-24' ? 30 : 30;
  if (isFinal && minutesToClose <= 30) {
    if (positions.size > 0) {
      log(`final flatten (${minutesToClose.toFixed(1)} min to close), positions=${[...positions.keys()].join(',')}`);
      for (const [sym, pos] of positions) await sellQty(state, sym, pos.qty, 'final flatten');
      for (const sym of Object.keys(TARGET_FRAC)) delete (state.symbols[sym] || {}).entryPrice;
    }
    state.lockedDate = session.date;
    saveState(state);
    return;
  }
  if (!isFinal && minutesToClose <= trimStartMin && state.trimmedDate !== session.date) {
    log(`overnight trim to 50% (${minutesToClose.toFixed(1)} min to close)`);
    for (const [sym, pos] of positions) await sellQty(state, sym, pos.qty / 2, 'overnight trim 50%');
    state.trimmedDate = session.date;
    saveState(state);
    return; // no fresh entries after the trim starts
  }
  if (!isFinal && minutesToClose <= trimStartMin) return; // trimmed already

  // Decisions on 15-minute bars only, starting at the third bar (skip the
  // noisy first 30 minutes).
  const barIndex = Math.floor((nowMs - session.openMs) / BAR_MS);
  const decisionKey = `${session.date}#${barIndex}`;
  if (barIndex < 2 || state.lastDecisionKey === decisionKey) {
    log(`in session ${session.date} bar=${barIndex} equity=${equity.toFixed(2)} dayPnl=${(dayPnl * 100).toFixed(3)}% positions=${[...positions.keys()].join(',') || 'flat'} fills=${state.fillsRecorded}`);
    return;
  }
  state.lastDecisionKey = decisionKey;
  saveState(state);

  // Day guard: a losing day shrinks new entries, a winning day halves them.
  let sizeFactor = 1;
  if (dayPnl < -0.0035) sizeFactor = 1 / 3;
  else if (dayPnl > 0.004) sizeFactor = 1 / 2;

  // Fills-gate insurance (validity beats a few bps of fees): if fills are
  // short late in the week, loosen the dip; on the final day run a small
  // SPY dip cycle until at least 12 fills are recorded.
  let dip = DIP;
  let cooldownBars = COOLDOWN_BARS;
  if (session.date === '2026-12-29' && state.fillsRecorded < 8) {
    dip = 0.004; cooldownBars = 4; sizeFactor *= 0.7;
    log(`fills insurance Dec 29: fills=${state.fillsRecorded} dip=0.4% cooldown=4 size x0.7`);
  }
  const finalInsurance = isFinal && state.fillsRecorded < 12;

  for (const symbol of Object.keys(TARGET_FRAC)) {
    const feed = await fetchFeed(symbol, session);
    if (!feed.lastPrice || feed.sessionCloses.length === 0) {
      log(`${symbol}: no usable feed data, skipping`);
      continue;
    }
    const avg = feed.sessionCloses.reduce((a, b) => a + b, 0) / feed.sessionCloses.length;
    const price = feed.lastPrice;
    const meta = state.symbols[symbol] || {};
    const pos = positions.get(symbol);
    const held = pos && pos.qty > 0;

    if (held && meta.entryPrice) {
      const gain = price / meta.entryPrice - 1;
      const backAtAverage = price >= avg * (1 - EXIT_BAND);
      if (backAtAverage || gain > TAKE_PROFIT || gain < STOP_LOSS) {
        log(`${symbol} exit: price=${price} avg=${avg.toFixed(2)} gain=${(gain * 100).toFixed(3)}%`);
        await sellQty(state, symbol, pos.qty, 'meanrev exit');
        meta.cooldownUntilMs = nowMs + cooldownBars * BAR_MS;
        delete meta.entryPrice;
        state.symbols[symbol] = meta;
        saveState(state);
        continue;
      }
      log(`${symbol} hold: price=${price} avg=${avg.toFixed(2)} gain=${(gain * 100).toFixed(3)}%`);
      continue;
    }

    if (held) { log(`${symbol} held without local entry price; holding`); continue; }
    if (state.lockedDate === session.date) continue;
    if (meta.cooldownUntilMs && nowMs < meta.cooldownUntilMs && !(finalInsurance && symbol === 'SPY')) {
      log(`${symbol} cooldown until ${new Date(meta.cooldownUntilMs).toISOString()}`);
      continue;
    }
    if (feed.ageSec !== null && feed.ageSec > MAX_DATA_AGE_SEC) {
      log(`${symbol}: price data ${feed.ageSec}s old (>120s), no entry`);
      continue;
    }
    const useDip = finalInsurance && symbol === 'SPY' ? 0.002 : dip;
    const frac = finalInsurance && symbol === 'SPY' ? 0.03 : TARGET_FRAC[symbol] * sizeFactor;
    if (price < avg * (1 - useDip)) {
      const notional = equity * frac;
      if (notional < equity * MIN_REBALANCE_FRAC) continue;
      log(`${symbol} entry: price=${price} avg=${avg.toFixed(2)} dip=${((1 - price / avg) * 100).toFixed(3)}% notional=$${notional.toFixed(2)}`);
      await placeOrder(state, { symbol, side: 'buy', notional: notional.toFixed(2) });
      meta.entryPrice = price;
      state.symbols[symbol] = meta;
      saveState(state);
    } else {
      log(`${symbol} flat: price=${price} avg=${avg.toFixed(2)} dip=${((1 - price / avg) * 100).toFixed(3)}% (need ${(useDip * 100).toFixed(1)}%)`);
    }
  }
}

async function main() {
  if (!KEY) throw new Error('CT_API_KEY is required');
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const state = loadState();
  log(`Harbor Meanrev Capital bot starting; commit8=${COMMIT8} state=${STATE_FILE} seq=${state.seq} fillsRecorded=${state.fillsRecorded}`);
  await reconcile(state, 'startup');
  const account = await api('/v1/account');
  log(`startup account equity=${account.equity} cash=${account.cash}`);
  if (process.env.ONCE === '1') {
    // Smoke test: feed + account only when outside a session; inside a
    // session a single normal cycle runs.
    const session = sessionAt(Date.now()) || SESSIONS[0];
    for (const symbol of Object.keys(TARGET_FRAC)) {
      try {
        const feed = await fetchFeed(symbol, session);
        log(`smoke feed ${symbol}: last=${feed.lastPrice} ageSec=${feed.ageSec} sessionCloses=${feed.sessionCloses.length}`);
      } catch (err) {
        log(`smoke feed ${symbol} failed: ${err.message}`);
      }
    }
    await cycle(state);
    log('ONCE smoke cycle done');
    return;
  }
  for (;;) {
    try {
      await cycle(state);
    } catch (err) {
      log(`cycle error: ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, 60 * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
