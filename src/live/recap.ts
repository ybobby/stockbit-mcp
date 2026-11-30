/**
 * The recaps: one message at the midday break that sums up session 1, and one at the close that sums
 * up the whole day (owner, 2026-11-30).
 *
 * On 27 Nov the group got 446 messages. Even at the current thresholds a busy day is dozens, and
 * nobody scrolls back through them at four in the afternoon to see which stocks mattered. The recap
 * is that scroll, done once: whales by stock, ranked by the money they counted, which side was
 * aggressive, the follow-ups, and the absorption trial.
 *
 * It is built from the log (`whale-alerts.log`), not from memory, so a watcher restarted at the
 * Friday break still recaps the whole day. It reads only what the alerts themselves recorded, and
 * claims no more than they did: the aggressor side, never a buyer.
 *
 * ## The values are an estimate
 *
 * Each whale alert and follow-up records the value its finding counted. Summing them per stock
 * double-counts where two findings read overlapping stretches of tape, which a re-alert later in
 * the day can do. The message says the figure is an estimate rather than pretend to an exactness
 * the log cannot give.
 */
import { existsSync, readFileSync } from "node:fs";
import { wibTodayIso } from "../core/sessionclock.js";
import { numId, rupiahId, type WhaleFacts } from "./signals.js";
import { DISCLAIMER, RECAP_ESTIMATE_NOTE, tanggal, type RecapPart } from "./whalewatch.js";

/** Stocks listed by name; the rest are counted in one line. */
export const RECAP_TOP = 10;
/** The aggregate side share that makes a stock HAKA- or HAKI-dominant, as for a single finding. */
const DOMINANCE = 0.7;

const HARI = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"];

type Event = Record<string, unknown>;

/** The log's events whose `at` falls on this WIB date, from this mode (dry run or real). */
export function readDayEvents(path: string, day: string, dryRun = false): Event[] {
  if (!existsSync(path)) return [];
  const out: Event[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let e: Event;
    try {
      e = JSON.parse(line) as Event;
    } catch {
      continue; // a torn last line from a crash costs that line only
    }
    if (typeof e.at !== "string") continue;
    const at = new Date(e.at);
    if (Number.isNaN(at.getTime()) || wibTodayIso(at) !== day) continue;
    if (Boolean(e.dryRun) !== dryRun) continue;
    out.push(e);
  }
  return out;
}

interface StockDay {
  symbol: string;
  alerts: number;
  follows: number;
  buy: number;
  sell: number;
  /** Whether any of its events recorded a value. Logs from before 30 Nov 2026 did not. */
  valued: boolean;
  label: string | null;
}

function factsOf(e: Event): WhaleFacts | null {
  const f = e.facts as Partial<WhaleFacts> | undefined;
  if (!f || typeof f.buyValue !== "number" || typeof f.sellValue !== "number") return null;
  return f as WhaleFacts;
}

/** "Posisi Aktif AlfeySaham" / "Kandidat per 27 Nov" from the label line, without its mark. */
function shortLabel(label: unknown): string | null {
  if (typeof label !== "string" || !label.trim()) return null;
  return label.replace(/^\p{Extended_Pictographic}️?\s*/u, "").trim();
}

function sideText(s: StockDay): string {
  const total = s.buy + s.sell;
  if (!s.valued || total <= 0) return "nilai tidak tercatat";
  const share = Math.max(s.buy, s.sell) / total;
  const side = share < DOMINANCE ? "dua arah" : s.buy >= s.sell ? `HAKA ${numId(share * 100)}%` : `HAKI ${numId(share * 100)}%`;
  return `${rupiahId(total)}, ${side}`;
}

/**
 * The recap message for one WIB date, in plain text (`telegramHtml` adds the bold and the marks at
 * the send). Always a message, even on a quiet day: silence at the close would read as a watcher
 * that stopped.
 */
export function dailyRecapText(events: Event[], day: string, part: RecapPart = "day"): string {
  const stocks = new Map<string, StockDay>();
  const absorption = new Map<string, number>();
  let outages = 0;
  const stock = (symbol: string): StockDay => {
    let s = stocks.get(symbol);
    if (!s) {
      s = { symbol, alerts: 0, follows: 0, buy: 0, sell: 0, valued: false, label: null };
      stocks.set(symbol, s);
    }
    return s;
  };

  for (const e of events) {
    const symbol = typeof e.symbol === "string" ? e.symbol : null;
    if (e.type === "outage") outages++;
    if (!symbol) continue;
    const isWhale = e.type === "alert" && e.kind === "whale";
    const isFollow = e.type === "whale-follow";
    if (e.type === "alert" && e.kind === "absorption") absorption.set(symbol, (absorption.get(symbol) ?? 0) + 1);
    if (!isWhale && !isFollow) continue;
    const s = stock(symbol);
    if (isWhale) s.alerts++;
    else s.follows++;
    const f = factsOf(e);
    if (f) {
      s.buy += f.buyValue;
      s.sell += f.sellValue;
      s.valued = true;
    }
    s.label = shortLabel(e.label) ?? s.label;
  }

  const weekday = HARI[new Date(`${day}T12:00:00Z`).getUTCDay()] ?? "";
  // Session 1 is summed at the break; the close sums the whole day, session 1 included.
  const title = part === "session-1" ? "Rekap sesi 1 whale watch" : "Rekap harian whale watch";
  const lines = [`🧾 ${title} · ${weekday}, ${tanggal(day)}`, ""];

  const list = [...stocks.values()].filter((s) => s.alerts > 0 || s.follows > 0);
  const alerts = list.reduce((n, s) => n + s.alerts, 0);
  const follows = list.reduce((n, s) => n + s.follows, 0);

  if (!list.length) {
    lines.push(part === "session-1" ? "🐋 Tidak ada whale yang terdeteksi di sesi 1." : "🐋 Tidak ada whale yang terdeteksi hari ini.");
  } else {
    lines.push(`🐋 ${numId(alerts)} alert whale di ${numId(list.length)} saham, ${numId(follows)} pesan lanjutan`);
    let haka = 0;
    let haki = 0;
    let twoWay = 0;
    for (const s of list) {
      const total = s.buy + s.sell;
      if (!s.valued || total <= 0) continue;
      if (Math.max(s.buy, s.sell) / total < DOMINANCE) twoWay++;
      else if (s.buy >= s.sell) haka++;
      else haki++;
    }
    if (haka + haki + twoWay > 0) {
      lines.push(`⚖️ HAKA dominan di ${numId(haka)} saham, HAKI dominan di ${numId(haki)} saham, dua arah ${numId(twoWay)} saham`);
    }
    lines.push("", "💰 Nilai terbesar:");
    list.sort((a, b) => b.buy + b.sell - (a.buy + a.sell) || b.alerts + b.follows - (a.alerts + a.follows) || a.symbol.localeCompare(b.symbol));
    list.slice(0, RECAP_TOP).forEach((s, i) => {
      // A stock can have follow-ups with no alert of its own today (the watch slot outlived a restart).
      const count = [...(s.alerts ? [`${numId(s.alerts)} alert`] : []), ...(s.follows ? [`${numId(s.follows)} lanjutan`] : [])].join(", ");
      lines.push(`${i + 1}. ${s.symbol}: ${sideText(s)} · ${count}${s.label ? ` · ${s.label}` : ""}`);
    });
    if (list.length > RECAP_TOP) lines.push(`...dan ${numId(list.length - RECAP_TOP)} saham lain`);
  }

  if (absorption.size) {
    const items = [...absorption.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    // On 30 Nov the trial fired 125 times across 48 stocks; the full list is a wall nobody reads.
    const total = items.reduce((n, [, c]) => n + c, 0);
    const shown = items.slice(0, RECAP_TOP).map(([sym, n]) => `${sym} ${numId(n)}x`).join(", ");
    const more = items.length > RECAP_TOP ? `, dan ${numId(items.length - RECAP_TOP)} saham lain` : "";
    lines.push("", `🧽 Antrean terserap (uji coba): ${numId(total)} sinyal di ${numId(items.length)} saham`, `Terbanyak: ${shown}${more}`);
  }
  if (outages) lines.push("", `⚠️ Hari ini whale watch sempat gagal membaca data pasar ${numId(outages)} kali, jadi bisa ada yang terlewat.`);

  if (list.length) lines.push("", RECAP_ESTIMATE_NOTE);
  lines.push(DISCLAIMER);
  return lines.join("\n");
}
