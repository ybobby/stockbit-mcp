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
  /** A print under this many rupiah is retail-sized, for the size breakdown (owner, 2026-11-30). */
  retailPrint: number;
  /** Consecutive aggressor prints of the same lot size, at least this many, read as one order sliced. */
  uniformRun: number;
  /** ...counting only prints of at least this many lots, so a run of 1-lot prints is not a slice. */
  uniformMinLots: number;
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
  retailPrint: 50_000_000,
  uniformRun: 5,
  uniformMinLots: 10,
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
  /** Orders resting at the second read. */
  ordersAfter: number;
  /**
   * Whether the price was on that side of the first read at all. False means the first read could
   * not see this level (the price moved into it), so `before` is unknown rather than zero.
   */
  seenBefore: boolean;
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
  /** How the aggressor side's prints were sized: the closest the tape comes to "how many and who". */
  sizes: PrintSizes;
}

/**
 * The aggressor prints by size. The running trade carries no account or broker (closed by exchange
 * rule since December 2021), and one aggressive order that meets many resting orders prints many
 * times, so "151 prints" is 151 matches, not 151 people. What the sizes CAN show is whether the
 * value came from a crowd of small prints, from a few larger ones, or from one order sliced into
 * equal pieces.
 */
export interface PrintSizes {
  /** The five largest, rupiah, largest first. */
  top5: number[];
  /** Share of the side's value carried by its ten largest prints, 0..1. */
  top10Share: number;
  /** Prints under `retailPrint`, and their share of the side's value. */
  retailCount: number;
  retailValueShare: number;
  /** The longest run of consecutive same-lot prints, when it reaches `uniformRun`. */
  uniform: { lots: number; prints: number } | null;
}

/** The size breakdown of one side's prints. */
export function printSizes(prints: Print[], t: AbsorptionThresholds = ABSORPTION_DEFAULTS): PrintSizes {
  const total = prints.reduce((a, p) => a + p.value, 0) || 1;
  const values = prints.map((p) => p.value).sort((a, b) => b - a);
  const retail = prints.filter((p) => p.value < t.retailPrint);
  let uniform: PrintSizes["uniform"] = null;
  const ordered = [...prints].sort((a, b) => a.tradeNumber - b.tradeNumber);
  let run = 0;
  for (let i = 0; i < ordered.length; i++) {
    const lots = ordered[i].lots;
    run = i > 0 && ordered[i - 1].lots === lots ? run + 1 : 1;
    if (lots >= t.uniformMinLots && run >= t.uniformRun && (!uniform || run > uniform.prints)) uniform = { lots, prints: run };
  }
  return {
    top5: values.slice(0, 5),
    top10Share: values.slice(0, 10).reduce((a, v) => a + v, 0) / total,
    retailCount: retail.length,
    retailValueShare: retail.reduce((a, p) => a + p.value, 0) / total,
    uniform,
  };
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
        return {
          price,
          takenShares: v.shares,
          before,
          after,
          ordersBefore: then.get(price)?.orders ?? 0,
          ordersAfter: now.get(price)?.orders ?? 0,
          seenBefore: then.has(price),
          refill: v.shares + after - before,
        };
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
      sizes: printSizes(mine, t),
    };
    if (!best || finding.absorbedValue > best.absorbedValue) best = finding;
  }
  return best;
}

const lotsId = (shares: number): string => numId(Math.round(shares / 100));

function severityOf(surprise: number): Severity {
  return surprise >= 4 ? "critical" : surprise >= 2 ? "alert" : "watch";
}

export type AbsorptionVerdict = "held-refilled" | "held" | "broken";

/** The level that carried the most value: the one the verdict is about. */
function mainLevel(f: AbsorptionFinding): AbsorbedLevel {
  return f.levels.reduce((a, b) => (b.takenShares * b.price > a.takenShares * a.price ? b : a));
}

/**
 * What the pattern most likely means, in plain words, from rules rather than judgement:
 *
 * - the main level is still there and was topped up while eaten: someone keeps resting size there;
 * - still there, not topped up: it held so far, and what is left is the cushion;
 * - gone: the level was taken out.
 *
 * Then one clause on the aggressor side's sizes. It says what the pattern is usually read as and
 * what would end that reading; it names no participant and makes no forecast.
 */
export function absorptionVerdict(f: AbsorptionFinding, t: AbsorptionThresholds = ABSORPTION_DEFAULTS): { kind: AbsorptionVerdict; text: string } {
  const sells = f.restingSide === "offer";
  const lvl = mainLevel(f);
  const at = numId(lvl.price);
  const topped = lvl.refill * lvl.price >= f.threshold.value * t.wallShare;
  let kind: AbsorptionVerdict;
  let text: string;
  if (lvl.after <= 0) {
    kind = "broken";
    text = sells
      ? `Tembok jual jebol. Antrean jual di ${at} habis dibeli, jadi penghalang di harga itu sudah hilang.`
      : `Antrean beli jebol. Antrean beli di ${at} habis dimakan, jadi penahan di harga itu sudah hilang.`;
  } else if (topped) {
    kind = "held-refilled";
    text = sells
      ? `Tembok jual aktif. Antrean jual di ${at} terus terisi lagi (+${lotsId(lvl.refill)} lot) meski dibeli banyak transaksi kecil. Biasa dibaca sebagai ada yang melepas barang di ${at}; harga cenderung tertahan selama tembok ini ada.`
      : `Penyerapan beli. Tekanan jual lewat banyak transaksi kecil diserap, antrean beli di ${at} justru terisi lagi (+${lotsId(lvl.refill)} lot). Biasa dibaca sebagai penahan harga; berlaku selama ${at} bertahan.`;
  } else {
    kind = "held";
    text = sells
      ? `Tembok jual menipis. Antrean jual di ${at} masih ada (sisa ${lotsId(lvl.after)} lot) tapi tidak diisi lagi; kalau habis, harga bisa naik melewati ${at}.`
      : `Antrean beli menahan, tapi tidak diisi lagi. Sisa ${lotsId(lvl.after)} lot di ${at}; kalau habis, harga rawan turun di bawah ${at}.`;
  }
  const z = f.sizes;
  const hitter = sells ? "pembeli" : "penjual";
  if (z.uniform) text += ` Di sisi ${hitter} ada potongan seragam, indikasi satu order besar yang dipecah.`;
  else if (z.retailValueShare >= 0.8) text += ` Sisi ${hitter} didominasi transaksi ukuran ritel.`;
  else if (z.top10Share >= 0.5) text += ` Sebagian besar nilai di sisi ${hitter} datang dari segelintir transaksi yang lebih besar.`;
  return { kind, text };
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
  const z = f.sizes;
  detailId.push(
    `👥 ${numId((z.retailCount / Math.max(1, f.prints)) * 100)}% transaksi berukuran ritel (di bawah ${rupiahId(ABSORPTION_DEFAULTS.retailPrint)}), nilainya ${numId(z.retailValueShare * 100)}%; 10 transaksi terbesar membawa ${numId(z.top10Share * 100)}% nilai`,
  );
  detailId.push(`🏷️ Terbesar: ${z.top5.map(rupiahId).join(" · ")}`);
  if (z.uniform) detailId.push(`✂️ Potongan seragam: ${numId(z.uniform.prints)} transaksi ${numId(z.uniform.lots)} lot berturut-turut`);
  const refilled = f.levels.filter((l) => l.refill * l.price >= f.threshold.value * ABSORPTION_DEFAULTS.wallShare);
  if (refilled.length) {
    detailId.push(`🔁 Antrean terisi lagi saat dimakan: ${refilled.map((l) => `${numId(l.price)} (+${lotsId(l.refill)} lot)`).join(", ")}`);
  }
  // The order count is the closest the book comes to "how many accounts": one account can rest
  // several orders, so it is a ceiling on the crowd, not a head count.
  for (const l of f.levels) {
    if (l.ordersAfter <= 0 && l.before <= 0) continue;
    const now = l.ordersAfter > 0 ? `${numId(l.ordersAfter)} order, rata-rata ${lotsId(l.after / l.ordersAfter)} lot per order` : "habis";
    const then = !l.seenBefore ? "awal tidak terbaca" : `awal ${lotsId(l.before)} lot dari ${numId(l.ordersBefore)} order`;
    detailId.push(`🧱 Antrean ${numId(l.price)}: ${now} (${then})`);
  }
  detailId.push(`🎯 Ambang whale saham ini ${rupiahId(f.threshold.value)}`);
  detailId.push(`🧭 ${absorptionVerdict(f).text}`);
  detailId.push("🔎 Pola dari order book dan running trade. Pihak di balik antrean dan jumlah akunnya tidak terlihat.");

  const price = f.levels[0]?.price ?? 0;
  return {
    place: { price: mainLevel(f).price, aggressor: sells ? "buy" : "sell" },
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
