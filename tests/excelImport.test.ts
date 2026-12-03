import "fake-indexeddb/auto";
import { describe, it, expect, beforeEach } from "vitest";
import writeXlsxFile from "write-excel-file/universal";
import * as S from "../src/lib/storage";
import { blankTrade } from "../src/lib/ids";
import { rows, summarize } from "../src/lib/calc";
import { buildWorkbook } from "../src/lib/excel";
import { buildPayload, readExcelFile, importIntoJournal } from "../src/lib/excelImport";
import type { Trade } from "../src/lib/types";

async function fresh() {
  await S._resetForTests();
  await new Promise<void>((res) => {
    const r = indexedDB.deleteDatabase("trade-journal");
    r.onsuccess = r.onerror = r.onblocked = () => res();
  });
}

function sampleTrades(): Trade[] {
  const stock = blankTrade("EQUITY");
  Object.assign(stock, {
    symbol: "AAPL", side: "LONG", fees: 1.5, stopLoss: 180, target: 200, account: "Main", strategy: "Breakout",
    tags: ["earnings", "gap"], grade: "A", mistakes: ["FOMO", "My own mistake"], notes: "Line one\nLine two, with \"quotes\"",
    entries: [
      { id: "e1", date: "2026-11-03T09:35", price: 185.25, quantity: 50 },
      { id: "e2", date: "2026-11-03T09:50", price: 186, quantity: 50 },
    ],
    exits: [{ id: "x1", date: "2026-11-04T15:10", price: 190.1, quantity: 100 }],
    screenshotIds: ["img-a"],
  });
  const spread = blankTrade("OPTION");
  Object.assign(spread, {
    symbol: "SPX", side: "SHORT", fees: 5.2,
    option: { structure: "SPREAD", type: null, strike: null, expiration: "2026-11-21", multiplier: 100, spreadName: "Iron Condor 5900/5910/6100/6110" },
    entries: [{ id: "e3", date: "2026-11-10T10:00", price: 2.35, quantity: 3 }],
    exits: [{ id: "x3", date: "2026-11-12", price: 0.4, quantity: 3 }],
  });
  const call = blankTrade("OPTION");
  Object.assign(call, {
    symbol: "SPY", side: "LONG",
    option: { structure: "SINGLE", type: "PUT", strike: 580.5, expiration: "2026-11-14", multiplier: 100, spreadName: "" },
    entries: [{ id: "e4", date: "2026-11-13T13:00", price: 1.2, quantity: 10 }],
    exits: [{ id: "x4", date: "2026-11-13T14:00", price: 1.8, quantity: 4 }], // partly closed, still open
  });
  const fut = blankTrade("FUTURE");
  Object.assign(fut, {
    symbol: "MES", side: "SHORT", fees: 2.48,
    future: { contract: "MES", contractMonth: "2026-12", pointValue: 5, tickSize: 0.25 },
    entries: [{ id: "e5", date: "2026-11-14T08:31", price: 6010.25, quantity: 2 }],
    exits: [
      { id: "x5", date: "2026-11-14T08:40", price: 6001, quantity: 1 },
      { id: "x6", date: "2026-11-14T08:55", price: 5995.5, quantity: 1 },
    ],
  });
  // Same symbol twice so the Fills sheet has to be split between trades.
  const stock2 = blankTrade("EQUITY");
  Object.assign(stock2, {
    symbol: "AAPL", side: "SHORT",
    entries: [{ id: "e6", date: "2026-11-20T10:00", price: 195, quantity: 20 }],
    exits: [{ id: "x7", date: "2026-11-20T11:00", price: 193, quantity: 20 }],
  });
  return [stock, spread, call, fut, stock2];
}

async function seed() {
  const ts = sampleTrades();
  await S.saveTrades(ts);
  await S.saveImage("img-a", ts[0].id, new Blob([new Uint8Array([9, 8, 7, 6])], { type: "image/png" }));
  await S.saveLists({ strategies: ["Breakout", "Fade"], accounts: ["Main", "IRA"], mistakes: ["My own mistake"] });
  await S.saveSettings({ autoLockMinutes: 30, backupReminderDays: 3, dailyLossLimit: 500, dailyProfitGoal: 1000 });
  return ts;
}

async function exportExcel(withData = true): Promise<Blob> {
  const j = await S.loadJournal();
  const list = rows(j.trades);
  const payload = withData ? await buildPayload(new Set(j.trades.map((t) => t.id))) : undefined;
  const out = await writeXlsxFile(buildWorkbook(list, payload)).toBlob();
  return out as Blob;
}

const sortById = (ts: Trade[]) => [...ts].sort((a, b) => a.id.localeCompare(b.id));

describe("Excel export → clear → import", { timeout: 60_000 }, () => {
  beforeEach(fresh);

  it("brings back everything exactly: trades, fills, notes, mistakes, screenshots, lists, settings", async () => {
    await seed();
    const before = await S.loadJournal();
    const xlsx = await exportExcel();

    await S.eraseEverything();
    await fresh();
    expect((await S.loadJournal()).trades).toHaveLength(0);

    const r = await readExcelFile(xlsx);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.rebuilt).toBe(false);
    const res = await importIntoJournal(r.data);
    expect(res).toMatchObject({ added: 5, updated: 0, screenshots: 1 });

    const after = await S.loadJournal();
    expect(sortById(after.trades)).toEqual(sortById(before.trades));
    expect(after.settings).toEqual(before.settings);
    expect(after.lists.strategies).toEqual(expect.arrayContaining(["Breakout", "Fade"]));
    expect(after.lists.accounts).toEqual(expect.arrayContaining(["Main", "IRA"]));
    const img = await S.getImage("img-a");
    expect([...new Uint8Array(await img!.arrayBuffer())]).toEqual([9, 8, 7, 6]);
  });

  it("importing again adds nothing new and never deletes trades already in the journal", async () => {
    const ts = await seed();
    const xlsx = await exportExcel();
    const extra = blankTrade("EQUITY");
    extra.symbol = "MSFT";
    extra.entries = [{ id: "z", date: "2026-11-25", price: 400, quantity: 1 }];
    await S.saveTrade(extra);

    const r = await readExcelFile(xlsx);
    if (!r.ok) throw new Error(r.reason);
    const res = await importIntoJournal(r.data);
    expect(res).toMatchObject({ added: 0, updated: 5 });
    const after = await S.loadJournal();
    expect(after.trades).toHaveLength(ts.length + 1);
    expect(after.settings.dailyLossLimit).toBe(500);
  });

  it("works on a journal with a passcode: stays locked/encrypted after import", async () => {
    await seed();
    const xlsx = await exportExcel();
    await fresh();
    await S.setPasscode("pass1234");
    const r = await readExcelFile(xlsx);
    if (!r.ok) throw new Error(r.reason);
    await importIntoJournal(r.data);
    S.lock();
    await expect(S.loadJournal()).rejects.toThrow("LOCKED");
    expect(await S.unlock("pass1234")).toBe(true);
    expect((await S.loadJournal()).trades).toHaveLength(5);
    expect(await S.getImage("img-a")).not.toBeNull();
  });

  it("rebuilds trades from an older Excel file (no data sheet) with the same prices, quantities and P&L", async () => {
    await seed();
    const before = await S.loadJournal();
    const xlsx = await exportExcel(false);
    await fresh();

    const r = await readExcelFile(xlsx);
    if (!r.ok) throw new Error(r.reason);
    expect(r.data.rebuilt).toBe(true);
    await importIntoJournal(r.data);
    const after = await S.loadJournal();
    expect(after.trades).toHaveLength(5);

    const key = (t: Trade) => `${t.symbol}|${t.side}|${t.assetClass}`;
    for (const b of before.trades) {
      const a = after.trades.find((x) => key(x) === key(b))!;
      expect(a, key(b)).toBeTruthy();
      const sa = summarize(a);
      const sb = summarize(b);
      expect(sa.pnl).toBeCloseTo(sb.pnl ?? 0, 6);
      expect(sa.entryQty).toBe(sb.entryQty);
      expect(sa.exitQty).toBe(sb.exitQty);
      expect(sa.avgEntry).toBeCloseTo(sb.avgEntry!, 6);
      expect(sa.status).toBe(sb.status);
      expect(sa.entryDate).toBe(sb.entryDate);
      expect(sa.exitDate).toBe(sb.exitDate);
      expect(a.entries).toHaveLength(b.entries.length); // exact fills recovered from the Fills sheet
      expect(a.exits).toHaveLength(b.exits.length);
      expect(a.option).toEqual(b.option);
      expect(a.notes).toBe(b.notes);
      expect(a.tags).toEqual(b.tags);
      expect(a.mistakes).toEqual(b.mistakes);
      expect(a.grade).toBe(b.grade);
      expect(a.fees).toBe(b.fees);
      expect(a.stopLoss).toBe(b.stopLoss);
      if (b.future) expect(a.future).toEqual(b.future);
    }
    // Importing the same older file twice doesn't double the trades.
    const res = await importIntoJournal(r.data);
    expect(res.added).toBe(0);
    expect((await S.loadJournal()).trades).toHaveLength(5);
  });

  it("handles big screenshots (data split across many cells)", async () => {
    const ts = await seed();
    const big = new Uint8Array(600_000).map((_, i) => (i * 31) % 256);
    await S.saveImage("img-big", ts[1].id, new Blob([big], { type: "image/jpeg" }));
    const xlsx = await exportExcel();
    await fresh();
    const r = await readExcelFile(xlsx);
    if (!r.ok) throw new Error(r.reason);
    await importIntoJournal(r.data);
    const back = new Uint8Array(await (await S.getImage("img-big"))!.arrayBuffer());
    expect(back.length).toBe(big.length);
    expect(back.every((v, i) => v === big[i])).toBe(true);
  });

  it("refuses files that aren't from this journal", async () => {
    const other = await writeXlsxFile([[{ value: "Hello" }]]).toBlob();
    const r = await readExcelFile(other as Blob);
    expect(r.ok).toBe(false);
  });
});
