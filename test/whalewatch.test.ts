/**
 * The whale watch loop, replayed with no network and no waiting.
 *
 * Every side effect of `runWhaleWatch` goes through its deps, so these tests drive a scripted clock
 * and a scripted watcher and read back exactly what would have reached Telegram. The failures worth
 * guarding are the silent ones: a watcher that stops reading and goes quiet, a broker block that
 * reads as live, a new day that inherits yesterday's alert budget.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STORE = mkdtempSync(join(tmpdir(), "stockbit-whalewatch-test-"));
process.env.STOCKBIT_FORCE_FILE_STORE = "1";
process.env.STOCKBIT_STORE_DIR = STORE;

import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  runWhaleWatch,
  telegramHtml,
  whaleText,
  brokerContextLines,
  lastSessionBroker,
  elapsedTradingSeconds,
  wibClock,
  type WhaleWatchDeps,
} from "../src/live/whalewatch.ts";
import type { PassResult } from "../src/live/watcher.ts";
import type { Signal } from "../src/live/signals.ts";
import type { BandarContext } from "../src/live/bandar.ts";

after(() => rmSync(STORE, { recursive: true, force: true }));

/* ------------------------------- fixtures ------------------------------- */

/** 10:00 WIB on a Wednesday. */
const OPEN = new Date("2026-11-25T03:00:00Z");

const surge: Signal = {
  kind: "value-surge",
  symbol: "TEST",
  severity: "alert",
  surprise: 2.4,
  headline: "TEST: Rp 2.10 bn in 60s across 4 prints",
  detail: ["Average print Rp 525.0 jt vs Rp 40.0 jt for the session — 13.1x."],
  priceBucket: 100,
  at: OPEN.getTime(),
  id: {
    headline: "TEST: transaksi besar masuk",
    detail: ["Rp 2,10 M berpindah tangan dalam 60 detik lewat 4 transaksi."],
  },
};

function pass(over: Partial<PassResult> = {}): PassResult {
  return {
    at: OPEN.getTime(),
    symbolsSeen: 100,
    deltas: [],
    signals: [],
    engine: { emitted: [], suppressed: [], marketWide: null },
    booksRead: [],
    errors: [],
    ...over,
  };
}

interface Harness {
  deps: WhaleWatchDeps;
  sent: string[];
  events: Record<string, unknown>[];
  watchersMade: () => number;
}

/**
 * A harness whose clock advances by `stepMs` on every sleep, and whose watcher answers from a script.
 * A script entry that is an Error is thrown from `pass`.
 */
function harness(
  script: (PassResult | Error)[],
  opts: { start?: Date; stepMs?: number; inWindow?: (d: Date) => boolean; context?: WhaleWatchDeps["brokerContext"]; sendError?: string } = {},
): Harness {
  let clock = (opts.start ?? OPEN).getTime();
  let i = 0;
  let made = 0;
  const sent: string[] = [];
  const events: Record<string, unknown>[] = [];
  const deps: WhaleWatchDeps = {
    newWatcher: () => {
      made++;
      return {
        pass: async () => {
          const next = script[i++];
          if (next instanceof Error) throw next;
          return next;
        },
      };
    },
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += opts.stepMs ?? ms;
    },
    inWindow: opts.inWindow ?? (() => true),
    send: async (text) => {
      sent.push(text);
      return opts.sendError ?? null;
    },
    brokerContext: opts.context,
    record: (e) => events.push(e),
    stopped: () => i >= script.length,
    isAuthError: (err) => err instanceof Error && err.message === "auth",
  };
  return { deps, sent, events, watchersMade: () => made };
}

/* ------------------------------- the loop ------------------------------- */

test("an emitted signal reaches Telegram once, with its headline and level, and no clock of its own", async () => {
  const h = harness([pass({ deltas: null, reason: "first-poll" }), pass({ signals: [surge], engine: { emitted: [surge], suppressed: [], marketWide: null } })]);
  const summary = await runWhaleWatch(h.deps, { intervalMs: 60_000, sendAnomalies: true });

  assert.equal(summary.alertsSent, 1);
  assert.equal(h.sent.length, 1);
  // Unconfirmed on the tape, a value surge is an anomaly and says so; 🐋 is kept for confirmed whales.
  assert.match(h.sent[0], /^<b>📈 Anomali · TEST: transaksi besar masuk<\/b>/);
  assert.match(h.sent[0], /Rp 2,10 M berpindah tangan/);
  assert.match(h.sent[0], /\nLevel: 🟧 <b>Penting<\/b>\n/);
  assert.doesNotMatch(h.sent[0], /WIB/, "Telegram stamps the message; the text carries no clock");
  assert.match(h.sent[0], /<i>Bukan rekomendasi beli atau jual\.<\/i>/);
  assert.match(h.sent[0], /Bukan rekomendasi beli atau jual/);
  assert.doesNotMatch(h.sent[0], /bn in 60s/, "the Indonesian text replaces the English, it is not appended");
  const alert = h.events.find((e) => e.type === "alert");
  assert.equal(alert?.delivered, "sent");
});

test("detected but suppressed signals are logged, never sent", async () => {
  const h = harness([pass({ signals: [surge], engine: { emitted: [], suppressed: [{ signal: surge, emitted: false, reason: "cooldown" }], marketWide: null } })]);
  await runWhaleWatch(h.deps, { intervalMs: 60_000, sendAnomalies: true });
  assert.equal(h.sent.length, 0);
  const p = h.events.find((e) => e.type === "pass");
  assert.equal(p?.detected, 1);
  assert.equal(p?.emitted, 0);
});

test("a market-wide trip is one message, not one per symbol", async () => {
  const mw = { kind: "value-surge" as const, count: 60, universe: 100, note: "60 of 100 symbols tripped value-surge at once — that is the market, not a stock." };
  const h = harness([pass({ engine: { emitted: [], suppressed: [], marketWide: mw } })]);
  await runWhaleWatch(h.deps, { intervalMs: 60_000, sendAnomalies: true });
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0], /serentak di 60 dari 100 saham/);
});

test("an expired session sends one message and ends the loop as auth", async () => {
  const h = harness([pass(), new Error("auth"), pass({ engine: { emitted: [surge], suppressed: [], marketWide: null } })]);
  const summary = await runWhaleWatch(h.deps, { intervalMs: 60_000, sendAnomalies: true });
  assert.equal(summary.ended, "auth");
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0], /mode maintenance/);
  assert.match(h.sent[0], /aktif lagi setelah ada pemberitahuan berikutnya/);
  assert.doesNotMatch(h.sent[0], /stockbit|login|admin/i, "the group gets a neutral notice, not the chore");
});

test("after a maintenance stop, the first good pass of the next run tells the group it is back, once", async () => {
  let flagged = false;
  const maintenance = { pending: () => flagged, set: () => { flagged = true; }, clear: () => { flagged = false; } };
  const down = harness([new Error("auth")]);
  down.deps.maintenance = maintenance;
  await runWhaleWatch(down.deps, { intervalMs: 60_000, sendAnomalies: true });
  assert.equal(flagged, true);

  const up = harness([pass(), pass()]);
  up.deps.maintenance = maintenance;
  await runWhaleWatch(up.deps, { intervalMs: 60_000, sendAnomalies: true });
  assert.equal(up.sent.filter((t) => /aktif kembali/.test(t)).length, 1);
  assert.equal(flagged, false);
});

test("repeated failures announce an outage once, then announce recovery", async () => {
  const boom = () => new Error("HTTP 502");
  const h = harness([boom(), boom(), boom(), boom(), boom(), pass()]);
  await runWhaleWatch(h.deps, { intervalMs: 60_000, sendAnomalies: true, failureNotice: 3 });
  assert.equal(h.sent.length, 2, h.sent.join("\n---\n"));
  assert.match(h.sent[0], /gagal membaca data pasar 3 kali berturut-turut/);
  assert.match(h.sent[0], /BUKAN berarti pasar sepi/);
  assert.match(h.sent[1], /bisa membaca data pasar lagi/);
  assert.equal(h.events.filter((e) => e.type === "pass-failed").length, 5);
});

test("an empty market before the open is logged but never announced as an outage", async () => {
  // 2026-11-26: top-stock was empty through the 08:45 pre-opening, and the group was told the
  // watcher could not see the market fifteen minutes before it opened.
  const empty = () => new Error("top-stock returned no readable rows");
  const h = harness([empty(), empty(), empty(), empty(), pass()]);
  let n = 0;
  h.deps.failureCounts = () => n++ >= 4;
  await runWhaleWatch(h.deps, { intervalMs: 60_000, sendAnomalies: true, failureNotice: 3 });
  assert.deepEqual(h.sent, [], h.sent.join("\n---\n"));
  const failed = h.events.filter((e) => e.type === "pass-failed");
  assert.equal(failed.length, 4);
  assert.ok(failed.every((e) => e.counted === false));
});

test("once trading is on, the same failures do count", async () => {
  const boom = () => new Error("HTTP 502");
  const h = harness([boom(), boom(), boom(), pass()]);
  h.deps.failureCounts = () => true;
  await runWhaleWatch(h.deps, { intervalMs: 60_000, sendAnomalies: true, failureNotice: 3 });
  assert.equal(h.sent.length, 2);
  assert.match(h.sent[0], /gagal membaca data pasar 3 kali/);
});

test("a failed Telegram send is recorded, and does not stop the next alert", async () => {
  const e = { emitted: [surge, { ...surge, symbol: "OTHER" }], suppressed: [], marketWide: null };
  const h = harness([pass({ engine: e })], { sendError: "HTTP 429" });
  const summary = await runWhaleWatch(h.deps, { intervalMs: 60_000, sendAnomalies: true });
  assert.equal(h.sent.length, 2);
  assert.equal(summary.sendFailures, 2);
  const alerts = h.events.filter((x) => x.type === "alert");
  assert.deepEqual(alerts.map((a) => a.delivered), ["failed", "failed"]);
  assert.equal(alerts[0].deliveryError, "HTTP 429");
});

test("outside the polling window nothing is polled, and closing is recorded once", async () => {
  // Window open for the first two minutes, then shut.
  const closeAt = OPEN.getTime() + 2 * 60_000;
  const h = harness([pass(), pass(), pass()], { inWindow: (d) => d.getTime() < closeAt || d.getTime() >= closeAt + 10 * 60_000 });
  await runWhaleWatch(h.deps, { intervalMs: 60_000, sendAnomalies: true, idleMs: 5 * 60_000 });
  const types = h.events.map((e) => e.type);
  assert.deepEqual(types, ["session-started", "pass", "pass", "session-closed", "session-started", "pass"]);
});

test("the recap goes once at the close, from the session's day, and not at all with recap off", async () => {
  const closeAt = OPEN.getTime() + 2 * 60_000;
  const window = (d: Date) => d.getTime() < closeAt;
  const days: string[] = [];
  // The script runs out after two passes; one more pass slot keeps the loop alive past the close.
  const h = harness([pass(), pass(), pass()], { inWindow: window });
  h.deps.recap = (day, part) => {
    days.push(`${day} ${part}`);
    return "🧾 Rekap harian whale watch · Rabu, 25 Nov 2026\n\nBukan rekomendasi beli atau jual.";
  };
  let idle = 0;
  h.deps.stopped = () => idle >= 3;
  const sleep = h.deps.sleep;
  h.deps.sleep = async (ms) => {
    if (h.deps.now().getTime() >= closeAt) idle++;
    await sleep(ms);
  };
  await runWhaleWatch(h.deps, { intervalMs: 60_000, idleMs: 60_000 });
  assert.deepEqual(days, ["2026-11-25 day"], "built once, for the day that closed");
  assert.equal(h.sent.filter((t) => t.includes("Rekap harian whale watch")).length, 1);
  assert.ok(h.events.some((e) => e.type === "recap" && e.day === "2026-11-25" && e.delivered === "sent"));

  const off = harness([pass(), pass(), pass()], { inWindow: window });
  let built = 0;
  off.deps.recap = () => {
    built++;
    return "x\ny";
  };
  let offIdle = 0;
  off.deps.stopped = () => offIdle >= 3;
  const offSleep = off.deps.sleep;
  off.deps.sleep = async (ms) => {
    if (off.deps.now().getTime() >= closeAt) offIdle++;
    await offSleep(ms);
  };
  await runWhaleWatch(off.deps, { intervalMs: 60_000, recap: false });
  assert.equal(built, 0);
});

test("the session-1 recap goes once at the break, and not from a watcher started during the break", async () => {
  // Session 1 for two passes, then the break for three, then session 2.
  const breakAt = OPEN.getTime() + 2 * 60_000;
  const breakEnd = breakAt + 3 * 60_000;
  const isBreak = (d: Date) => d.getTime() >= breakAt && d.getTime() < breakEnd;
  const parts: string[] = [];
  const h = harness([pass(), pass(), pass(), pass(), pass(), pass(), pass()]);
  h.deps.isBreak = isBreak;
  h.deps.recap = (day, part) => {
    parts.push(`${day} ${part}`);
    return "🧾 Rekap sesi 1 whale watch · Rabu, 25 Nov 2026\n\nBukan rekomendasi beli atau jual.";
  };
  await runWhaleWatch(h.deps, { intervalMs: 60_000 });
  assert.deepEqual(parts, ["2026-11-25 session-1"]);
  assert.ok(h.events.some((e) => e.type === "recap" && e.part === "session-1" && e.delivered === "sent"));

  const late = harness([pass(), pass(), pass()], { start: new Date(breakAt) });
  late.deps.isBreak = isBreak;
  let built = 0;
  late.deps.recap = () => {
    built++;
    return "x\ny";
  };
  await runWhaleWatch(late.deps, { intervalMs: 60_000 });
  assert.equal(built, 0, "it watched none of session 1");
});

test("a watcher started after the close sends no recap, and a recap that throws is only logged", async () => {
  const late = harness([pass()], { inWindow: () => false });
  let built = 0;
  late.deps.recap = () => {
    built++;
    return "x\ny";
  };
  let n = 0;
  late.deps.stopped = () => n++ >= 2;
  await runWhaleWatch(late.deps, { intervalMs: 60_000 });
  assert.equal(built, 0, "no session was watched, so there is nothing to recap");

  const closeAt = OPEN.getTime() + 60_000;
  const h = harness([pass(), pass()], { inWindow: (d) => d.getTime() < closeAt });
  h.deps.recap = () => {
    throw new Error("log unreadable");
  };
  let idle = 0;
  h.deps.stopped = () => idle >= 2;
  const sleep = h.deps.sleep;
  h.deps.sleep = async (ms) => {
    if (h.deps.now().getTime() >= closeAt) idle++;
    await sleep(ms);
  };
  await runWhaleWatch(h.deps, { intervalMs: 60_000 });
  assert.ok(h.events.some((e) => e.type === "recap-failed" && e.error === "log unreadable"));
  assert.equal(h.sent.length, 0);
});

test("a whale alert gets the support/resistance line under its headline, logged; a failure costs only the line", async () => {
  const w: Signal = { ...surge, kind: "whale", symbol: "BUMI", place: { price: 130, aggressor: "buy" } };
  const h = harness([pass({ engine: { emitted: [w, { ...w, symbol: "FAIL" }, surge], suppressed: [], marketWide: null } })]);
  const asked: string[] = [];
  h.deps.placeLine = async (symbol, price, aggressor) => {
    asked.push(`${symbol} ${price} ${aggressor}`);
    if (symbol === "FAIL") throw new Error("bars unreadable");
    return { line: "📍 HAKA di resistance 131 (high 20 hari, jarak -0,8%)", position: "di resistance" };
  };
  await runWhaleWatch(h.deps, { intervalMs: 60_000, sendAnomalies: true });
  assert.deepEqual(asked, ["BUMI 130 buy", "FAIL 130 buy"], "an anomaly carries no place and is not asked about");
  assert.match(h.sent[0], /^<b>🐋 TEST: transaksi besar masuk<\/b>\n📍 🟢 <b>HAKA<\/b> di resistance 131/);
  assert.doesNotMatch(h.sent[1], /📍/);
  const bumi = h.events.find((e) => e.type === "alert" && e.symbol === "BUMI");
  assert.equal(bumi?.position, "di resistance");
  assert.ok(h.events.some((e) => e.type === "levels-failed" && e.symbol === "FAIL"));
});

test("a whale alert and a follow-up log the value they counted, for the recap", async () => {
  const w: Signal = { ...surge, kind: "whale", symbol: "BUMI", facts: { direction: "buy", buyValue: 9e9, sellValue: 1e9 } };
  const h = harness([
    pass({
      engine: { emitted: [w], suppressed: [], marketWide: null },
      followUps: [{ symbol: "BUMI", text: "🐋 BUMI lanjutan: beli (HAKA)\n💰 Rp 5 M lagi", facts: { direction: "buy", buyValue: 5e9, sellValue: 0 } }],
    }),
  ]);
  h.deps.labelFor = () => "📌 Posisi Aktif AlfeySaham";
  await runWhaleWatch(h.deps, { intervalMs: 60_000 });
  const alert = h.events.find((e) => e.type === "alert");
  const fu = h.events.find((e) => e.type === "whale-follow");
  assert.deepEqual(alert?.facts, { direction: "buy", buyValue: 9e9, sellValue: 1e9 });
  assert.deepEqual(fu?.facts, { direction: "buy", buyValue: 5e9, sellValue: 0 });
  assert.equal(fu?.label, "📌 Posisi Aktif AlfeySaham");
});

test("a new trading day gets a fresh watcher, so yesterday's alert budget does not carry over", async () => {
  // Each sleep jumps a whole day.
  const h = harness([pass(), pass(), pass()], { stepMs: 24 * 3600_000 });
  await runWhaleWatch(h.deps, { intervalMs: 60_000, sendAnomalies: true });
  assert.equal(h.watchersMade(), 3);
});

test("broker context is fetched once per symbol per day and a failure costs only the block", async () => {
  let calls = 0;
  const e = { emitted: [surge], suppressed: [], marketWide: null };
  const h = harness([pass({ engine: e }), pass({ engine: e })], {
    context: async () => {
      calls++;
      throw new Error("HTTP 500");
    },
  });
  await runWhaleWatch(h.deps, { intervalMs: 60_000, sendAnomalies: true });
  assert.equal(calls, 1);
  assert.equal(h.sent.length, 2, "both alerts still went out");
  assert.doesNotMatch(h.sent[0], /Data broker/);
  assert.ok(h.events.some((x) => x.type === "context-failed"));
});

/* ------------------------------- the words ------------------------------- */

const ctx = (over: Partial<BandarContext> = {}): BandarContext => ({
  symbol: "TEST",
  from: "2026-11-24",
  to: "2026-11-24",
  endOfDay: true,
  buyers: [
    { code: "AA", investor: "foreign", netLots: 1000, netValueIdr: 1e9, avgPrice: 1000, freq: 4, lotsPerTrade: 250, profile: "institution-like" },
  ],
  sellers: [
    { code: "BB", investor: "local", netLots: -900, netValueIdr: -9e8, avgPrice: 1000, freq: 300, lotsPerTrade: 3, profile: "retail-like" },
  ],
  labels: [{ scope: "top3", label: "Acc", amountIdr: 1e9, percent: 12 }],
  degraded: false,
  degradedReason: null,
  lines: [
    "Biggest buyer AA (foreign): 1,000 lots, Rp 1.00 bn, 4 trades — 250 lots each, institution-like.",
    "Biggest seller BB (local): -900 lots, Rp -0.90 bn, 300 trades — 3 lots each, retail-like.",
    "Retail/institution split uses |netLots|/freq with our own boundaries.",
    "End-of-day data. Broker codes are closed during live trading, so this is never a real-time signal.",
  ],
  ...over,
});

test("the broker block names its date and says it is not live", () => {
  const lines = brokerContextLines(ctx());
  assert.ok(lines);
  assert.match(lines[0], /^Data broker 24 Nov 2026 \(data akhir hari, BUKAN live\):$/);
  assert.match(lines[1], /Pembeli terbesar: AA \(asing\), 1\.000 lot, Rp 1,00 M, pola institusi/);
  assert.match(lines[2], /Penjual terbesar: BB \(lokal\), 900 lot, Rp 900 jt, pola ritel/, "sell magnitudes, not the wire's negative sign");
  assert.match(lines[3], /3 broker teratas: Acc/);
  const text = whaleText(surge, OPEN, lines);
  assert.ok(text.indexOf("BUKAN live") > text.indexOf(surge.id!.headline), "context comes after the live measurement");
});

test("the Telegram text names no data provider, so the alert reads as a market observation", () => {
  const text = whaleText(surge, OPEN, brokerContextLines(ctx()));
  assert.doesNotMatch(text, /stockbit/i);
});

test("a signal without Indonesian text still sends, in English", () => {
  const { id: _drop, ...english } = surge;
  assert.match(whaleText(english, OPEN, null), /Rp 2\.10 bn in 60s/);
});

test("a degraded or empty summary adds no block at all", () => {
  assert.equal(brokerContextLines(null), null);
  assert.equal(brokerContextLines(ctx({ degraded: true, degradedReason: "No broker rows came back." })), null);
  assert.equal(brokerContextLines(ctx({ buyers: [], sellers: [], labels: [] })), null);
});

test("the clock helpers speak WIB", () => {
  assert.equal(wibClock(OPEN), "10:00:00");
  assert.equal(elapsedTradingSeconds(OPEN), 3600);
  assert.equal(elapsedTradingSeconds(new Date("2026-11-25T01:00:00Z")), 60, "before the open floors at a minute");
});

test("the Telegram text escapes everything, bolds the headline, marks the level and HAKA/HAKI", () => {
  const html = telegramHtml("🐋 X <b>&: order beli besar (HAKA)\n\n💰 jual (HAKI)\n\nLevel: Sangat penting\nBukan rekomendasi beli atau jual.");
  const [head, , body, , level, foot] = html.split("\n");
  assert.equal(head, "<b>🐋 X &lt;b&gt;&amp;: order beli besar (🟢 HAKA)</b>", "escaped, and no tag nested in the bold");
  assert.equal(body, "💰 jual (🔴 <b>HAKI</b>)");
  assert.equal(level, "Level: 🟥 <b>Sangat penting</b>");
  assert.equal(foot, "<i>Bukan rekomendasi beli atau jual.</i>");
  assert.equal(telegramHtml("✅ Satu baris."), "✅ Satu baris.", "a one-line notice is left plain");
  assert.equal(telegramHtml("🐋 A lanjutan: beli (HAKA)\n💰 Rp 1 jt"), "<b>🐋 A lanjutan: beli (🟢 HAKA)</b>\n💰 Rp 1 jt");
});

test("a follow-up gets the AlfeySaham label under its headline, and a failed label refresh is only logged", async () => {
  const h = harness([pass({ followUps: [{ symbol: "AIMS", text: "🐋 AIMS lanjutan: beli (HAKA)\n💰 Rp 1 jt lagi" }] })]);
  h.deps.labelFor = (s) => (s === "AIMS" ? "📋 Kandidat per 26 Nov 2026" : null);
  h.deps.refreshLabels = async () => "alfey list: HTTP 500";
  await runWhaleWatch(h.deps, { intervalMs: 60_000, sendAnomalies: true });
  assert.equal(h.sent[0], "<b>🐋 AIMS lanjutan: beli (🟢 HAKA)</b>\n<b>📋 Kandidat per 26 Nov 2026</b>\n💰 Rp 1 jt lagi");
  assert.ok(h.events.some((e) => e.type === "labels-failed"));
});

test("the broker context is the last completed session: LATEST, unless LATEST is already today", async () => {
  const asked: string[] = [];
  const day = (d: string) => ({ ...ctx(), from: d, to: d });
  const during = await lastSessionBroker("2026-11-27", async (p) => {
    asked.push(p);
    return p === "LATEST" ? day("2026-11-26") : day("2026-11-25");
  });
  assert.equal(during?.to, "2026-11-26", "during the session LATEST is yesterday's session, not two days back");
  assert.deepEqual(asked, ["LATEST"]);

  const afterClose = await lastSessionBroker("2026-11-27", async (p) => (p === "LATEST" ? day("2026-11-27") : day("2026-11-26")));
  assert.equal(afterClose?.to, "2026-11-26");
  const degraded = await lastSessionBroker("2026-11-27", async (p) => (p === "LATEST" ? { ...day("2026-11-26"), degraded: true } : day("2026-11-25")));
  assert.equal(degraded?.to, "2026-11-25");
});

test("by default anomalies are logged, not sent; a whale is still sent", async () => {
  const whale: Signal = { ...surge, kind: "whale", id: { headline: "TEST: order beli besar (HAKA)", detail: [] } };
  const h = harness([pass({ engine: { emitted: [surge, whale], suppressed: [], marketWide: null } })]);
  await runWhaleWatch(h.deps, { intervalMs: 60_000 });
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0], /order beli besar/);
  const logged = h.events.filter((e) => e.type === "alert").map((e) => [e.kind, e.delivered]);
  assert.deepEqual(logged, [["value-surge", "log-only"], ["whale", "sent"]]);
});

test("absorption is sent marked as a trial and logged; sendCalibrating false keeps it to the log", async () => {
  const absorbed: Signal = { ...surge, kind: "absorption", id: { headline: "TEST: antrean jual besar terserap transaksi kecil", detail: [] } };
  const loud = harness([pass({ engine: { emitted: [absorbed], suppressed: [], marketWide: null } })]);
  await runWhaleWatch(loud.deps, { intervalMs: 60_000 });
  assert.equal(loud.sent.length, 1);
  assert.match(loud.sent[0], /^<b>🧽 Uji coba · TEST: antrean jual besar terserap transaksi kecil<\/b>/);
  assert.match(loud.sent[0], /<i>🧪 Sinyal uji coba: ambangnya belum final dan masih dikalibrasi\.<\/i>/);
  assert.equal(loud.events.find((e) => e.type === "alert")?.delivered, "sent", "logged as well");
  const quiet = harness([pass({ engine: { emitted: [absorbed], suppressed: [], marketWide: null } })]);
  await runWhaleWatch(quiet.deps, { intervalMs: 60_000, sendCalibrating: false });
  assert.equal(quiet.sent.length, 0);
  assert.equal(quiet.events.find((e) => e.type === "alert")?.delivered, "log-only");
});
