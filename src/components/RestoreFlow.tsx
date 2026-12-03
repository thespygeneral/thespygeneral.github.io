import { useRef, useState } from "react";
import { FileUp, Loader2, Lock } from "lucide-react";
import { Button, Input, Notice } from "./ui";
import { readBackupFile, restoreBackup, type BackupFile } from "../lib/backup";
import { readExcelFile, importIntoJournal, type ExcelImport } from "../lib/excelImport";

type Picked = { kind: "backup"; file: BackupFile } | { kind: "excel"; name: string; data: ExcelImport };

const isExcel = (f: File) => /\.xlsx$/i.test(f.name) || f.type === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/**
 * Pick a file → (passcode if it's a locked backup) → bring the journal back.
 * Backup file (.json): replaces this journal with the backup.
 * Excel file (.xlsx) exported from this site: adds its trades (updating ones already here), never deletes.
 */
export function RestoreFlow({ onDone, currentTradeCount = 0, excelOnly = false }: { onDone: () => void; currentTradeCount?: number; excelOnly?: boolean }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  const pick = async (f: File | undefined) => {
    if (!f) return;
    setErr(null);
    setBusy(true);
    try {
      if (isExcel(f)) {
        const r = await readExcelFile(f);
        if (!r.ok) return setErr(r.reason);
        setPicked({ kind: "excel", name: f.name, data: r.data });
      } else {
        const r = await readBackupFile(f);
        if (!r.ok) return setErr(excelOnly ? "Choose the Excel (.xlsx) file you exported from this journal." : "This isn't a journal backup or an Excel file exported from this journal.");
        setPicked({ kind: "backup", file: r.file });
      }
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = ""; // allow choosing the same file again
    }
  };

  const go = async () => {
    if (!picked) return;
    setBusy(true);
    setErr(null);
    try {
      if (picked.kind === "backup") {
        const ok = await restoreBackup(picked.file, secret || undefined);
        if (!ok) {
          setErr("That passcode or recovery code doesn't open this backup.");
          return;
        }
        onDone();
      } else {
        const r = await importIntoJournal(picked.data);
        const already = r.updated + r.skipped;
        if (!r.added) {
          setDone(`All ${already} trade${already === 1 ? " in this file was" : "s in this file were"} already in your journal. Nothing was lost or doubled up.`);
        } else {
          const parts = [
            `${r.added} trade${r.added === 1 ? "" : "s"} added`,
            r.screenshots && `${r.screenshots} screenshot${r.screenshots === 1 ? "" : "s"}`,
            already && `${already} already in your journal`,
          ].filter(Boolean);
          setDone(`Your journal is back. ${parts.join(" · ")}.`);
        }
      }
    } catch {
      setErr("Something went wrong reading that file. Your current journal was not changed.");
    } finally {
      setBusy(false);
    }
  };

  const reset = () => { setPicked(null); setSecret(""); setErr(null); };

  if (done) {
    return (
      <div className="space-y-4">
        <Notice tone="good">{done}</Notice>
        <div className="flex justify-end"><Button variant="primary" onClick={onDone}>Done</Button></div>
      </div>
    );
  }

  if (!picked) {
    return (
      <div className="space-y-4">
        {excelOnly ? (
          <p className="text-sm text-text-secondary">Choose the Excel file you exported from this journal. Its name starts with <span className="font-medium text-text-primary">trade-journal-</span> and ends in <span className="font-medium text-text-primary">.xlsx</span>.</p>
        ) : (
          <p className="text-sm text-text-secondary">
            Choose your <span className="font-medium text-text-primary">backup file</span> (starts with trade-journal-backup) or the <span className="font-medium text-text-primary">Excel file</span> you exported from this journal (.xlsx).
          </p>
        )}
        <Button variant="primary" className="w-full" disabled={busy} onClick={() => inputRef.current?.click()}>
          {busy ? <Loader2 size={16} className="animate-spin" /> : <FileUp size={16} />} {excelOnly ? "Choose Excel file" : "Choose file"}
        </Button>
        <input
          ref={inputRef}
          type="file"
          accept={excelOnly ? ".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : ".json,application/json,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"}
          className="hidden"
          onChange={(e) => pick(e.target.files?.[0])}
        />
        {err && <p className="text-sm text-critical-text">{err}</p>}
      </div>
    );
  }

  if (picked.kind === "excel") {
    const d = picked.data;
    return (
      <div className="space-y-4">
        <div className="rounded-lg border border-border-strong bg-surface-2 p-3 text-sm">
          <div className="break-all font-medium">{picked.name}</div>
          <div className="text-text-muted">
            {d.trades.length} trade{d.trades.length === 1 ? "" : "s"}
            {d.screenshotCount ? ` · ${d.screenshotCount} screenshot${d.screenshotCount === 1 ? "" : "s"}` : ""}
          </div>
        </div>
        <Notice>
          {currentTradeCount > 0
            ? "These trades are added to your journal. Trades already in it are kept (and updated if they're in this file). Nothing is deleted."
            : "Everything in this file goes back into your journal."}
        </Notice>
        {d.rebuilt && (
          <p className="text-xs text-text-muted">This Excel file was made before screenshots were saved in Excel, so trades, fills, notes and results come back but screenshots don't.</p>
        )}
        {err && <p className="text-sm text-critical-text">{err}</p>}
        <div className="flex justify-end gap-2">
          <Button onClick={reset}>Back</Button>
          <Button variant="primary" onClick={go} disabled={busy}>
            {busy && <Loader2 size={14} className="animate-spin" />} Import
          </Button>
        </div>
      </div>
    );
  }

  const file = picked.file;
  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-border-strong bg-surface-2 p-3 text-sm">
        <div className="font-medium">Backup from {new Date(file.createdAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}</div>
        <div className="text-text-muted">{file.tradeCount} trade{file.tradeCount === 1 ? "" : "s"}{file.protected ? " · locked with a passcode" : ""}</div>
      </div>
      {file.protected && (
        <label className="block">
          <span className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-text-secondary"><Lock size={12} /> Passcode or recovery code for this backup</span>
          <Input type="password" autoFocus value={secret} onChange={(e) => setSecret(e.target.value)} />
        </label>
      )}
      {currentTradeCount > 0 && (
        <Notice tone="warn">
          This replaces the {currentTradeCount} trade{currentTradeCount === 1 ? "" : "s"} in this journal with the ones in the backup.
        </Notice>
      )}
      {err && <p className="text-sm text-critical-text">{err}</p>}
      <div className="flex justify-end gap-2">
        <Button onClick={reset}>Back</Button>
        <Button variant="primary" onClick={go} disabled={busy || (file.protected && !secret)}>
          {busy && <Loader2 size={14} className="animate-spin" />} Open backup
        </Button>
      </div>
    </div>
  );
}
