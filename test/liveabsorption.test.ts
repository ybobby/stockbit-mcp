// Pure module, but keep the store isolated like every other test file.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.STOCKBIT_FORCE_FILE_STORE = "1";
process.env.STOCKBIT_STORE_DIR = mkdtempSync(join(tmpdir(), "stockbit-absorb-"));

import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeAbsorption, absorptionSignal } from "../src/live/absorption.ts";
import { WHALE_DEFAULTS, whaleThreshold, type Print } from "../src/live/prints.ts";
import type { OrderBook } from "../src/live/orderbook.ts";

// The fixtures are sized for a Rp400 jt threshold; pinned here so a change to the live tiers does not
// silently resize them.
const th = whaleThreshold(
  { adv20: 10_000_000_000, sessionMeanPrint: null },
  { ...WHALE_DEFAULTS, tiers: [{ minAdv: 0, share: 0.04, floor: 400_000_000 }] },
); // Rp400 jt
let seq = 1;
const p = (price: number, lots: number, side: "buy" | "sell", sec = 0): Print => ({
  tradeNumber: seq++,
  time: `10:0${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`,
  seconds: 36_000 + sec,
  symbol: "KECL",
  price,
  lots,
  value: price * lots * 100,
  side,
});
const book = (offer: [number, number, number][], bid: [number, number, number][] = []): OrderBook =>
  ({
    symbol: "KECL",
    lastPrice: 412,
    offer: offer.map(([price, shares, orders]) => ({ price, shares, orders })),
    bid: bid.map(([price, shares, orders]) => ({ price, shares, orders })),
  }) as unknown as OrderBook;

// 200 buys of 50 lots at 412 (Rp2,06 jt each, Rp412 jt in all) into a 50.000-lot offer wall of 3 orders.
const buys = Array.from({ length: 200 }, (_, i) => p(412, 50, "buy", i % 180));
const sells = Array.from({ length: 10 }, (_, i) => p(410, 20, "sell", i));
const before = book([[412, 5_000_000, 3], [414, 1_000_000, 40]]);
const after = book([[412, 3_500_000, 2], [414, 1_000_000, 40]]);

test("a resting offer wall taken by many small buys is absorption, with the wall and its order count", () => {
  const f = judgeAbsorption([...buys, ...sells], before, after, th);
  assert.ok(f);
  assert.equal(f.restingSide, "offer");
  assert.equal(f.absorbedValue, 412_000_000);
  assert.equal(f.prints, 200);
  assert.equal(f.levels[0].price, 412);
  assert.equal(f.levels[0].ordersBefore, 3);
  const text = absorptionSignal(f).id!.detail.join("\n");
  assert.match(absorptionSignal(f).id!.headline, /KECL: antrean jual besar terserap transaksi kecil/);
  assert.match(text, /💰 Rp 412 jt antrean jual di 412 termakan/);
  assert.match(text, /🧮 Lewat 200 transaksi, median Rp 2 jt, 9\d% beli \(HAKA\)/);
  assert.match(text, /🧱 Antrean awal: 412 50\.000 lot dari 3 order/);
  assert.doesNotMatch(text, /bandar|broker|pelaku/i, "the pattern only, never who");
});

test("a level taken far beyond what was resting shows the top-up", () => {
  const thin = book([[412, 100_000, 5]]);
  const stillThere = book([[412, 200_000, 5]]);
  const f = judgeAbsorption(buys, thin, stillThere, th)!;
  assert.equal(f.levels[0].refill, 1_000_000 + 200_000 - 100_000);
  assert.match(absorptionSignal(f).id!.detail.join("\n"), /🔁 Antrean terisi lagi saat dimakan: 412 \(\+11\.000 lot\)/);
});

test("one print over the whale threshold is a whale, not absorption", () => {
  assert.equal(judgeAbsorption([...buys, p(412, 10_000, "buy")], before, after, th), null);
});

test("buying that walks the price up through many levels is not absorption", () => {
  const walking = Array.from({ length: 200 }, (_, i) => p(400 + 2 * (i % 20), 50, "buy", i % 180));
  assert.equal(judgeAbsorption(walking, before, after, th), null);
});

test("too little taken, too few prints, or no dominant side: nothing", () => {
  assert.equal(judgeAbsorption(buys.slice(0, 100), before, after, th), null, "Rp206 jt is under the Rp400 jt threshold");
  const big = Array.from({ length: 20 }, () => p(412, 500, "buy"));
  assert.equal(judgeAbsorption(big, before, after, th), null, "20 prints is not a crowd");
  const twoWay = [...buys, ...Array.from({ length: 200 }, () => p(410, 50, "sell"))];
  assert.equal(judgeAbsorption(twoWay, before, after, th), null);
});

test("the mirror: a resting bid wall absorbing many small sells", () => {
  const smallSells = Array.from({ length: 200 }, (_, i) => p(410, 50, "sell", i % 180));
  const bidBefore = book([], [[410, 5_000_000, 2]]);
  const bidAfter = book([], [[410, 3_500_000, 2]]);
  const f = judgeAbsorption(smallSells, bidBefore, bidAfter, th)!;
  assert.equal(f.restingSide, "bid");
  assert.match(absorptionSignal(f).id!.headline, /antrean beli besar menyerap transaksi kecil/);
});
