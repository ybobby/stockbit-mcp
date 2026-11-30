/**
 * The end-of-day recap, built from the log's events.
 *
 * What must hold: whales are ranked by the money their alerts and follow-ups counted, the side
 * shown is the aggressor (never a buyer), a quiet day still says something, a restart's split log
 * still reads as one day, and nothing from another day or from a dry run leaks in.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { dailyRecapText, readDayEvents, RECAP_TOP } from "../src/live/recap.ts";
import { telegramHtml } from "../src/live/whalewatch.ts";

const DIR = mkdtempSync(join(tmpdir(), "stockbit-recap-test-"));
after(() => rmSync(DIR, { recursive: true, force: true }));

const DAY = "2026-11-30"; // a Monday
const at = (hhmm: string) => new Date(`${DAY}T${hhmm}:00+07:00`).toISOString();

const whale = (symbol: string, buy: number, sell: number, extra: Record<string, unknown> = {}) => ({
  type: "alert",
  at: at("10:00"),
  symbol,
  kind: "whale",
  facts: { direction: buy > sell ? "buy" : "sell", buyValue: buy, sellValue: sell },
  delivered: "sent",
  ...extra,
});
const follow = (symbol: string, buy: number, sell: number) => ({
  type: "whale-follow",
  at: at("10:30"),
  symbol,
  facts: { direction: "buy", buyValue: buy, sellValue: sell },
  delivered: "sent",
});

test("whales are ranked by the value their alerts and follow-ups counted, with the aggressor side", () => {
  const text = dailyRecapText(
    [
      whale("BUMI", 9e9, 1e9),
      follow("BUMI", 5e9, 0),
      whale("TEBE", 1e9, 4e9),
      whale("KRAS", 1e9, 1e9),
      { type: "alert", at: at("11:00"), symbol: "PART", kind: "book-imbalance", delivered: "log-only" },
    ],
    DAY,
  );
  const lines = text.split("\n");
  assert.equal(lines[0], "🧾 Rekap harian whale watch · Senin, 30 Nov 2026");
  assert.ok(lines.includes("🐋 3 alert whale di 3 saham, 1 pesan lanjutan"));
  assert.ok(lines.includes("⚖️ HAKA dominan di 1 saham, HAKI dominan di 1 saham, dua arah 1 saham"));
  const ranked = lines.filter((l) => /^\d+\. /.test(l));
  assert.deepEqual(ranked, [
    "1. BUMI: Rp 15,00 M, HAKA 93% · 1 alert, 1 lanjutan",
    "2. TEBE: Rp 5,00 M, HAKI 80% · 1 alert",
    "3. KRAS: Rp 2,00 M, dua arah · 1 alert",
  ]);
  assert.doesNotMatch(text, /PART/, "an anomaly kept to the log is not a whale");
  assert.match(text, /angkanya perkiraan/);
  assert.equal(lines.at(-1), "Bukan rekomendasi beli atau jual.");
});

test("the recap names the AlfeySaham label, the absorption trial and any outage", () => {
  const text = dailyRecapText(
    [
      whale("ADRO", 3e9, 0, { label: "📌 Posisi Aktif AlfeySaham" }),
      { type: "alert", at: at("13:00"), symbol: "KRAS", kind: "absorption", delivered: "sent" },
      { type: "alert", at: at("14:00"), symbol: "KRAS", kind: "absorption", delivered: "sent" },
      { type: "alert", at: at("14:10"), symbol: "TEBE", kind: "absorption", delivered: "sent" },
      { type: "outage", at: at("11:00"), consecutive: 3 },
    ],
    DAY,
  );
  assert.match(text, /1\. ADRO: Rp 3,00 M, HAKA 100% · 1 alert · Posisi Aktif AlfeySaham/);
  assert.match(text, /🧽 Antrean terserap \(uji coba\): 3 sinyal di 2 saham\nTerbanyak: KRAS 2x, TEBE 1x\n/);
  assert.match(text, /sempat gagal membaca data pasar 1 kali/);
});

test("a quiet day still sends a recap, so silence at the close never reads as a stopped watcher", () => {
  const text = dailyRecapText([], DAY);
  assert.match(text, /Tidak ada whale yang terdeteksi hari ini/);
  assert.doesNotMatch(text, /perkiraan/, "no sums, no caveat about sums");
});

test("the session-1 recap says so in its title and on a quiet morning", () => {
  assert.match(dailyRecapText([whale("BUMI", 1e9, 0)], DAY, "session-1"), /^🧾 Rekap sesi 1 whale watch · Senin, 30 Nov 2026\n/);
  assert.match(dailyRecapText([], DAY, "session-1"), /Tidak ada whale yang terdeteksi di sesi 1\./);
});

test("past the top ten the rest are counted in one line", () => {
  const events = Array.from({ length: RECAP_TOP + 3 }, (_, i) => whale(`S${String(i).padStart(2, "0")}`, (i + 1) * 1e9, 0));
  const text = dailyRecapText(events, DAY);
  assert.equal(text.split("\n").filter((l) => /^\d+\. /.test(l)).length, RECAP_TOP);
  assert.match(text, /\.\.\.dan 3 saham lain/);
});

test("a long absorption list is cut to the top ten, and a stock with only follow-ups shows no zero alerts", () => {
  const events = [
    ...Array.from({ length: RECAP_TOP + 2 }, (_, i) => ({ type: "alert", at: at("13:00"), symbol: `A${String(i).padStart(2, "0")}`, kind: "absorption" })),
    follow("DGNS", 1e9, 0),
  ];
  const text = dailyRecapText(events, DAY);
  assert.match(text, /12 sinyal di 12 saham/);
  assert.match(text, /A09 1x, dan 2 saham lain/);
  assert.doesNotMatch(text, /A10 1x/);
  assert.match(text, /1\. DGNS: Rp 1,00 M, HAKA 100% · 1 lanjutan/);
  assert.doesNotMatch(text, /· 0 alert/);
});

test("an alert from before values were logged is counted but not given a made-up value", () => {
  const text = dailyRecapText([{ type: "alert", at: at("10:00"), symbol: "OLD", kind: "whale", delivered: "sent" }], DAY);
  assert.match(text, /1\. OLD: nilai tidak tercatat · 1 alert/);
  assert.doesNotMatch(text, /HAKA dominan/);
});

test("in Telegram the headline is bold, HAKA and HAKI get their marks, and the caveats are italic", () => {
  const html = telegramHtml(dailyRecapText([whale("BUMI", 9e9, 1e9), whale("TEBE", 0, 2e9)], DAY));
  assert.match(html, /^<b>🧾 Rekap harian whale watch · Senin, 30 Nov 2026<\/b>/);
  assert.match(html, /1\. BUMI: Rp 10,00 M, 🟢 <b>HAKA<\/b> 90%/);
  assert.match(html, /2\. TEBE: Rp 2,00 M, 🔴 <b>HAKI<\/b> 100%/);
  assert.match(html, /<i>Nilai per saham dijumlah/);
  assert.match(html, /<i>Bukan rekomendasi beli atau jual\.<\/i>$/);
});

test("the log is read for one WIB day, one mode, and a torn line costs only itself", () => {
  const path = join(DIR, "whale-alerts.log");
  const lines = [
    whale("YDAY", 1e9, 0, { at: new Date("2026-11-27T08:00:00Z").toISOString() }),
    whale("EARLY", 1e9, 0, { at: "2026-11-29T23:30:00Z" }), // 06:30 WIB on the 30th
    whale("LATE", 1e9, 0, { at: "2026-11-30T17:30:00Z" }), // 00:30 WIB on 1 Dec
    whale("DRY", 1e9, 0, { dryRun: true }),
    whale("BUMI", 1e9, 0),
  ].map((e) => JSON.stringify(e));
  writeFileSync(path, `${lines.join("\n")}\n{"type":"alert","at":"2026-11-30T`, "utf8");
  assert.deepEqual(readDayEvents(path, DAY).map((e) => e.symbol), ["EARLY", "BUMI"]);
  assert.deepEqual(readDayEvents(path, DAY, true).map((e) => e.symbol), ["DRY"]);
  assert.deepEqual(readDayEvents(join(DIR, "missing.log"), DAY), []);
});
