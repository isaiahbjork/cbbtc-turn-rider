// Turn rider: the decision logic, kept free of the wire so the same code runs in the bot and in a
// research replay. It sees one close per bar (and the pool depth at that close) and says what to do.
//
// Three parts:
//   0. (see README) An early full-size ride when the day has not opened down, stopped and trailed.
//   1. A seed trade: a tiny buy on the first bar, sold a few bars later, so the 1-trade bar is met
//      whatever the day does.
//   2. Full-size entries on rare setups only:
//        - flush-turn: the close sits DIP or more under the highest close of the last HIGH_BARS bars,
//          and has bounced BOUNCE off the lowest close of the last LOW_BARS bars, rising this bar;
//        - slow trend: the close is TREND over the session's low-anchored mean, the fast EMA is over
//          the slow EMA, and the close is a fresh BREAK_BARS high.
//      Entries are sliced across a few bars, each slice sized against the latest close's depth.
//   3. Exits: a hard stop under the average entry, and a trailing stop that arms once the trade is
//      ARM in profit. A stop sells everything at once; a trailing exit is sliced over two bars.
//
// Everything is float64 on + - * / and comparisons, so the same bars give the same decisions.

export interface Params {
  dip: number; // flush depth from the rolling high, e.g. 0.018
  bounce: number; // rise off the rolling low that confirms the turn
  highBars: number;
  lowBars: number;
  trend: number; // close over slow EMA for the trend setup
  fastSpan: number;
  slowSpan: number;
  breakBars: number;
  trendMinBars: number; // history needed before a trend entry
  stop: number; // hard stop under the average entry
  arm: number; // profit that arms the trail
  trail: number; // trail under the peak close once armed
  trendStop: number;
  trendTrail: number;
  maxEntries: number;
  cooldown: number; // bars after an exit before a new entry
  slices: number; // entry slices
  maxSliceDepthFrac: number; // a slice never spends more than this share of the close depth
  trendOn: boolean;
  dipOn: boolean;
  dipStep: number; // after each losing exit the flush must be this much deeper (share of dip)
  lowAge: number; // the low must be at least this many bars old (the turn has held)
  trendRet: number; // the trend setup also needs this rise over trendLook bars
  trendLook: number;
  rideOn: boolean; // early ride: the day confirms up within rideBars of the start
  rideBars: number;
  rideUp: number; // close this far over the first close, and over the fast EMA
  rideStop: number;
  rideArm: number;
  rideTrail: number;
  endSlices: number; // a position still held near the end is sold over this many bars
  windowBars: number;
  maxLosses: number; // no new entry after this many losing trades
  rideLossCounts: boolean; // a stopped ride counts as a loss (deeper dips, the loss halt)
}

export const DEFAULTS: Params = {
  dip: 0.015,
  bounce: 0.004,
  highBars: 360,
  lowBars: 45,
  trend: 0.006,
  fastSpan: 60,
  slowSpan: 300,
  breakBars: 180,
  trendMinBars: 240,
  stop: 0.025,
  arm: 0.012,
  trail: 0.012,
  trendStop: 0.009,
  trendTrail: 0.007,
  maxEntries: 3,
  cooldown: 30,
  slices: 5,
  maxSliceDepthFrac: 0.0009,
  trendOn: false, // a later-day trend leg lost money in the mock race, so it stays off
  dipOn: true,
  dipStep: 2,
  lowAge: 8,
  trendRet: 0,
  trendLook: 360,
  rideOn: true,
  rideBars: 360,
  rideUp: 0,
  rideStop: 0.02,
  rideArm: 0.01,
  rideTrail: 0.02,
  endSlices: 8,
  windowBars: 1440,
  maxLosses: 2,
  rideLossCounts: true,
};

/** What the bot should send on this bar. */
export type Action =
  | { kind: 'none' }
  | { kind: 'buy'; usd: number; tag: string } // spend this much USDC (bot caps it at cash)
  | { kind: 'sell'; frac: number; tag: string; urgent: boolean }; // sell this share of the position

const SEED_USD = 1.37;
const SEED_HOLD_BARS = 4;

export class TurnRider {
  p: Params;
  bar = -1;
  closes: number[] = [];
  fast: number | null = null;
  slow: number | null = null;
  mode: 'flat' | 'entering' | 'long' | 'exiting' = 'flat';
  setup: 'dip' | 'trend' | 'ride' | null = null;
  first = 0; // the window's first close
  rode = false;
  entries = 0;
  slicesLeft = 0;
  exitSlicesLeft = 0;
  peak = 0;
  avgEntry = 0;
  lastExitBar = -1_000_000;
  seedBought = -1;
  seedSold = false;
  losses = 0; // full-size trades that exited under their average entry

  constructor(p: Partial<Params> = {}) {
    this.p = { ...DEFAULTS, ...p };
  }

  private ema(prev: number | null, x: number, span: number): number {
    return prev === null ? x : prev + (2 / (span + 1)) * (x - prev);
  }

  private maxOf(n: number, skipLast: number): number {
    const end = this.closes.length - skipLast;
    let m = -Infinity;
    for (let i = Math.max(0, end - n); i < end; i++) if (this.closes[i] > m) m = this.closes[i];
    return m;
  }

  /** The lowest close of the last n bars, and how many bars ago it was (the latest one when tied). */
  private minOf(n: number): [number, number] {
    let m = Infinity;
    let at = 0;
    for (let i = Math.max(0, this.closes.length - n); i < this.closes.length; i++) if (this.closes[i] <= m) { m = this.closes[i]; at = i; }
    return [m, this.closes.length - 1 - at];
  }

  /**
   * One bar. close: the bar's close; depthUsd: its close depth in USDC; equityUsd: account equity;
   * cashUsd: cash; heldUsd: the position at this close (0 when flat); entryUsdPerUnit: the position's
   * average cost per unit of price (cost / qty in price terms), or 0.
   */
  step(close: number, depthUsd: number, equityUsd: number, cashUsd: number, heldUsd: number, avgCostPrice: number, minute = -1): Action {
    this.bar++;
    const m = minute >= 0 ? minute : this.bar; // bars since the window opened
    const prev = this.closes.length > 0 ? this.closes[this.closes.length - 1] : close;
    if (this.first === 0) this.first = close;
    this.closes.push(close);
    if (this.closes.length > 2000) this.closes.shift();
    this.fast = this.ema(this.fast, close, this.p.fastSpan);
    this.slow = this.ema(this.slow, close, this.p.slowSpan);
    const p = this.p;
    const sliceCap = Math.max(1.5, p.maxSliceDepthFrac * depthUsd);

    // 1. Seed trade.
    if (this.seedBought < 0 && this.mode === 'flat') {
      this.seedBought = this.bar;
      return { kind: 'buy', usd: SEED_USD, tag: 's' };
    }
    if (!this.seedSold && this.mode === 'flat' && this.bar >= this.seedBought + SEED_HOLD_BARS) {
      this.seedSold = true;
      if (heldUsd > 0) return { kind: 'sell', frac: 1, tag: 's', urgent: true };
    }
    if (!this.seedSold) return { kind: 'none' };

    const held = heldUsd > equityUsd * 0.02;
    if (held && avgCostPrice > 0) this.avgEntry = avgCostPrice;
    if (held && close > this.peak) this.peak = close;

    // The end of the window: sell what is held over the last bars rather than at the final close.
    const endAt = p.windowBars - 1 - p.endSlices; // the last batch's orders are refused
    if (m >= endAt) {
      if (held && m < p.windowBars - 1) {
        const left = p.windowBars - 1 - m;
        return { kind: 'sell', frac: 1 / left, tag: 'z', urgent: left <= 1 };
      }
      return { kind: 'none' };
    }

    // Exits while long (or still entering).
    const stopOf = this.setup === 'trend' ? p.trendStop : this.setup === 'ride' ? p.rideStop : p.stop;
    if (held && (this.mode === 'long' || this.mode === 'entering')) {
      const trail = this.setup === 'trend' ? p.trendTrail : this.setup === 'ride' ? p.rideTrail : p.trail;
      const arm = this.setup === 'ride' ? p.rideArm : p.arm;
      if (close <= this.avgEntry * (1 - stopOf)) {
        this.mode = 'exiting';
        this.exitSlicesLeft = 1;
        if (this.setup !== 'ride' || p.rideLossCounts) this.losses++;
      } else if (this.peak >= this.avgEntry * (1 + arm) && close <= this.peak * (1 - trail)) {
        this.mode = 'exiting';
        this.exitSlicesLeft = 2;
        if (close < this.avgEntry && (this.setup !== 'ride' || p.rideLossCounts)) this.losses++;
      }
    }
    if (this.mode === 'exiting') {
      if (!held || heldUsd < 2) {
        this.mode = 'flat';
        this.setup = null;
        this.lastExitBar = this.bar;
        return heldUsd > 0 ? { kind: 'sell', frac: 1, tag: 'x', urgent: true } : { kind: 'none' };
      }
      const urgent = this.exitSlicesLeft <= 1 || close <= this.avgEntry * (1 - stopOf);
      const frac = urgent ? 1 : 1 / this.exitSlicesLeft;
      this.exitSlicesLeft = Math.max(1, this.exitSlicesLeft - 1);
      return { kind: 'sell', frac, tag: 'x', urgent };
    }

    // Keep slicing an entry in.
    if (this.mode === 'entering') {
      if (this.slicesLeft <= 0 || cashUsd < 2) {
        this.mode = 'long';
        return { kind: 'none' };
      }
      const want = cashUsd / this.slicesLeft;
      this.slicesLeft--;
      return { kind: 'buy', usd: Math.min(want, sliceCap, cashUsd), tag: 'e' };
    }
    if (this.mode === 'long') {
      if (!held) {
        this.mode = 'flat';
        this.setup = null;
        this.lastExitBar = this.bar;
      }
      return { kind: 'none' };
    }

    // Flat: look for a setup.
    if (this.entries >= p.maxEntries || this.losses >= p.maxLosses || this.bar - this.lastExitBar < p.cooldown) return { kind: 'none' };
    const n = this.closes.length;
    let setup: 'dip' | 'trend' | 'ride' | null = null;
    if (p.rideOn && !this.rode && m <= p.rideBars && n >= 10 && this.fast !== null) {
      if (close >= this.first * (1 + p.rideUp) && close > this.fast && close > prev) setup = 'ride';
    }
    if (setup === null && p.dipOn && n >= 30) {
      const dip = p.dip * (1 + p.dipStep * this.losses);
      const hi = this.maxOf(p.highBars, 0);
      const [lo, age] = this.minOf(p.lowBars);
      if (close <= hi * (1 - dip) && close >= lo * (1 + p.bounce) && close > prev && lo <= hi * (1 - dip - p.bounce * 0.5) && age >= p.lowAge) setup = 'dip';
    }
    if (setup === null && p.trendOn && n >= p.trendMinBars && this.fast !== null && this.slow !== null) {
      const brk = this.maxOf(p.breakBars, 1);
      const back = this.closes[Math.max(0, n - 1 - p.trendLook)];
      if (close >= this.slow * (1 + p.trend) && this.fast > this.slow && close > brk && close > prev && close >= back * (1 + p.trendRet)) setup = 'trend';
    }
    if (setup === null) return { kind: 'none' };
    if (setup === 'ride') this.rode = true;
    this.setup = setup;
    this.entries++;
    this.peak = close;
    this.avgEntry = close;
    this.mode = 'entering';
    this.slicesLeft = p.slices;
    const want = cashUsd / this.slicesLeft;
    this.slicesLeft--;
    return { kind: 'buy', usd: Math.min(want, sliceCap, cashUsd), tag: setup[0] };
  }
}
