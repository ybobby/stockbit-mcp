/**
 * Support/resistance for the whale line: the levels come only from bars before today, the band is
 * 0.25 ATR clamped to [2 ticks, 1.5%], past a level is "tembus"/"jebol", and the line names the
 * position without judging it.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STORE = mkdtempSync(join(tmpdir(), "stockbit-sr-test-"));
process.env.STOCKBIT_FORCE_FILE_STORE = "1";
process.env.STOCKBIT_STORE_DIR = STORE;

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { SrCache, bandFor, computeLevels, placeOf, srLine, type SrLevels } from "../src/live/srlevels.ts";
import type { Bar } from "../src/core/bars.ts";

after(() => rmSync(STORE, { recursive: true, force: true }));

const TODAY = "2026-12-08";

/** Sessions ending the day before TODAY, oldest first, with a fixed 20-rupiah range around `close`. */
function bars(closes: number[], range = 20): Bar[] {
  const start = Date.parse("2026-09-01T00:00:00Z");
  return closes.map((c, i) => ({
    date: new Date(start + i * 86_400_000).toISOString().slice(0, 10),
    open: c,
    high: c + range / 2,
    low: c - range / 2,
    close: c,
    average: c,
  })) as unknown as Bar[];
}

// A flat 1.000 with one swing high at 1.100 and one swing low at 900, then back to 1.000.
const flat = Array.from({ length: 40 }, () => 1000);
flat[10] = 1100;
flat[18] = 900;

test("levels come from the bars before today, by kind, split at yesterday's close", () => {
  const lv = computeLevels([...bars(flat), ...bars([1300]).map((b) => ({ ...b, date: TODAY }))], TODAY)!;
  assert.ok(lv);
  assert.equal(lv.atr, 20, "today's 1.300 bar is not in the ATR");
  assert.deepEqual(lv.resistance.map((l) => [l.price, l.kind]), [[1010, "20 hari"], [1110, "swing"]], "an equal price keeps its stronger kind");
  assert.equal(lv.support[0].price, 990);
  assert.ok(lv.support.some((l) => l.price === 890 && l.kind === "swing"));
  assert.equal(computeLevels(bars(flat.slice(0, 10)), TODAY), null, "too little history");
});

test("the band is 0.25 ATR, at least 2 ticks and at most 1.5%", () => {
  assert.equal(bandFor(1000, 100), 15, "0.25 × 100 = 25, capped at 1.5% of 1.000");
  assert.equal(bandFor(1000, 40), 10, "0.25 × 40");
  assert.equal(bandFor(1000, 4), 10, "floored at 2 ticks of 5");
});

const LV: SrLevels = {
  atr: 40,
  resistance: [{ price: 1100, kind: "20 hari" }, { price: 1200, kind: "swing" }],
  support: [{ price: 1000, kind: "kemarin" }, { price: 900, kind: "swing" }],
};

test("positions: at, past, and in between", () => {
  assert.equal(placeOf(1095, LV).position, "di resistance");
  assert.equal(placeOf(1085, LV).position, "tengah", "15 below, band is 10");
  assert.equal(placeOf(1105, LV).position, "tembus resistance");
  assert.equal(placeOf(1250, LV).level?.price, 1200, "the highest level broken");
  assert.equal(placeOf(1005, LV).position, "di support");
  assert.equal(placeOf(995, LV).position, "jebol support");
  assert.equal(placeOf(850, LV).level?.price, 900);
});

test("the line leads with HAKA or HAKI and names the level, without a verdict", () => {
  assert.equal(srLine("buy", placeOf(1095, LV)), "📍 HAKA di resistance 1.100 (high 20 hari, jarak -0,5%)");
  assert.equal(srLine("sell", placeOf(995, LV)), "📍 HAKI jebol support 1.000 (low kemarin, jarak -0,5%)");
  assert.equal(srLine("buy", placeOf(1250, LV)), "📍 HAKA tembus resistance 1.200 (swing high, jarak +4,2%)");
  assert.equal(srLine("two-way", placeOf(1095, LV)), "📍 Di resistance 1.100 (high 20 hari, jarak -0,5%)");
  assert.equal(srLine("sell", placeOf(1050, LV)), "📍 HAKI di tengah range: support 1.000, resistance 1.100");
  assert.doesNotMatch(srLine("buy", placeOf(1105, LV)), /gagal|naik|turun|sering/, "a position, not a forecast");
});

test("the cache reads a stock once a day, remembers a failure, and survives a restart", async () => {
  const file = join(STORE, "levels.json");
  let reads = 0;
  const now = new Date("2026-12-08T03:00:00Z");
  const cache = new SrCache(file, now, async (s) => {
    reads++;
    if (s === "BAD") throw new Error("HTTP 500");
    return bars(flat);
  });
  assert.ok(await cache.levels("GOOD", now));
  assert.ok(await cache.levels("GOOD", now));
  assert.equal(await cache.levels("BAD", now), null);
  assert.equal(await cache.levels("BAD", now), null);
  assert.equal(reads, 2);
  const again = new SrCache(file, now, async () => {
    reads++;
    return [];
  });
  assert.ok(await again.levels("GOOD", now), "read back from disk");
  assert.equal(reads, 2);
  await again.levels("GOOD", new Date("2026-12-09T03:00:00Z"));
  assert.equal(reads, 3, "a new day reads again");
});
