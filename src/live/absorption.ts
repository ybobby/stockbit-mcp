/**
 * A wall absorbed by small trades: the other half of what a large participant can do.
 *
 * The whale check (`prints.ts`) sees the AGGRESSOR: one big print, or a fast sweep. A large seller
 * who never hits the bid, who instead rests limit sells at a few prices and lets many small buyers
 * lift them, never shows up there: every print is small and the aggressor is the buyer. On the book
 * it shows up as a wall appearing, and then the wall being eaten, often topped up again at the same
 * price. `wallChange` stays silent on the eating on purpose, because depth that trading explains is
 * not "withdrawn". This module names that case. The mirror, a resting buyer absorbing small sells,
 * is the same arithmetic on the other side.
 *
 * What it can and cannot say: the tape gives the aggressor side and the book gives resting size
 * and order counts per price. Neither names a participant (broker codes on the running trade are
 * closed by exchange rule since December 2021). So the message describes the pattern only:
 * "resting size at these prices was taken by many small buys", never who sold, never "bandar".
 *
 * Pure. Fetching the prints lives in `confirm.ts`.
 */
import type { BookLevel, OrderBook } from "./orderbook.js";
import type { Print, Threshold } from "./prints.js";
import { numId, rupiahId, type Severity, type Signal } from "./signals.js";

export interface AbsorptionThresholds {
  /** Value taken at the absorbing levels must reach this multiple of the stock's whale threshold. */
  minMultiple: number;
  /** The aggressor side's share of all value in the window. */
  dominance: number;
  /** How many price levels the absorbed value may spread over (the price held, it did not run). */
  maxLevels: number;
  /** Those levels must carry at least this share of the aggressor side's value. */
  concentration: number;
  /** The median aggressor print must be at most this share of the whale threshold... */
  smallPrintShare: number;
  /** ...and no single print may reach the whale threshold (that would be a whale, not absorption). */
  minPrints: number;
  /** A resting level counts as a wall when its value is at least this share of the whale threshold. */
  wallShare: number;
}

/** Starting points, 2026-11-29. Log-only until calibrated against what the group would have seen. */
export const ABSORPTION_DEFAULTS: AbsorptionThresholds = {
  minMultiple: 1,
  dominance: 0.7,
  maxLevels: 3,
  concentration: 0.8,
  smallPrintShare: 0.05,
  minPrints: 30,
  wallShare: 0.5,
};

export interface AbsorbedLevel {
  price: number;
  /** Shares the aggressors took at this price in the window. */
  takenShares: number;
  /** Resting shares at the first and the second book read. */
  before: number;
  after: number;
  /** Orders resting at the first read. */
  ordersBefore: number;
  /**
   * Shares that must have been ADDED at this price during the window: taken + after - before.
   * Positive means the level was topped up while it was being eaten.
   */
  refill: number;
}

export interface AbsorptionFinding {
  symbol: string;
  /** "offer": resting sells absorbed by buyers (distribution shape). "bid": the mirror. */
  restingSide: "offer" | "bid";
  levels: AbsorbedLevel[];
  /** Rupiah taken at `levels`. */
  absorbedValue: number;
  prints: number;
  medianPrint: number;
  largestPrint: number;
  /** Aggressor side's share of all value read in the window, 0..1. */
  dominance: number;
  fromTime: string;
  toTime: string;
  threshold: Threshold;
  /** absorbedValue / (minMultiple × threshold), comparable with other signals' surprise. */
  surprise: number;
  /** The tape had more prints than were read, so the figures are a floor. */
  partial: boolean;
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
};

/**
 * Judge one stock's window: the prints between two book reads, and those two reads.
 *
 * Returns the stronger side when both qualify (rare: it needs one side to dominate).
 */
export function judgeAbsorption(
  prints: Print[],
  previous: OrderBook,
  book: OrderBook,
  threshold: Threshold,
  partial = false,
  t: AbsorptionThresholds = ABSORPTION_DEFAULTS,
): AbsorptionFinding | null {
  const total = prints.reduce((a, p) => a + p.value, 0);
  if (total <= 0) return null;
  let best: AbsorptionFinding | null = null;
  // A buy aggressor takes resting OFFERS; a sell aggressor takes resting BIDS.
  for (const [aggressor, restingSide] of [["buy", "offer"], ["sell", "bid"]] as const) {
    const mine = prints.filter((p) => p.side === aggressor);
    if (mine.length < t.minPrints) continue;
    const sideValue = mine.reduce((a, p) => a + p.value, 0);
    const dominance = sideValue / total;
    if (dominance < t.dominance) continue;

    const largestPrint = Math.max(...mine.map((p) => p.value));
    const medianPrint = median(mine.map((p) => p.value));
    if (largestPrint >= threshold.value) continue; // a whale print; prints.ts reports that
    if (medianPrint > threshold.value * t.smallPrintShare) continue;

    const byPrice = new Map<number, { shares: number; value: number }>();
    for (const p of mine) {
      const at = byPrice.get(p.price) ?? { shares: 0, value: 0 };
      at.shares += p.lots * 100;
      at.value += p.value;
      byPrice.set(p.price, at);
    }
    const top = [...byPrice.entries()].sort((a, b) => b[1].value - a[1].value).slice(0, t.maxLevels);
    const absorbedValue = top.reduce((a, [, v]) => a + v.value, 0);
    if (absorbedValue / sideValue < t.concentration) continue;
    if (absorbedValue < threshold.value * t.minMultiple) continue;

    const ladder = (b: OrderBook): Map<number, BookLevel> => new Map((restingSide === "offer" ? b.offer : b.bid).map((l) => [l.price, l]));
    const then = ladder(previous);
    const now = ladder(book);
    const levels: AbsorbedLevel[] = top
      .map(([price, v]) => {
        const before = then.get(price)?.shares ?? 0;
        const after = now.get(price)?.shares ?? 0;
        return { price, takenShares: v.shares, before, after, ordersBefore: then.get(price)?.orders ?? 0, refill: v.shares + after - before };
      })
      .sort((a, b) => a.price - b.price);

    // Evidence of a resting participant rather than a crowd of small sellers trickling in: a wall
    // stood at one of these prices, or a level was topped up while it was being taken.
    const wall = levels.some((l) => l.before * l.price >= threshold.value * t.wallShare);
    const toppedUp = levels.some((l) => l.refill * l.price >= threshold.value * t.wallShare);
    if (!wall && !toppedUp) continue;

    const times = mine.map((p) => p.seconds);
    const surprise = absorbedValue / (threshold.value * t.minMultiple);
    const finding: AbsorptionFinding = {
      symbol: book.symbol,
      restingSide,
      levels,
      absorbedValue,
      prints: mine.length,
      medianPrint,
      largestPrint,
      dominance,
      fromTime: mine[times.indexOf(Math.min(...times))].time,
      toTime: mine[times.indexOf(Math.max(...times))].time,
      threshold,
      surprise,
      partial,
    };
    if (!best || finding.absorbedValue > best.absorbedValue) best = finding;
  }
  return best;
}

const lotsId = (shares: number): string => numId(Math.round(shares / 100));

function severityOf(surprise: number): Severity {
  return surprise >= 4 ? "critical" : surprise >= 2 ? "alert" : "watch";
}

/** The finding as a Signal, in the phone layout the whale messages use. */
export function absorptionSignal(f: AbsorptionFinding): Signal {
  const sells = f.restingSide === "offer";
  const range =
    f.levels.length === 1
      ? `di ${numId(f.levels[0].price)}`
      : `di ${numId(f.levels[0].price)} sampai ${numId(f.levels[f.levels.length - 1].price)}`;
  const headlineId = sells
    ? `${f.symbol}: antrean jual besar terserap transaksi kecil`
    : `${f.symbol}: antrean beli besar menyerap transaksi kecil`;
  const detailId = [
    `💰 ${rupiahId(f.absorbedValue)} antrean ${sells ? "jual" : "beli"} ${range} termakan (${f.fromTime} sampai ${f.toTime})`,
    `🧮 Lewat ${numId(f.prints)}${f.partial ? "+" : ""} transaksi, median ${rupiahId(f.medianPrint)}, ${numId(f.dominance * 100, 0)}% ${sells ? "beli (HAKA)" : "jual (HAKI)"}`,
  ];
  const refilled = f.levels.filter((l) => l.refill * l.price >= f.threshold.value * ABSORPTION_DEFAULTS.wallShare);
  if (refilled.length) {
    detailId.push(`🔁 Antrean terisi lagi saat dimakan: ${refilled.map((l) => `${numId(l.price)} (+${lotsId(l.refill)} lot)`).join(", ")}`);
  }
  const walls = f.levels.filter((l) => l.before > 0);
  if (walls.length) {
    detailId.push(`🧱 Antrean awal: ${walls.map((l) => `${numId(l.price)} ${lotsId(l.before)} lot dari ${numId(l.ordersBefore)} order`).join(", ")}`);
  }
  detailId.push(`🎯 Ambang whale saham ini ${rupiahId(f.threshold.value)}; transaksi terbesar ${rupiahId(f.largestPrint)}`);
  detailId.push("🔎 Pola dari order book dan running trade. Pihak di balik antrean tidak terlihat.");

  const price = f.levels[0]?.price ?? 0;
  return {
    kind: "absorption",
    symbol: f.symbol,
    severity: severityOf(f.surprise),
    surprise: f.surprise,
    headline: `${f.symbol}: resting ${f.restingSide} absorbed by small ${sells ? "buys" : "sells"}`,
    detail: [
      `Rp ${(f.absorbedValue / 1e6).toFixed(0)} jt taken at ${f.levels.map((l) => l.price).join("/")} over ${f.prints} prints, median Rp ${(f.medianPrint / 1e6).toFixed(1)} jt, ${(f.dominance * 100).toFixed(0)}% ${sells ? "buy" : "sell"} aggressor.`,
      `Levels (before -> after, refill, shares): ${f.levels.map((l) => `${l.price}: ${l.before}->${l.after} +${l.refill}`).join("; ")}.`,
      `Whale threshold Rp ${(f.threshold.value / 1e6).toFixed(0)} jt.${f.partial ? " Tape read was partial." : ""}`,
    ],
    priceBucket: Math.round(price / Math.max(1, price * 0.01)),
    at: Date.now(),
    id: { headline: headlineId, detail: detailId },
  };
}
