// Bring a journal back from an Excel file this site exported.
//
// Every Excel export carries a "Journal Data" sheet: the exported trades exactly as saved (every fill, note,
// tag, mistake, screenshot) plus the member's lists and settings. Importing reads that sheet, so nothing is lost.
// Excel files exported before that sheet existed are rebuilt from the Trades + Fills sheets instead
// (same trades, prices, quantities, dates and P&L; those older files never held screenshots).
//
// Importing ADDS to the journal: trades already in it are updated, nothing is ever deleted.
// On a cleared/empty journal that simply brings everything back.

import { exportAll, replaceAll, getVault, currentKey, type PlainExport } from "./storage";
import { toB64, fromB64 } from "./crypto";
import { normalizeLists, normalizeTrade, DEFAULT_SETTINGS, PRESET_MISTAKES, type Trade, type Lists, type Settings, type AssetClass, type Fill } from "./types";
import { ASSET_LABEL, contractLabel, summarize } from "./calc";
import { findFuture } from "./futures";
import { newId } from "./ids";

export const DATA_SHEET = "Journal Data";
const MARKER = "TRADE-JOURNAL-DATA-V1";
const CHUNK = 30_000; // Excel allows 32,767 characters per cell

export type ExcelPayload = {
  format: typeof MARKER;
  exportedAt: string;
  trades: Trade[];
  lists: Lists;
  settings: Settings;
  images: { id: string; tradeId: string; type: string; createdAt: string; b64: string }[];
};

// ---------- Export side: build the "Journal Data" sheet ----------

/** The exported trades (and their screenshots) + lists + settings, ready to store in the workbook. */
export async function buildPayload(tradeIds: Set<string>): Promise<ExcelPayload> {
  const all = await exportAll();
  return {
    format: MARKER,
    exportedAt: new Date().toISOString(),
    trades: all.trades.filter((t) => tradeIds.has(t.id)),
    lists: all.lists,
    settings: all.settings,
    images: all.images.filter((im) => tradeIds.has(im.tradeId)).map(({ bytes, ...rest }) => ({ ...rest, b64: toB64(bytes) })),
  };
}

/** Rows for the data sheet: a note, the marker + chunk count, then the data in 30k-character pieces. */
export function payloadRows(p: ExcelPayload): string[][] {
  const json = JSON.stringify(p);
  const chunks: string[] = [];
  for (let i = 0; i < json.length; i += CHUNK) chunks.push(json.slice(i, i + CHUNK));
  return [
    ["This sheet lets the Trade Journal bring back everything (trades, fills, notes, screenshots, settings) when you import this file. Please don't change it."],
    [MARKER, String(chunks.length), String(json.length)],
    ...chunks.map((c) => [c]),
  ];
}

// ---------- Import side ----------

type Row = unknown[];
type Sheet = { sheet: string; data: Row[] };

export type ExcelImport = {
  trades: Trade[];
  images: PlainExport["images"];
  lists: Lists | null;
  settings: Settings | null;
  /** true = rebuilt from an older export's Trades/Fills sheets (no screenshots in those files). */
  rebuilt: boolean;
  screenshotCount: number;
};

export type ReadExcel = { ok: true; data: ExcelImport } | { ok: false; reason: string };

const NOT_OURS = "This isn't an Excel file exported from this journal. Use the Export to Excel button here to make one.";

export async function readExcelFile(f: Blob): Promise<ReadExcel> {
  let sheets: Sheet[];
  try {
    const { default: readXlsx } = await import("read-excel-file/universal");
    sheets = (await readXlsx(f)) as unknown as Sheet[];
  } catch {
    return { ok: false, reason: "This file couldn't be opened. Choose the .xlsx file you exported from this journal." };
  }
  return parseSheets(sheets);
}

export function parseSheets(sheets: Sheet[]): ReadExcel {
  const dataSheet = sheets.find((s) => s.sheet === DATA_SHEET);
  if (dataSheet) {
    const p = readPayload(dataSheet.data);
    if (p) {
      return {
        ok: true,
        data: {
          trades: p.trades.map(normalizeTrade),
          images: p.images.map(({ b64, ...rest }) => ({ ...rest, bytes: fromB64(b64).buffer as ArrayBuffer })),
          lists: normalizeLists(p.lists),
          settings: { ...DEFAULT_SETTINGS, ...p.settings },
          rebuilt: false,
          screenshotCount: p.images.length,
        },
      };
    }
    // Data sheet was damaged (edited by hand?) — fall back to the visible sheets below.
  }
  const tradesSheet = sheets.find((s) => s.sheet === "Trades");
  if (!tradesSheet) return { ok: false, reason: NOT_OURS };
  const fillsSheet = sheets.find((s) => s.sheet === "Fills");
  const trades = rebuildTrades(tradesSheet.data, fillsSheet?.data ?? []);
  if (trades === null) return { ok: false, reason: NOT_OURS };
  if (!trades.length) return { ok: false, reason: "That Excel file has no trades in it." };
  return { ok: true, data: { trades, images: [], lists: null, settings: null, rebuilt: true, screenshotCount: 0 } };
}

function readPayload(rows: Row[]): ExcelPayload | null {
  const at = rows.findIndex((r) => r?.[0] === MARKER);
  if (at < 0) return null;
  const count = Number(rows[at][1]);
  const length = Number(rows[at][2]);
  const json = rows
    .slice(at + 1, at + 1 + count)
    .map((r) => (typeof r?.[0] === "string" ? r[0] : ""))
    .join("");
  if (json.length !== length) return null;
  try {
    const p = JSON.parse(json) as ExcelPayload;
    if (p?.format !== MARKER || !Array.isArray(p.trades)) return null;
    return { ...p, images: Array.isArray(p.images) ? p.images : [] };
  } catch {
    return null;
  }
}

// ---------- Older exports: rebuild trades from the Trades + Fills sheets ----------

const TYPE_FROM_LABEL: Record<string, AssetClass> = Object.fromEntries(
  Object.entries(ASSET_LABEL).map(([k, v]) => [v.toLowerCase(), k as AssetClass])
);

const pad = (n: number) => String(n).padStart(2, "0");

/** Excel dates come back as UTC-midnight-based Dates (see excel.ts xlDate); turn them back into local strings. */
function cellDate(v: unknown, keepTime = true): string {
  if (v instanceof Date && !isNaN(v.getTime())) {
    const d = new Date(Math.round(v.getTime() / 60000) * 60000); // Excel stores times as fractions of a day; snap to the minute
    const ymd = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    const h = d.getUTCHours();
    const m = d.getUTCMinutes();
    return keepTime && (h || m) ? `${ymd}T${pad(h)}:${pad(m)}` : ymd;
  }
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)) return v.slice(0, keepTime ? 16 : 10);
  return "";
}
const cellNum = (v: unknown): number | null => {
  if (typeof v === "number" && isFinite(v)) return v;
  if (typeof v === "string" && v.trim() && isFinite(Number(v.replace(/[$,]/g, "")))) return Number(v.replace(/[$,]/g, ""));
  return null;
};
const cellText = (v: unknown): string => (v === null || v === undefined ? "" : String(v).trim());
const close = (a: number | null, b: number | null) => a !== null && b !== null && Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a));

type FillRow = { date: string; key: string; open: boolean; price: number; quantity: number; used: boolean };

function rebuildTrades(rows: Row[], fillRows: Row[]): Trade[] | null {
  if (!rows.length) return null;
  const cols = rows[0].map(cellText);
  const ix = (name: string) => cols.indexOf(name);
  if (ix("Symbol") < 0 || ix("Type") < 0 || ix("Avg Entry") < 0 || ix("Quantity") < 0) return null;
  const get = (r: Row, name: string) => (ix(name) >= 0 ? r[ix(name)] : null);

  // Fills from the Fills sheet, grouped by symbol + contract + type.
  const fcols = (fillRows[0] ?? []).map(cellText);
  const fi = (n: string) => fcols.indexOf(n);
  const fills: FillRow[] = fillRows.slice(1).flatMap((r) => {
    const price = cellNum(r[fi("Price")]);
    const quantity = cellNum(r[fi("Quantity")]);
    const date = cellDate(r[fi("Date")]);
    if (price === null || !quantity || !date) return [];
    const key = [cellText(r[fi("Symbol")]), cellText(r[fi("Contract")]), cellText(r[fi("Type")])].join("|");
    return [{ date, key, open: /open/i.test(cellText(r[fi("Action")])), price, quantity, used: false }];
  });

  const out: Trade[] = [];
  const parsed = rows.slice(1).map((r) => ({ r, opened: cellDate(get(r, "Opened")) })).filter((x) => cellText(get(x.r, "Symbol")));
  parsed.sort((a, b) => a.opened.localeCompare(b.opened)); // oldest first so fills are handed out in order

  for (const { r, opened } of parsed) {
    const assetClass = TYPE_FROM_LABEL[cellText(get(r, "Type")).toLowerCase()];
    if (!assetClass) continue;
    const symbol = cellText(get(r, "Symbol")).toUpperCase();
    const sideText = cellText(get(r, "Side")).toLowerCase();
    const side = sideText === "short" || sideText === "sold" ? "SHORT" : "LONG";
    const contract = cellText(get(r, "Contract"));
    const qty = cellNum(get(r, "Quantity")) ?? 0;
    const avgEntry = cellNum(get(r, "Avg Entry"));
    const avgExit = cellNum(get(r, "Avg Exit"));
    const fees = cellNum(get(r, "Fees")) ?? 0;
    const pnl = cellNum(get(r, "Net P&L"));
    const isClosed = cellText(get(r, "Status")).toLowerCase() === "closed";
    const closed = cellDate(get(r, "Closed"));
    const now = new Date().toISOString();

    const t: Trade = {
      id: newId(),
      assetClass,
      side,
      symbol,
      option: null,
      future: null,
      entries: [],
      exits: [],
      fees,
      stopLoss: cellNum(get(r, "Stop Loss")),
      target: cellNum(get(r, "Target")),
      account: cellText(get(r, "Account")),
      strategy: cellText(get(r, "Strategy")),
      tags: splitList(get(r, "Tags")),
      grade: (["A", "B", "C", "D", "F"].includes(cellText(get(r, "Grade"))) ? cellText(get(r, "Grade")) : "") as Trade["grade"],
      mistakes: splitList(get(r, "Mistakes")),
      notes: cellText(get(r, "Notes")),
      screenshotIds: [],
      createdAt: now,
      updatedAt: now,
    };

    if (assetClass === "OPTION") {
      const kind = cellText(get(r, "Option Type")).toLowerCase();
      const expiration = cellDate(get(r, "Expiration"), false);
      const spread = kind === "spread";
      let spreadName = "";
      if (spread) {
        spreadName = contract.startsWith(symbol) ? contract.slice(symbol.length).trim() : contract;
        spreadName = spreadName.replace(/\s+\d{1,2}\/\d{1,2}\/\d{2}$/, "").trim(); // drop the trailing expiration
        if (spreadName === "Spread") spreadName = "";
      }
      t.option = {
        structure: spread ? "SPREAD" : "SINGLE",
        type: spread ? null : kind === "put" ? "PUT" : "CALL",
        strike: spread ? null : cellNum(get(r, "Strike")),
        expiration,
        multiplier: cellNum(get(r, "Multiplier")) ?? 100,
        spreadName,
      };
    }
    if (assetClass === "FUTURE") {
      const spec = findFuture(symbol);
      const month = cellText(get(r, "Futures Month"));
      t.future = {
        contract: symbol,
        contractMonth: /^\d{4}-\d{2}$/.test(month) ? month : "",
        pointValue: cellNum(get(r, "Point Value")) ?? spec?.pointValue ?? 0,
        tickSize: spec?.tickSize ?? 0,
      };
    }

    // 1) Try the exact fills from the Fills sheet; keep them only if they reproduce this row's numbers.
    const key = [cellText(get(r, "Symbol")), contract, cellText(get(r, "Type"))].join("|");
    const exact = takeFills(fills, key, opened, qty, isClosed);
    if (exact) {
      const trial = summarize({ ...t, entries: exact.entries, exits: exact.exits });
      if (trial.entryQty === qty && close(trial.avgEntry, avgEntry) && (avgExit === null ? trial.avgExit === null : close(trial.avgExit, avgExit)) && (pnl === null ? trial.pnl === null : close(trial.pnl, pnl))) {
        t.entries = exact.entries;
        t.exits = exact.exits;
        for (const f of exact.taken) f.used = true;
      }
    }
    // 2) Otherwise one buy at the average entry and one sell at the average exit: same quantity, prices and P&L.
    if (!t.entries.length && avgEntry !== null && qty > 0) {
      t.entries = [{ id: newId(), date: opened || new Date().toISOString().slice(0, 10), price: avgEntry, quantity: qty }];
      if (avgExit !== null) {
        let exitQty = qty;
        if (!isClosed) {
          // Partly closed: work the closed quantity back out of the P&L.
          const mult = assetClass === "OPTION" ? t.option?.multiplier ?? 100 : assetClass === "FUTURE" ? t.future?.pointValue || 1 : 1;
          const perUnit = (avgExit - avgEntry) * (side === "LONG" ? 1 : -1) * mult;
          const q = pnl !== null && perUnit ? Math.round(((pnl + fees) / perUnit) * 1e6) / 1e6 : NaN;
          exitQty = q > 0 && q < qty ? q : 0;
        }
        if (exitQty > 0) t.exits = [{ id: newId(), date: closed || opened, price: avgExit, quantity: exitQty }];
      }
    }
    if (t.entries.length) out.push(t);
  }
  return out;
}

function takeFills(all: FillRow[], key: string, opened: string, qty: number, isClosed: boolean) {
  const mine = all.filter((f) => f.key === key && !f.used && f.date >= opened.slice(0, 10)).sort((a, b) => a.date.localeCompare(b.date));
  const entries: Fill[] = [];
  const exits: Fill[] = [];
  const taken: FillRow[] = [];
  let inQty = 0;
  let outQty = 0;
  for (const f of mine) {
    if (f.open && inQty < qty) {
      entries.push({ id: newId(), date: f.date, price: f.price, quantity: f.quantity });
      inQty += f.quantity;
      taken.push(f);
    } else if (!f.open && outQty < (isClosed ? qty : inQty)) {
      exits.push({ id: newId(), date: f.date, price: f.price, quantity: f.quantity });
      outQty += f.quantity;
      taken.push(f);
    }
    if (inQty >= qty && isClosed && outQty >= qty) break;
  }
  return entries.length ? { entries, exits, taken } : null;
}

function splitList(v: unknown): string[] {
  return cellText(v).split(",").map((s) => s.trim()).filter(Boolean);
}

/** A trade "fingerprint" so importing the same older Excel twice doesn't double up trades. */
function fingerprint(t: Trade) {
  const s = summarize(t);
  return [t.assetClass, t.symbol, contractLabel(t), t.side, s.entryDate?.slice(0, 10), s.entryQty, s.avgEntry?.toFixed(6)].join("|");
}

// ---------- Put it into the journal ----------

export type ImportResult = { added: number; updated: number; skipped: number; screenshots: number };

/** Adds the file's trades to this journal (updating ones already here). Never deletes anything. Keeps this device's passcode. */
export async function importIntoJournal(data: ExcelImport): Promise<ImportResult> {
  const cur = await exportAll();
  const wasEmpty = cur.trades.length === 0;
  const byId = new Map(cur.trades.map((t) => [t.id, t]));
  const prints = new Set(cur.trades.map(fingerprint));
  let added = 0;
  let updated = 0;
  let skipped = 0;

  for (const t of data.trades) {
    if (data.rebuilt) {
      const fp = fingerprint(t);
      if (prints.has(fp)) { skipped++; continue; }
      prints.add(fp);
      byId.set(t.id, t);
      added++;
    } else {
      if (byId.has(t.id)) updated++;
      else added++;
      byId.set(t.id, t);
    }
  }

  const keptTradeIds = new Set(byId.keys());
  const images = new Map(cur.images.map((im) => [im.id, im]));
  for (const im of data.images) if (keptTradeIds.has(im.tradeId)) images.set(im.id, im);

  const trades = [...byId.values()];
  const lists = mergeLists(cur.lists, data.lists, trades);
  // Settings (daily limits etc.) come back from the file only when the journal was empty — never overwrite live choices.
  const settings = wasEmpty && data.settings ? data.settings : cur.settings;

  const vault = await getVault();
  const key = currentKey();
  await replaceAll({ trades, lists, settings, images: [...images.values()] }, vault && key ? vault : null, vault && key ? key : null);
  return { added, updated, skipped, screenshots: data.images.filter((im) => keptTradeIds.has(im.tradeId)).length };
}

function mergeLists(cur: Lists, file: Lists | null, trades: Trade[]): Lists {
  const uniq = (xs: string[]) => [...new Set(xs.filter(Boolean))];
  return {
    strategies: uniq([...cur.strategies, ...(file?.strategies ?? []), ...trades.map((t) => t.strategy)]),
    accounts: uniq([...cur.accounts, ...(file?.accounts ?? []), ...trades.map((t) => t.account)]),
    mistakes: uniq([...cur.mistakes, ...(file?.mistakes ?? []), ...trades.flatMap((t) => t.mistakes).filter((m) => !PRESET_MISTAKES.includes(m))]),
  };
}
