/**
 * Where a whale or absorption print sits against support and resistance (owner, 2026-12-08).
 *
 * A large aggressive buy means something different under a ceiling than in open air. This module
 * labels the position only: "HAKA di resistance", "HAKI jebol support". It draws no conclusion from
 * it. What tends to follow each position is measured in `whale-alert/analisa/studi_whale.py`, and a
 * verdict joins the message only once that study holds up.
 *
 * ## The levels, mechanically
 *
 * From daily bars BEFORE today, so nothing of today's session decides its own levels:
 *   - swing highs and lows over the last 60 sessions (a bar strictly higher/lower than the 3 on each
 *     side),
 *   - the 20-session high and low,
 *   - yesterday's high and low.
 * A level above yesterday's close is resistance, one below it is support.
 *
 * ## The band
 *
 * "At" a level means within 0.25 ATR(14) of it on the near side, at least 2 ticks and at most 1.5%
 * of the price. The study tried 0.25 ATR, 0.5 ATR and a flat 1%; 0.25 ATR separated the positions
 * most clearly, and 0.5 ATR let a volatile stock's band reach 4%. Past the level is "tembus" /
 * "jebol", not "at".
 *
 * Pure apart from `SrCache`, which reads the bars and keeps them for the day.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stockbitDir } from "../paths.js";
import { getBars, type Bar } from "../core/bars.js";
import { tickSize } from "../core/ticks.js";
import { wibTodayIso } from "../core/sessionclock.js";
import { numId } from "./signals.js";

export const SR_DEFAULTS = {
  /** A swing bar beats this many bars on each side. */
  pivot: 3,
  /** Sessions of history the swings come from. */
  lookback: 60,
  atrDays: 14,
  /** Band = this share of ATR, clamped to [minTicks ticks, maxShare of the price]. */
  atrShare: 0.25,
  minTicks: 2,
  maxShare: 0.015,
} as const;

export type LevelKind = "swing" | "20 hari" | "kemarin";

export interface Level {
  price: number;
  kind: LevelKind;
}

export interface SrLevels {
  atr: number;
  /** Above yesterday's close, nearest first. */
  resistance: Level[];
  /** Below yesterday's close, nearest first. */
  support: Level[];
}

export type SrPosition = "jebol support" | "di support" | "tengah" | "di resistance" | "tembus resistance";

export interface SrPlace {
  position: SrPosition;
  /** The level the position is about; for "tengah", null. */
  level: Level | null;
  /** price / level - 1. */
  distance: number | null;
  /** For "tengah": the nearest level on each side, when known. */
  below?: Level;
  above?: Level;
}

/** Collapse equal prices, keeping the most telling kind (swing over 20 hari over kemarin). */
function dedupe(levels: Level[]): Level[] {
  const rank: Record<LevelKind, number> = { swing: 0, "20 hari": 1, kemarin: 2 };
  const by = new Map<number, Level>();
  for (const l of levels) {
    const had = by.get(l.price);
    if (!had || rank[l.kind] < rank[had.kind]) by.set(l.price, l);
  }
  return [...by.values()];
}

/** Levels from the bars before `today` (oldest first). Null when there is too little history. */
export function computeLevels(bars: Bar[], today: string, t = SR_DEFAULTS): SrLevels | null {
  const prior = bars.filter((b) => b.date < today && b.high > 0 && b.low > 0 && b.close > 0).slice(-t.lookback);
  if (prior.length < 20) return null;
  const tr = prior.slice(1).map((b, i) => Math.max(b.high, prior[i].close) - Math.min(b.low, prior[i].close));
  const recent = tr.slice(-t.atrDays);
  const atr = recent.reduce((a, x) => a + x, 0) / recent.length;
  const found: Level[] = [];
  for (let i = t.pivot; i < prior.length - t.pivot; i++) {
    // Strictly beyond every neighbour: a flat stretch has no swing (the 20-session level covers it).
    const others = [...prior.slice(i - t.pivot, i), ...prior.slice(i + 1, i + t.pivot + 1)];
    if (others.every((b) => b.high < prior[i].high)) found.push({ price: prior[i].high, kind: "swing" });
    if (others.every((b) => b.low > prior[i].low)) found.push({ price: prior[i].low, kind: "swing" });
  }
  const last20 = prior.slice(-20);
  found.push({ price: Math.max(...last20.map((b) => b.high)), kind: "20 hari" });
  found.push({ price: Math.min(...last20.map((b) => b.low)), kind: "20 hari" });
  const y = prior[prior.length - 1];
  found.push({ price: y.high, kind: "kemarin" }, { price: y.low, kind: "kemarin" });
  const all = dedupe(found);
  return {
    atr,
    resistance: all.filter((l) => l.price > y.close).sort((a, b) => a.price - b.price),
    support: all.filter((l) => l.price < y.close).sort((a, b) => b.price - a.price),
  };
}

export function bandFor(price: number, atr: number, t = SR_DEFAULTS): number {
  return Math.min(Math.max(t.atrShare * atr, t.minTicks * tickSize(price)), t.maxShare * price);
}

/** Where `price` sits. Past a level wins over near one; of two near levels, the closer. */
export function placeOf(price: number, lv: SrLevels, t = SR_DEFAULTS): SrPlace {
  const band = bandFor(price, lv.atr, t);
  const brokenUp = lv.resistance.filter((l) => price > l.price);
  if (brokenUp.length) {
    const l = brokenUp[brokenUp.length - 1];
    return { position: "tembus resistance", level: l, distance: price / l.price - 1 };
  }
  const brokenDown = lv.support.filter((l) => price < l.price);
  if (brokenDown.length) {
    const l = brokenDown[brokenDown.length - 1];
    return { position: "jebol support", level: l, distance: price / l.price - 1 };
  }
  const r = lv.resistance[0];
  const s = lv.support[0];
  const nearR = r && r.price - price <= band ? r : null;
  const nearS = s && price - s.price <= band ? s : null;
  if (nearR && (!nearS || nearR.price - price <= price - nearS.price)) {
    return { position: "di resistance", level: nearR, distance: price / nearR.price - 1 };
  }
  if (nearS) return { position: "di support", level: nearS, distance: price / nearS.price - 1 };
  return { position: "tengah", level: null, distance: null, ...(s ? { below: s } : {}), ...(r ? { above: r } : {}) };
}

function levelName(position: SrPosition, l: Level): string {
  const side = position.endsWith("resistance") ? "high" : "low";
  return l.kind === "swing" ? `swing ${side}` : l.kind === "20 hari" ? `${side} 20 hari` : `${side} kemarin`;
}

const pct = (x: number): string => `${x >= 0 ? "+" : ""}${numId(x * 100, 1)}%`;

/**
 * One line for the message. `aggressor` is the alert's side: HAKA/HAKI lead the line when known,
 * a two-way alert names the position alone.
 */
export function srLine(aggressor: "buy" | "sell" | "two-way", place: SrPlace): string {
  const who = aggressor === "buy" ? "HAKA " : aggressor === "sell" ? "HAKI " : "";
  if (place.position === "tengah") {
    const sides = [
      place.below ? `support ${numId(place.below.price)}` : null,
      place.above ? `resistance ${numId(place.above.price)}` : null,
    ].filter(Boolean);
    return `📍 ${who}di tengah range${sides.length ? `: ${sides.join(", ")}` : ""}`;
  }
  const l = place.level as Level;
  const lead = who ? `${who}${place.position}` : place.position[0].toUpperCase() + place.position.slice(1);
  return `📍 ${lead} ${numId(l.price)} (${levelName(place.position, l)}, jarak ${pct(place.distance ?? 0)})`;
}

/**
 * Levels per stock, read once a day and only for stocks that actually alert: about five pages of
 * daily history each (`getBars` pages twelve rows). Kept on disk for the day like the ADV cache, so a
 * restart does not re-read. A stock whose history cannot be read is remembered as null for the day.
 */
export class SrCache {
  private day: string;
  private values = new Map<string, SrLevels | null>();

  constructor(
    private readonly file = join(stockbitDir(), "whale-levels.json"),
    now: Date = new Date(),
    private readonly read: (symbol: string) => Promise<Bar[]> = async (symbol) =>
      (await getBars({ symbol, bars: SR_DEFAULTS.lookback + 1 })).bars,
  ) {
    this.day = wibTodayIso(now);
    try {
      if (existsSync(this.file)) {
        const saved = JSON.parse(readFileSync(this.file, "utf8")) as { day?: string; values?: Record<string, SrLevels | null> };
        if (saved.day === this.day && saved.values) for (const [k, v] of Object.entries(saved.values)) this.values.set(k, v);
      }
    } catch {
      // A corrupt cache costs a re-read, nothing more.
    }
  }

  async levels(symbol: string, now: Date = new Date()): Promise<SrLevels | null> {
    const today = wibTodayIso(now);
    if (today !== this.day) {
      this.day = today;
      this.values.clear();
    }
    if (this.values.has(symbol)) return this.values.get(symbol) ?? null;
    let lv: SrLevels | null = null;
    try {
      lv = computeLevels(await this.read(symbol), today);
    } catch {
      lv = null;
    }
    this.values.set(symbol, lv);
    try {
      mkdirSync(stockbitDir(), { recursive: true });
      writeFileSync(this.file, JSON.stringify({ day: this.day, values: Object.fromEntries(this.values) }), "utf8");
    } catch {
      // Losing the cache costs requests after a restart, nothing more.
    }
    return lv;
  }
}
