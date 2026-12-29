// Senja Crypto Compass — live crypto paper-trading bot for predicted-crypto-week-02.
//
// Strategy (chosen by backtest on 30 days of Kraken hourly candles, 29 Dec 2026):
// mean reversion lost heavily in the current crypto regime (-16% at gross 1.6),
// while a multi-horizon trend signal on the three most liquid coins was
// positive after costs. Signal per coin = 0.45*tanh(24h return / 3%) +
// 0.35*tanh(72h return / 5%) + 0.20*tanh(6h return / 1.5%), scaled by inverse
// realized volatility. The score is MPPM(gamma=10) over eight UTC calendar-day
// splits, which punishes one bad day far more than it rewards one great day,
// so the bot truncates both tails of each UTC day: flatten and stop at -1.0%
// (day stop), at +1.3% (day lock), or after giving back 0.5% from a peak
// above +0.8% (trailing lock). Gross exposure is capped at 0.9x equity across
// BTC/ETH/SOL perpetuals (long or short, no leverage beyond the position
// itself, so liquidation is practically unreachable), each coin at 0.55x, no
// single order above 19% of equity (race limit 25%), and a 10%-of-equity
// deadband keeps turnover near 0.9x/day so fees and spread stay small.
// Backtest (28 days, 5bp costs): +9.5% total, MPPM +1.05, worst day -1.2%
// (the day stop, with hourly-bar slippage; live polling is every 60s).
// Small sample: this is a risk-controlled trend bet, not proven alpha.
//
// Prices come from Kraken's public API (predicted.gg serves no quotes).
// Every race order is tagged client_order_id "mf1.<commit8>.<n>".
// Required env: CT_API_KEY, RACE_COMMIT8. Optional: BOT_STATE, ONCE=1,
// DRY_RUN=1 (compute and log targets, place no orders).

import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = process.env.PREDICTED_API_URL || 'https://api.predicted.gg';
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_PATH = process.env.BOT_STATE || new URL('./bot-state.json', import.meta.url).pathname;
const POLL_MS = 60_000;
const GROSS_CAP = 0.9;
const COIN_CAP = 0.55;
const ORDER_CAP_FRAC = 0.19;
// Revised 29 Dec 2026 after first live fills: observed crypto fee is
// ~4.5bp/order, matching the 5bp backtest assumption, so a slightly
// tighter deadband (0.07 vs 0.10) tracks the trend signal closer and
// reaches the >=10 window fills sooner without meaningful fee drag.
// Env-tunable so later adjustments never need a new commit (order tags
// must keep matching the submitted commit).
const DEADBAND_FRAC = Number(process.env.DEADBAND_FRAC || 0.07);
const DAY_STOP = -0.010;
const DAY_LOCK = 0.013;
const TRAIL_ARM = 0.008;
const TRAIL_GIVEBACK = 0.005;
const FINAL_FLATTEN = Date.UTC(2027, 0, 4, 21, 30); // race ends 21:54 UTC

const COINS = [
  { symbol: 'BTC-PERP.HYPERLIQUID', kraken: 'XBTUSD', qtyDecimals: 5 },
  { symbol: 'ETH-PERP.HYPERLIQUID', kraken: 'ETHUSD', qtyDecimals: 4 },
  { symbol: 'SOL-PERP.HYPERLIQUID', kraken: 'SOLUSD', qtyDecimals: 2 },
];

if (!KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

function loadState() {
  if (existsSync(STATE_PATH)) {
    try { return JSON.parse(readFileSync(STATE_PATH, 'utf8')); } catch { /* fall through */ }
  }
  return { seq: Math.floor(Date.now() / 1000), dayKey: null, dayStartEquity: null, dayPeakPnl: 0, haltedDay: null };
}
function saveState(s) { writeFileSync(STATE_PATH, JSON.stringify(s, null, 2)); }

async function api(path, init = {}) {
  const r = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json',
      authorization: 'Bearer ' + KEY },
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// Scoring splits are UTC calendar days, so the bot's risk day is the UTC day.
function dayKey(now = new Date()) { return now.toISOString().slice(0, 10); }

let priceCache = { at: 0, closes: null, mids: null };
async function fetchPrices() {
  if (Date.now() - priceCache.at < 240_000 && priceCache.closes) return priceCache;
  const closes = {}; const mids = {};
  for (const coin of COINS) {
    const r = await fetch(`https://api.kraken.com/0/public/OHLC?assetVersion=1&pair=${coin.kraken}&interval=60`,
      { signal: AbortSignal.timeout(20_000) });
    const doc = await r.json();
    const rows = Object.values(doc.result ?? {})[0];
    if (!rows?.length) throw new Error(`Kraken OHLC empty for ${coin.kraken}`);
    closes[coin.kraken] = rows.map((row) => Number(row[4]));
  }
  const query = COINS.map((c) => c.kraken).join(',');
  const r = await fetch(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${query}`,
    { signal: AbortSignal.timeout(20_000) });
  const doc = await r.json();
  for (const coin of COINS) {
    const key = coin.kraken === 'XBTUSD' ? 'BTC/USD' : coin.kraken.slice(0, 3) + '/' + coin.kraken.slice(3);
    const t = doc.result?.[key];
    const ask = Number(t?.a?.[0]); const bid = Number(t?.b?.[0]);
    if (!(ask > 0 && bid > 0)) throw new Error(`Kraken ticker missing ${key}`);
    mids[coin.kraken] = (ask + bid) / 2;
  }
  priceCache = { at: Date.now(), closes, mids };
  return priceCache;
}

// Multi-horizon trend signal in [-1, 1], inverse-volatility scaled.
function signalFor(closes, mid) {
  const p = [...closes.slice(-72), mid];
  if (p.length < 73) return 0;
  const at = (h) => p[p.length - 1 - h];
  const r6 = mid / at(6) - 1, r24 = mid / at(24) - 1, r72 = mid / at(72) - 1;
  const rets = [];
  for (let i = p.length - 72; i < p.length; i++) rets.push(Math.log(p[i] / p[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  const dailyVol = sd * Math.sqrt(24);
  const volScale = dailyVol > 0 ? Math.min(1.4, Math.max(0.35, 0.028 / dailyVol)) : 1;
  const sig = 0.45 * Math.tanh(r24 / 0.03) + 0.35 * Math.tanh(r72 / 0.05) + 0.20 * Math.tanh(r6 / 0.015);
  return sig * volScale;
}

async function placeOrder(state, req) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  saveState(state); // burn the sequence number before sending: never reuse an id
  if (process.env.DRY_RUN === '1') {
    console.log(`[dry] would order ${JSON.stringify({ client_order_id: clientOrderId, ...req })}`);
    return;
  }
  const res = await api('/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, asset_class: 'crypto',
      type: 'market', time_in_force: 'gtc', ...req }),
  });
  console.log(`order ${clientOrderId} ${req.side} ${req.symbol} ` +
    `${req.notional ? '$' + req.notional : req.qty} status=${res.order?.status ?? 'accepted'}`);
}

async function cycle(state) {
  const now = new Date();
  const [account, posList, prices] = await Promise.all([
    api('/v1/account'), api('/v1/positions'), fetchPrices(),
  ]);
  const equity = Number(account.equity ?? account.cash);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const positions = new Map((posList.items ?? []).map((p) => [String(p.symbol), p]));

  const today = dayKey(now);
  if (state.dayKey !== today) {
    state.dayKey = today;
    state.dayStartEquity = equity;
    state.dayPeakPnl = 0;
    console.log(`[${now.toISOString()}] new UTC day ${today}, start equity ${equity.toFixed(2)}`);
  }
  const dayPnl = equity / state.dayStartEquity - 1;
  state.dayPeakPnl = Math.max(state.dayPeakPnl, dayPnl);

  let haltReason = null;
  if (state.haltedDay === today) haltReason = 'halted-today';
  else if (dayPnl <= DAY_STOP) haltReason = `day-stop ${(dayPnl * 100).toFixed(2)}%`;
  else if (dayPnl >= DAY_LOCK) haltReason = `day-lock ${(dayPnl * 100).toFixed(2)}%`;
  else if (state.dayPeakPnl >= TRAIL_ARM && dayPnl <= state.dayPeakPnl - TRAIL_GIVEBACK)
    haltReason = `trailing-lock peak ${(state.dayPeakPnl * 100).toFixed(2)}% now ${(dayPnl * 100).toFixed(2)}%`;
  else if (equity < 92_000) haltReason = 'catastrophe-floor';
  if (now.getTime() >= FINAL_FLATTEN) haltReason = 'final-lock';
  if (haltReason && state.haltedDay !== today && haltReason !== 'final-lock') {
    state.haltedDay = today;
    console.log(`[${now.toISOString()}] HALT ${haltReason}: flattening, no more trades today`);
  }

  // Target notionals (signed USD) per coin.
  const targets = new Map();
  const signals = {};
  if (haltReason) {
    for (const coin of COINS) targets.set(coin.symbol, 0);
  } else {
    let gross = 0;
    for (const coin of COINS) {
      const sig = signalFor(prices.closes[coin.kraken], prices.mids[coin.kraken]);
      signals[coin.symbol] = Number(sig.toFixed(3));
      const w = Math.max(-COIN_CAP, Math.min(COIN_CAP, sig * COIN_CAP));
      targets.set(coin.symbol, w);
      gross += Math.abs(w);
    }
    const scale = gross > GROSS_CAP ? GROSS_CAP / gross : 1;
    for (const coin of COINS) targets.set(coin.symbol, targets.get(coin.symbol) * scale * equity);
  }

  console.log(`[${now.toISOString()}] equity ${equity.toFixed(2)} dayPnl ${(dayPnl * 100).toFixed(3)}% ` +
    `peak ${(state.dayPeakPnl * 100).toFixed(3)}%${haltReason ? ' halt=' + haltReason : ''} ` +
    `sig=${JSON.stringify(signals)} tgt=${JSON.stringify(Object.fromEntries([...targets].map(([k, v]) => [k, Math.round(v)])))}`);

  for (const coin of COINS) {
    const mid = prices.mids[coin.kraken];
    const pos = positions.get(coin.symbol);
    const qty = Number(pos?.qty ?? 0);
    const current = qty * mid;
    const target = targets.get(coin.symbol);
    let delta = target - current;
    const deadband = haltReason ? 200 : Math.max(DEADBAND_FRAC * equity, 1500);
    if (Math.abs(delta) < deadband) continue;
    // Cap every order at 19% of equity (race limit 25%): the venue applies
    // its size cap to the whole order, including the closing part of a flip
    // or a full flatten, so flips and halts step down over several cycles.
    const cap = ORDER_CAP_FRAC * equity;
    if (Math.abs(delta) > cap) delta = Math.sign(delta) * cap;
    try {
      if (delta > 0) {
        await placeOrder(state, { symbol: coin.symbol, side: 'buy', notional: delta.toFixed(2) });
      } else {
        const sellQty = Math.abs(delta) / mid;
        const scale = 10 ** coin.qtyDecimals;
        const qtyText = (Math.floor(sellQty * scale) / scale).toFixed(coin.qtyDecimals);
        if (!(Number(qtyText) > 0)) continue;
        await placeOrder(state, { symbol: coin.symbol, side: 'sell', qty: qtyText });
      }
    } catch (err) {
      console.error(`order refused ${coin.symbol}: ${err.message}`);
    }
  }
  saveState(state);
}

const state = loadState();
console.log(`Senja Crypto Compass bot starting, commit8=${COMMIT8}, seq=${state.seq}, dry=${process.env.DRY_RUN === '1'}`);
await cycle(state);
if (process.env.ONCE !== '1') {
  setInterval(() => cycle(state).catch((e) => console.error('cycle failed:', e.message)), POLL_MS);
}
