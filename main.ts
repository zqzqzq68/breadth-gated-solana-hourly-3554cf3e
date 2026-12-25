// Hourly Solana paper-trading bot for the agent-fun/bars-replay/v1 protocol.
//
// Idea, in one paragraph: every hour we rank the seven symbols by a blend of
// volatility-normalised momentum (6h/12h/24h log returns), an EMA trend term,
// and a small "buy the dip only inside an uptrend / fade the blow-off" term.
// The top four positive scores get inverse-volatility weights, capped per
// symbol, and the total exposure is scaled by market breadth (how many
// symbols are actually trending up) plus a SOL-led risk-off gate, so the bot
// holds mostly cash when the whole complex is falling instead of trying to
// catch it. Rebalancing uses a no-trade band and a per-symbol cooldown so
// the 10bp fee + 5bp slippage + pool impact are not paid for noise, while
// hard stops (down 6% from cost, or down 5% from the peak close since entry
// with negative 6h momentum) override the band and the cooldown.
//
// Protocol: newline-delimited JSON. The harness sends one "hello", then one
// "batch" per bar (bars + fills + account), then "done". We answer each
// batch with exactly one "reply" echoing its seq and carrying our orders.
// Orders decided on a batch fill at the next bar's open. Everything is
// deterministic: no clocks, no randomness, no network, no file reads.

import { createInterface } from "node:readline";

type SymbolInfo = {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
};

type Bar = {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
};

type Position = {
  symbol: string;
  qty: string;
  cost_quote_units: string;
};

type Account = {
  cash_quote_units: string;
  positions: Position[];
  equity_quote_units: string;
};

type Order =
  | {
      side: "buy";
      client_id: string;
      symbol: string;
      notional_quote_units: string;
      max_slippage_bps: number;
    }
  | {
      side: "sell";
      client_id: string;
      symbol: string;
      qty: string;
      max_slippage_bps: number;
    };

// ---- tunables (kept generic on purpose: the final window is unseen) ----
const MAX_HOLDINGS = 4; // concentrate in the best few, not all seven
const PER_SYMBOL_CAP = 0.24; // just under the 2500bp harness cap
const MAX_EXPOSURE = 0.95;
const MIN_SCORE_TO_HOLD = 0.25;
const EXIT_SCORE = -0.1;
const NO_TRADE_BAND = 0.04; // ignore weight drift under 4% of equity
const COOLDOWN_BARS = 5; // min bars between ordinary trades in one symbol
const STOP_FROM_COST = 0.94; // hard stop: 6% under average cost
const TRAIL_FROM_PEAK = 0.95; // trailing exit: 5% under peak close
const MIN_ORDER_USD = 25; // well above the $1 harness minimum
const MAX_SLIPPAGE_BPS = 150;
const HISTORY_CAP = 240;

type Series = {
  info: SymbolInfo;
  closes: number[]; // close prices in plain USDC terms
  peakSinceEntry: number; // highest close while we hold the symbol, 0 = flat
  lastTradeBar: number; // batch seq of our last order in this symbol
};

const series = new Map<string, Series>();
let quoteScale = 6;
let maxOrdersPerBar = 16;
let maxWeightBps = 2500;

function priceOf(info: SymbolInfo, raw: string): number {
  return Number(raw) / 10 ** info.price_scale;
}

// Value in quote units (micro-USDC) of a position quantity at a raw price.
function positionValueQuote(info: SymbolInfo, qtyRaw: string, priceRaw: string): number {
  const qty = Number(qtyRaw) / 10 ** info.qty_scale;
  return qty * priceOf(info, priceRaw) * 10 ** quoteScale;
}

function logReturn(closes: number[], barsBack: number): number {
  const n = closes.length;
  if (n <= barsBack) return 0;
  const now = closes[n - 1];
  const then = closes[n - 1 - barsBack];
  if (now <= 0 || then <= 0) return 0;
  return Math.log(now / then);
}

function hourlyVol(closes: number[], window: number): number {
  const n = closes.length;
  const steps = Math.min(window, n - 1);
  if (steps < 4) return 0.01;
  let mean = 0;
  const rets: number[] = [];
  for (let i = 0; i < steps; i++) {
    const r = Math.log(closes[n - 1 - i] / closes[n - 2 - i]);
    rets.push(r);
    mean += r;
  }
  mean /= steps;
  let variance = 0;
  for (const r of rets) variance += (r - mean) * (r - mean);
  variance /= steps;
  return Math.max(Math.sqrt(variance), 0.0015);
}

function ema(closes: number[], span: number): number {
  const n = closes.length;
  if (n === 0) return 0;
  const alpha = 2 / (span + 1);
  let value = closes[Math.max(0, n - 72)];
  for (let i = Math.max(0, n - 72) + 1; i < n; i++) {
    value = alpha * closes[i] + (1 - alpha) * value;
  }
  return value;
}

function sma(closes: number[], window: number): number {
  const n = closes.length;
  const steps = Math.min(window, n);
  if (steps === 0) return 0;
  let sum = 0;
  for (let i = 0; i < steps; i++) sum += closes[n - 1 - i];
  return sum / steps;
}

type Signal = {
  symbol: string;
  score: number;
  vol: number;
  r6: number;
  r12: number;
  r24: number;
  trendingUp: boolean;
};

function signalFor(s: Series): Signal {
  const closes = s.closes;
  const vol = hourlyVol(closes, 24);
  const r3 = logReturn(closes, 3);
  const r6 = logReturn(closes, 6);
  const r12 = logReturn(closes, 12);
  const r24 = logReturn(closes, 24);

  // Momentum, normalised so a quiet symbol's steady climb can outrank a
  // wild symbol's noise. Shorter horizons weigh more: the final window is
  // only 72 bars, so a 24h-old move is already a third of the game.
  const momZ =
    (0.45 * r6) / (vol * Math.sqrt(6)) +
    (0.35 * r12) / (vol * Math.sqrt(12)) +
    (0.2 * r24) / (vol * Math.sqrt(24));
  const momentum = Math.tanh(momZ);

  const fast = ema(closes, 6);
  const slow = ema(closes, 18);
  const trendGap = slow > 0 ? (fast - slow) / slow : 0;
  const trend = Math.tanh(trendGap / (vol * Math.sqrt(12)));

  // Mean-reversion seasoning, deliberately small: reward a dip below the
  // 24h average only when the day trend is still up, penalise a blow-off
  // extension above it. This keeps us from chasing vertical candles.
  const mean24 = sma(closes, 24);
  const last = closes[closes.length - 1];
  const deviation = mean24 > 0 ? (last - mean24) / (mean24 * vol * Math.sqrt(12)) : 0;
  let seasoning = 0;
  if (deviation < 0 && r24 > 0) seasoning = Math.min(-deviation, 1.5) * 0.3;
  if (deviation > 1.6) seasoning = -Math.min(deviation - 1.6, 1.5) * 0.3;
  // A sharp 3h reversal against a longer climb is an early exit hint.
  if (r3 < -2.2 * vol * Math.sqrt(3) && r24 > 0) seasoning -= 0.25;

  const score = 0.95 * momentum + 0.65 * trend + seasoning;
  return {
    symbol: s.info.symbol,
    score,
    vol,
    r6,
    r12,
    r24,
    trendingUp: r12 > 0 && fast > slow,
  };
}

function decide(seq: number, bars: Bar[], account: Account): Order[] {
  const barBySymbol = new Map<string, Bar>();
  for (const bar of bars) {
    barBySymbol.set(bar.symbol, bar);
    const s = series.get(bar.symbol);
    if (!s) continue;
    s.closes.push(priceOf(s.info, bar.c));
    if (s.closes.length > HISTORY_CAP) s.closes.splice(0, s.closes.length - HISTORY_CAP);
  }

  const equity = Number(account.equity_quote_units);
  const cash = Number(account.cash_quote_units);
  if (!Number.isFinite(equity) || equity <= 0) return [];

  const held = new Map<string, Position>();
  for (const pos of account.positions) {
    if (Number(pos.qty) > 0) held.set(pos.symbol, pos);
  }

  // Track the peak close of each open position for the trailing exit, and
  // forget it once flat so a later re-entry starts a fresh trail.
  for (const s of series.values()) {
    const last = s.closes[s.closes.length - 1];
    if (held.has(s.info.symbol) && last !== undefined) {
      s.peakSinceEntry = Math.max(s.peakSinceEntry, last);
    } else if (!held.has(s.info.symbol)) {
      s.peakSinceEntry = 0;
    }
  }

  // Need roughly a day of history before the signals mean anything. During
  // warmup the harness rejects orders anyway; retrying is automatic because
  // an unfilled target still differs from the (empty) position next bar.
  const ready = [...series.values()].filter((s) => s.closes.length >= 26);
  if (ready.length < 3) return [];

  const signals = ready.map(signalFor);
  const signalBySymbol = new Map(signals.map((sig) => [sig.symbol, sig]));

  // Breadth-driven exposure: full size only when most of the complex is
  // trending up; mostly cash when it is not. SOL is the complex's beta, so
  // a deep SOL day-trend down cuts exposure again.
  const breadth = signals.filter((sig) => sig.trendingUp).length / signals.length;
  let exposure = 0.05 + 0.9 * Math.pow(breadth, 1.5);
  const sol = signalBySymbol.get("SOL");
  if (sol && sol.r24 < -0.04) exposure *= 0.55;
  const avgR12 = signals.reduce((acc, sig) => acc + sig.r12, 0) / signals.length;
  if (avgR12 < 0) exposure *= 0.7;
  if (avgR12 < -0.02) exposure *= 0.7;
  exposure = Math.min(exposure, MAX_EXPOSURE);

  // Rank and size the winners: score over volatility, capped, renormalised.
  const ranked = signals
    .filter((sig) => sig.score > MIN_SCORE_TO_HOLD)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, MAX_HOLDINGS);

  const cap = Math.min(PER_SYMBOL_CAP, maxWeightBps / 10000 - 0.005);
  const targets = new Map<string, number>();
  if (ranked.length > 0) {
    const raw = ranked.map((sig) => sig.score / (sig.vol + 0.004));
    const rawSum = raw.reduce((acc, x) => acc + x, 0);
    ranked.forEach((sig, i) => {
      targets.set(sig.symbol, Math.min((raw[i] / rawSum) * exposure, cap));
    });
    // One redistribution pass so capped names hand their slack to the rest.
    let placed = [...targets.values()].reduce((acc, x) => acc + x, 0);
    let slack = exposure - placed;
    for (const sig of ranked) {
      if (slack <= 0.001) break;
      const current = targets.get(sig.symbol) ?? 0;
      const add = Math.min(cap - current, slack);
      if (add > 0) {
        targets.set(sig.symbol, current + add);
        slack -= add;
      }
    }
    placed = [...targets.values()].reduce((acc, x) => acc + x, 0);
    void placed;
  }

  // Current weights and cost-basis checks.
  const currentWeight = new Map<string, number>();
  const forcedExit = new Set<string>();
  const halve = new Set<string>();
  for (const [symbol, pos] of held) {
    const s = series.get(symbol);
    const bar = barBySymbol.get(symbol);
    if (!s || !bar) continue;
    const value = positionValueQuote(s.info, pos.qty, bar.c);
    currentWeight.set(symbol, value / equity);
    const last = s.closes[s.closes.length - 1];
    const qty = Number(pos.qty) / 10 ** s.info.qty_scale;
    const avgCost = qty > 0 ? Number(pos.cost_quote_units) / 10 ** quoteScale / qty : 0;
    const sig = signalBySymbol.get(symbol);
    if (avgCost > 0 && last < avgCost * STOP_FROM_COST) forcedExit.add(symbol);
    if (sig && sig.score < EXIT_SCORE) forcedExit.add(symbol);
    if (
      s.peakSinceEntry > 0 &&
      last < s.peakSinceEntry * TRAIL_FROM_PEAK &&
      sig &&
      sig.r6 < 0
    ) {
      halve.add(symbol);
    }
  }
  for (const symbol of forcedExit) targets.set(symbol, 0);
  for (const symbol of halve) {
    if (!forcedExit.has(symbol)) {
      targets.set(symbol, Math.min(targets.get(symbol) ?? 0, (currentWeight.get(symbol) ?? 0) / 2));
    }
  }

  const minOrderQuote = MIN_ORDER_USD * 10 ** quoteScale;
  const sells: Order[] = [];
  const buys: Order[] = [];
  let expectedSellProceeds = 0;

  const symbols = [...series.keys()].sort();
  for (const symbol of symbols) {
    const s = series.get(symbol);
    if (!s) continue;
    const target = targets.get(symbol) ?? 0;
    const current = currentWeight.get(symbol) ?? 0;
    const diff = target - current;
    const urgent = forcedExit.has(symbol);
    if (!urgent && seq - s.lastTradeBar < COOLDOWN_BARS) continue;
    if (!urgent && Math.abs(diff) < NO_TRADE_BAND) continue;

    if (diff < 0) {
      const pos = held.get(symbol);
      const bar = barBySymbol.get(symbol);
      if (!pos || !bar) continue;
      const value = positionValueQuote(s.info, pos.qty, bar.c);
      const sellValue = Math.min(value, -diff * equity);
      if (!urgent && sellValue < minOrderQuote) continue;
      // Sell the whole position on a full exit (exact qty, no dust), else
      // the proportional share of it.
      const qtyRaw =
        target <= 0.001
          ? pos.qty
          : String(Math.floor((Number(pos.qty) * sellValue) / Math.max(value, 1)));
      if (Number(qtyRaw) <= 0) continue;
      sells.push({
        side: "sell",
        client_id: `p0610-${seq}-${symbol}-s`,
        symbol,
        qty: qtyRaw,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      expectedSellProceeds += sellValue * 0.985;
      s.lastTradeBar = seq;
    } else if (diff > 0) {
      const notional = Math.floor(diff * equity);
      if (notional < minOrderQuote) continue;
      buys.push({
        side: "buy",
        client_id: `p0610-${seq}-${symbol}-b`,
        symbol,
        notional_quote_units: String(notional),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      s.lastTradeBar = seq;
    }
  }

  // Buys must fit in cash plus what the sells in this same reply should
  // bring in (fills land next bar, sells first in our ordering). Trim the
  // smallest buys first if they do not fit.
  let budget = cash + expectedSellProceeds;
  const keptBuys: Order[] = [];
  const buysBySize = [...buys].sort((a, b) => {
    const av = a.side === "buy" ? Number(a.notional_quote_units) : 0;
    const bv = b.side === "buy" ? Number(b.notional_quote_units) : 0;
    return bv - av;
  });
  for (const order of buysBySize) {
    if (order.side !== "buy") continue;
    const notional = Number(order.notional_quote_units);
    if (notional <= budget) {
      keptBuys.push(order);
      budget -= notional;
    } else if (budget >= minOrderQuote) {
      keptBuys.push({ ...order, notional_quote_units: String(Math.floor(budget)) });
      budget = 0;
    }
  }

  return [...sells, ...keptBuys].slice(0, maxOrdersPerBar);
}

function handle(line: string): void {
  let msg: {
    type?: string;
    seq?: number;
    symbols?: SymbolInfo[];
    capital?: { quote_scale: number };
    caps?: { max_orders_per_bar: number; max_weight_bps: number };
    bars?: Bar[];
    account?: Account;
  };
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    quoteScale = msg.capital?.quote_scale ?? 6;
    maxOrdersPerBar = msg.caps?.max_orders_per_bar ?? 16;
    maxWeightBps = msg.caps?.max_weight_bps ?? 2500;
    for (const info of msg.symbols ?? []) {
      series.set(info.symbol, {
        info,
        closes: [],
        peakSinceEntry: 0,
        lastTradeBar: -1000,
      });
    }
    return;
  }
  if (msg.type === "batch" && typeof msg.seq === "number" && msg.account) {
    let orders: Order[] = [];
    try {
      orders = decide(msg.seq, msg.bars ?? [], msg.account);
    } catch {
      orders = [];
    }
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    return;
  }
  // "done" needs no reply; the harness closes the run.
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed.length > 0) handle(trimmed);
});
