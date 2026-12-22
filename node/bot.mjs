// node/bot.mjs - predicted.gg crypto race paper bot
//
// STRATEGY (deterministic, no discretion):
//   Market regime: EMA12/EMA48 computed from Coinbase 5m close candles
//   (api.exchange.coinbase.com, newest-first). spread = (ema12-ema48)/ema48.
//   Entry: when |spread| > 0.15% and cooldown is not active, open (or add to)
//   a trend position in the spread direction, up to 3 tranches each capped at
//   12% of account equity per symbol (notional: min $100, max $1200; GTC
//   market, client_order_id = mf1.<COMMIT8>.<n> with a persisted counter).
//   Both directions are attempted; if a short is rejected by the venue the
//   symbol flips to a short-only-disabled (long-only) latch persisted in state.
//   Exits: stop at -1.4% from entry average; trailing stop arms at +1% and
//   allows 0.5% giveback from the best price; exit on EMA signal flip.
//   After a stop-out, 30m cooldown per symbol. Hard flatten of all open
//   race positions 15m before RACE_END_ISO.
//   Fill floor: if a market order is "accepted" (not filled) and there is
//   less than 6h left before the deadline, place a follow-up partial
//   open/close (250 USD notion for BTC) on every poll for that symbol while
//   the position is unresolved, to work toward a fill near the deadline.
//   DRY_RUN=1 disables all POST /v1/orders. State is persisted to STATE_FILE
//   after every order attempt so restarts resume counters and latches.

import { readFile, writeFile, mkdir } from "fs/promises";
import { dirname, resolve } from "path";
import { setTimeout as sleep } from "timers/promises";
import process from "process";

// ------------------------------ config ----------------------------------

const CT_API_KEY = process.env.CT_API_KEY;
const RACE_COMMIT8 = process.env.RACE_COMMIT8;

if (!CT_API_KEY || CT_API_KEY.trim() === "") {
  console.error("Missing required env CT_API_KEY");
  process.exit(1);
}
if (!RACE_COMMIT8 || !/^[0-9a-fA-F]{8}$/.test(RACE_COMMIT8)) {
  console.error("Missing/invalid required env RACE_COMMIT8 (exactly 8 hex chars)");
  process.exit(1);
}

let POLL_SEC = parseInt(process.env.POLL_SEC ?? "60", 10);
if (Number.isNaN(POLL_SEC)) POLL_SEC = 60;
if (POLL_SEC < 30) {
  console.error(`POLL_SEC ${POLL_SEC} below minimum 30, clamping to 30`);
  POLL_SEC = 30;
}
const STATE_FILE = resolve(process.env.STATE_FILE || "state.json");
const DRY_RUN = process.env.DRY_RUN === "1";
const ONCE = process.env.ONCE === "1";
const DEADLINE = new Date(process.env.RACE_END_ISO || "2026-12-22T21:15:00Z");
if (Number.isNaN(DEADLINE.getTime())) {
  console.error(`Invalid RACE_END_ISO: ${process.env.RACE_END_ISO}`);
  process.exit(1);
}

const SYMBOLS = ["BTC-USD", "ETH-USD", "SOL-USD"];
const PREDICTED_API = "https://api.predicted.gg/v1";
const COINBASE_API = "https://api.exchange.coinbase.com";

const MIN_NOTIONAL = 100; // USD
const MAX_NOTIONAL = 1200; // USD
const MAX_TRADES = 3; // tranches per symbol per episode
const LEVERAGE_TARGET_PCT = 0.12; // 12% of equity per symbol
const SPREAD_THRESHOLD_PCT = 0.0015; // 0.15%
const STOP_PCT = -0.014; // -1.4%
const TRAIL_ARM_PCT = 0.01; // arm at +1%
const TRAIL_GIVEBACK_PCT = 0.005; // giveback 0.5%
const COOLDOWN_MS = 30 * 60 * 1000; // 30m after a stop-out
const FLATTEN_BEFORE_MS = 15 * 60 * 1000; // hard close 15m before deadline
const FILL_FLOOR_WINDOW_MS = 6 * 60 * 60 * 1000; // fill-floor window
const FILL_FLOOR_NOTIONAL = 250; // USD per fill-floor poke (BTC)
const FILL_FLOOR_SYMBOL = "BTC-USD";
const FILL_FLOOR_MAX_ACCEPTED = 12; // max accepted orders for fill-floor pokes

// ------------------------------ helpers ---------------------------------

function log(level, msg, extra) {
  const line = {
    ts: new Date().toISOString(),
    level,
    msg,
    ...(extra !== undefined ? { data: extra } : {}),
  };
  console.log(JSON.stringify(line));
}

async function api(path, opts = {}) {
  const headers = {
    Authorization: `Bearer ${CT_API_KEY}`,
    Accept: "application/json",
    ...(opts.body ? { "Content-Type": "application/json" } : {}),
    ...(opts.headers || {}),
  };
  const resp = await fetch(`${PREDICTED_API}${path}`, {
    method: opts.method || "GET",
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await resp.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON body */
  }
  if (!resp.ok) {
    const err = new Error(`predicted.gg ${opts.method || "GET"} ${path} -> ${resp.status}: ${text.slice(0, 300)}`);
    err.status = resp.status;
    err.body = data;
    throw err;
  }
  return data;
}

function ema(values, period) {
  if (values.length === 0) return 0;
  const k = 2 / (period + 1);
  let emaVal = values[0];
  for (let i = 1; i < values.length; i++) {
    emaVal = values[i] * k + emaVal * (1 - k);
  }
  return emaVal;
}

// candles: [[time, low, high, open, close, volume], ...] newest-first
function computeSignal(candles) {
  if (!Array.isArray(candles) || candles.length < 48) return null;
  const closes = candles.map((c) => Number(c[4]));
  const window = closes.slice(0, 48); // oldest->newest
  const ema12 = ema(window, 12);
  const ema48 = ema(window, 48);
  if (ema48 <= 0) return null;
  const spread = (ema12 - ema48) / ema48;
  return {
    ema12,
    ema48,
    spread,
    price: closes[closes.length - 1],
    dir: spread > 0 ? "buy" : "sell",
  };
}

// ------------------------------ state -----------------------------------

function freshSymState() {
  return {
    trades: 0, // completed open tranches this episode
    shortOnly: false, // latched: shorts rejected, long-only
    stopAvg: 0, // avg entry price of open position (0 = flat)
    stopQty: 0,
    stopSide: null,
    openSince: 0,
    peak: 0, // peak price since open (for trail)
    trailArmed: false,
    cooldownUntil: 0,
    fillFloorActive: false, // fill-floor poke loop active
  };
}

async function loadState() {
  try {
    const raw = await readFile(STATE_FILE, "utf-8");
    const s = JSON.parse(raw);
    s.counter = Math.max(0, parseInt(s.counter ?? 0, 10));
    s.accepted = Math.max(0, parseInt(s.accepted ?? 0, 10));
    s.symbols = s.symbols || {};
    for (const sym of SYMBOLS) {
      s.symbols[sym] = { ...freshSymState(), ...s.symbols[sym] };
    }
    return s;
  } catch (err) {
    if (err.code === "ENOENT") {
      return {
        counter: 0,
        accepted: 0,
        startedAt: new Date().toISOString(),
        round: RACE_COMMIT8,
        symbols: Object.fromEntries(SYMBOLS.map((s) => [s, freshSymState()])),
      };
    }
    log("error", "state unreadable, starting fresh", { err: String(err) });
    return {
      counter: 0,
      accepted: 0,
      startedAt: new Date().toISOString(),
      round: RACE_COMMIT8,
      symbols: Object.fromEntries(SYMBOLS.map((s) => [s, freshSymState()])),
    };
  }
}

let _saveTimer = null;
async function saveState(state) {
  await mkdir(dirname(STATE_FILE), { recursive: true });
  await writeFile(STATE_FILE, JSON.stringify(state, null, 2), { encoding: "utf-8" });
}

function nextOrderId(state) {
  state.counter += 1;
  return `mf1.${RACE_COMMIT8}.${state.counter}`;
}

// ------------------------------ orders ----------------------------------

function clampNotional(n) {
  return Math.min(MAX_NOTIONAL, Math.max(MIN_NOTIONAL, n));
}

async function getAccountEquity() {
  try {
    const acc = await api("/account");
    // API returns {cash, domains:[{domain, domain_equity},...]} - no top equity field
    const cryptoPerp = acc?.domains?.find(d => d.domain === "crypto_perp");
    const equity = cryptoPerp?.domain_equity ?? acc?.cash ?? 0;
    return Number(equity);
  } catch (err) {
    log("warn", "failed to fetch account equity", { err: String(err) });
    return 0;
  }
}

async function placeOrder(sym, side, notional, clientOrderId, state) {
  const body = {
    client_order_id: clientOrderId,
    symbol: sym,
    asset_class: "crypto",
    side,
    type: "market",
    time_in_force: "gtc",
    notional: String(clampNotional(notional)),
  };
  if (DRY_RUN) {
    log("info", "DRY_RUN order", { ...body });
    state.accepted += 1;
    await saveState(state);
    return { status: "dry_run", ...body };
  }
  try {
    const res = await api("/orders", { method: "POST", body });
    log("info", "order placed", { clientOrderId, status: res?.status, side, notional });
    if (res?.status === "accepted" || res?.status === "filled" || res?.status === "pending") {
      state.accepted += 1;
      await saveState(state);
    }
    return res;
  } catch (err) {
    log("error", "order failed", { clientOrderId, err: String(err), body });
    throw err;
  }
}

async function getOrderStatus(clientOrderId) {
  try {
    const res = await api(`/orders/${clientOrderId}`);
    return res;
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

async function getOpenPositions(sym) {
  try {
    const data = await api("/positions");
    // API returns {items:[{symbol,qty,avg_entry_price,mark_price}]}
    const pos = data?.items?.find(p => p.symbol === sym);
    if (!pos) return { qty: "0", side: "flat", avg_entry_price: "0" };
    const qty = Number(pos.qty ?? 0);
    return {
      qty: String(qty),
      side: qty > 0 ? "buy" : qty < 0 ? "sell" : "flat",
      avg_entry_price: String(pos.avg_entry_price ?? 0),
    };
  } catch (err) {
    if (err.status === 404) return { qty: "0", side: "flat", avg_entry_price: "0" };
    throw err;
  }
}

async function closePosition(sym, clientOrderId, state) {
  // Fetch position to get qty and side
  const pos = await getOpenPositions(sym);
  const posQty = Number(pos?.qty ?? 0);
  const posSide = pos?.side ?? "flat";
  if (posQty === 0) {
    log("warn", "closePosition called but flat", { sym });
    return { status: "no_position" };
  }
  // Opposite side of position, qty as 6dp string
  const closeSide = posSide === "buy" ? "sell" : "buy";
  const closeQty = Math.abs(posQty).toFixed(6);
  const body = {
    client_order_id: clientOrderId,
    symbol: sym,
    asset_class: "crypto",
    side: closeSide,
    type: "market",
    time_in_force: "gtc",
    qty: closeQty,
  };
  if (DRY_RUN) {
    log("info", "DRY_RUN close", { ...body });
    state.accepted += 1;
    await saveState(state);
    return { status: "dry_run", ...body };
  }
  try {
    const res = await api("/orders", { method: "POST", body });
    log("info", "close order placed", { clientOrderId, status: res?.status });
    if (res?.status === "accepted" || res?.status === "filled" || res?.status === "pending") {
      state.accepted += 1;
      await saveState(state);
    }
    return res;
  } catch (err) {
    log("error", "close failed", { clientOrderId, err: String(err) });
    throw err;
  }
}

// ------------------------------ candle fetch ----------------------------

async function fetchCandles(sym) {
  const url = `${COINBASE_API}/products/${sym}/candles?granularity=300`;
  try {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`coinbase ${resp.status}`);
    const data = await resp.json();
    // coinbase returns [time, low, high, open, close, volume] oldest-first
    // we need newest-first for computeSignal
    return data.reverse();
  } catch (err) {
    log("warn", "candle fetch failed", { sym, err: String(err) });
    return null;
  }
}

// ------------------------------ core logic ------------------------------

function updateTrailingStop(symState, price) {
  if (symState.stopQty <= 0) return;
  if (symState.stopSide === "buy") {
    if (price > symState.peak) symState.peak = price;
    if (!symState.trailArmed && price >= symState.stopAvg * (1 + TRAIL_ARM_PCT)) {
      symState.trailArmed = true;
    }
    if (symState.trailArmed && price <= symState.peak * (1 - TRAIL_GIVEBACK_PCT)) {
      return "trail";
    }
  } else if (symState.stopSide === "sell") {
    if (price < symState.peak || symState.peak === 0) symState.peak = price;
    if (!symState.trailArmed && price <= symState.stopAvg * (1 - TRAIL_ARM_PCT)) {
      symState.trailArmed = true;
    }
    if (symState.trailArmed && price >= symState.peak * (1 + TRAIL_GIVEBACK_PCT)) {
      return "trail";
    }
  }
  return null;
}

function checkStopLoss(symState, price) {
  if (symState.stopQty <= 0) return false;
  if (symState.stopSide === "buy") {
    const pnl = (price - symState.stopAvg) / symState.stopAvg;
    return pnl <= STOP_PCT;
  } else {
    const pnl = (symState.stopAvg - price) / symState.stopAvg;
    return pnl <= STOP_PCT;
  }
}

function shouldFlatten(now) {
  return now > DEADLINE.getTime() - FLATTEN_BEFORE_MS;
}

function inFillFloorWindow(now) {
  return now > DEADLINE.getTime() - FILL_FLOOR_WINDOW_MS;
}

async function handleFillFloor(sym, state, now, clientOrderId, side, notional) {
  const symState = state.symbols[sym];
  if (sym !== FILL_FLOOR_SYMBOL) return;
  if (!inFillFloorWindow(now)) return;
  if (!symState.fillFloorActive) return;

  // Poke with partial notional every poll
  const pokeNotional = Math.min(FILL_FLOOR_NOTIONAL, notional);
  const newId = nextOrderId(state);
  try {
    await placeOrder(sym, side, pokeNotional, newId, state);
    await saveState(state);
  } catch (err) {
    log("warn", "fill floor poke failed", { sym, err: String(err) });
  }
}

async function processSymbol(sym, state, equity, now) {
  const symState = state.symbols[sym];

  // Check cooldown
  if (now < symState.cooldownUntil) return;

  // Check flatten window
  if (shouldFlatten(now)) {
    if (symState.stopQty > 0) {
      const cid = nextOrderId(state);
      await closePosition(sym, cid, state);
      log("info", "hard flatten", { sym, clientOrderId: cid });
      symState.stopQty = 0;
      symState.stopAvg = 0;
      symState.stopSide = null;
      symState.trailArmed = false;
      symState.peak = 0;
      symState.fillFloorActive = false;
      await saveState(state);
    }
    return;
  }

  // Fetch candles and compute signal
  const candles = await fetchCandles(sym);
  if (!candles) return;
  const signal = computeSignal(candles);
  if (!signal) return;

  // Get current position
  const pos = await getOpenPositions(sym);
  const posQty = Number(pos?.qty ?? 0);
  const posSide = pos?.side ?? "flat";
  const posAvg = Number(pos?.avg_entry_price ?? 0);

  // Log per-symbol spread/dir/qty each tick
  log("info", "tick", { sym, spread: signal.spread, dir: signal.dir, price: signal.price, qty: posQty, side: posSide });

  // Sync local state with venue
  if (posQty > 0) {
    if (symState.stopQty === 0) {
      symState.stopQty = posQty;
      symState.stopAvg = posAvg;
      symState.stopSide = posSide;
      symState.openSince = symState.openSince || now;
      symState.peak = posAvg;
      symState.trailArmed = false;
    }
  } else {
    // Flat - reset episode if we were in one
    if (symState.stopQty > 0) {
      symState.trades = 0;
      symState.stopQty = 0;
      symState.stopAvg = 0;
      symState.stopSide = null;
      symState.openSince = 0;
      symState.peak = 0;
      symState.trailArmed = false;
      symState.fillFloorActive = false;
    }
  }

  // If we have a position, check exits
  if (symState.stopQty > 0 && posQty > 0) {
    const price = signal.price;

    // Check stop loss
    if (checkStopLoss(symState, price)) {
      const cid = nextOrderId(state);
      await closePosition(sym, cid, state);
      log("info", "stop loss exit", { sym, clientOrderId: cid, price, avg: symState.stopAvg });
      symState.cooldownUntil = now + COOLDOWN_MS;
      symState.trades = 0;
      symState.stopQty = 0;
      symState.stopAvg = 0;
      symState.stopSide = null;
      symState.trailArmed = false;
      symState.peak = 0;
      symState.fillFloorActive = false;
      await saveState(state);
      return;
    }

    // Check trailing stop
    const trailExit = updateTrailingStop(symState, price);
    if (trailExit === "trail") {
      const cid = nextOrderId(state);
      await closePosition(sym, cid, state);
      log("info", "trailing stop exit", { sym, clientOrderId: cid, price, peak: symState.peak });
      symState.trades = 0;
      symState.stopQty = 0;
      symState.stopAvg = 0;
      symState.stopSide = null;
      symState.trailArmed = false;
      symState.peak = 0;
      symState.fillFloorActive = false;
      await saveState(state);
      return;
    }

    // Check EMA flip
    const currentDir = signal.dir;
    if ((symState.stopSide === "buy" && currentDir === "sell") ||
        (symState.stopSide === "sell" && currentDir === "buy")) {
      const cid = nextOrderId(state);
      await closePosition(sym, cid, state);
      log("info", "EMA flip exit", { sym, clientOrderId: cid, oldDir: symState.stopSide, newDir: currentDir });
      symState.trades = 0;
      symState.stopQty = 0;
      symState.stopAvg = 0;
      symState.stopSide = null;
      symState.trailArmed = false;
      symState.peak = 0;
      symState.fillFloorActive = false;
      await saveState(state);
      return;
    }

    return; // Position held, no entry logic
  }

  // No position - check entry
  const spreadAbs = Math.abs(signal.spread);
  if (spreadAbs <= SPREAD_THRESHOLD_PCT) return;

  const dir = signal.dir;
  if (dir === "sell" && symState.shortOnly) return; // short latch active

  // Max tranches check
  if (symState.trades >= MAX_TRADES) return;

  // Calculate notional: 12% of equity, clamped
  const targetNotional = equity * LEVERAGE_TARGET_PCT;
  const notional = clampNotional(targetNotional);

  // Place order
  const cid = nextOrderId(state);
  try {
    const res = await placeOrder(sym, dir, notional, cid, state);
    await saveState(state);

    // Check if short was rejected
    if (dir === "sell" && res?.status === "rejected") {
      log("warn", "short rejected, latching long-only", { sym });
      symState.shortOnly = true;
      await saveState(state);
      return;
    }

    // Track fill floor if accepted but not filled
    if (res?.status === "accepted") {
      symState.fillFloorActive = true;
      // Start fill floor pokes on next cycle
      await handleFillFloor(sym, state, now, cid, dir, notional);
    }

    // Update trade count on successful placement (assume fill eventually)
    symState.trades += 1;
    await saveState(state);
  } catch (err) {
    log("error", "entry order error", { sym, err: String(err) });
  }
}

async function fillFloorMainLoop(state, equity, now) {
  // Independent fill floor: if <6h to deadline, not flatten window, state.accepted<12
  // place one 250 USD BTC-USD buy open per poll (or sell close qty if long position value>300)
  if (!inFillFloorWindow(now)) return;
  if (shouldFlatten(now)) return;
  if (state.accepted >= FILL_FLOOR_MAX_ACCEPTED) return;

  const sym = FILL_FLOOR_SYMBOL;
  const pos = await getOpenPositions(sym);
  const posQty = Number(pos?.qty ?? 0);
  const posSide = pos?.side ?? "flat";
  const posAvg = Number(pos?.avg_entry_price ?? 0);

  // If long position value > 300, sell close qty
  const positionValue = posQty * posAvg;
  if (posQty > 0 && posSide === "buy" && positionValue > 300) {
    const cid = nextOrderId(state);
    await closePosition(sym, cid, state);
    log("info", "fill-floor close long >300", { sym, clientOrderId: cid, qty: posQty, value: positionValue });
    return;
  }

  // Otherwise place 250 USD buy open
  const cid = nextOrderId(state);
  await placeOrder(sym, "buy", FILL_FLOOR_NOTIONAL, cid, state);
  log("info", "fill-floor open buy", { sym, clientOrderId: cid, notional: FILL_FLOOR_NOTIONAL });
}

async function mainLoop() {
  const state = await loadState();
  log("info", "bot started", { commit: RACE_COMMIT8, dryRun: DRY_RUN, deadline: DEADLINE.toISOString() });

  while (true) {
    const now = Date.now();

    // Check if race ended
    if (now >= DEADLINE.getTime()) {
      log("info", "deadline reached, exiting");
      break;
    }

    const equity = await getAccountEquity();
    if (equity <= 0) {
      log("warn", "equity unavailable, skipping cycle");
    } else {
      for (const sym of SYMBOLS) {
        try {
          await processSymbol(sym, state, equity, now);
        } catch (err) {
          log("error", "symbol processing error", { sym, err: String(err) });
        }
      }

      // Independent fill floor in mainLoop
      try {
        await fillFloorMainLoop(state, equity, now);
      } catch (err) {
        log("error", "fill-floor error", { err: String(err) });
      }
    }

    await saveState(state);

    if (ONCE) break;
    await sleep(POLL_SEC * 1000);
  }

  log("info", "bot stopped");
}

mainLoop().catch((err) => {
  log("fatal", "unhandled error", { err: String(err) });
  process.exit(1);
});