import { createHash, randomUUID } from "node:crypto";
import type { Database } from "../db/database.js";
import { inTransaction } from "../db/database.js";
import { audit, type Actor } from "../auth/auth.js";
import { AppError } from "../errors.js";
import { getCurrencyInfo } from "./currency.js";

const MAX_CSV_BYTES = 1_000_000;
const MAX_ROWS = 5_000;
const MAX_FIELD_LENGTH = 2_000;

type ParsedBankRow = {
  rowNumber: number;
  postedOn: string;
  description: string;
  amountMinor: number;
  currency: string;
  fingerprint: string;
};

type MatchLine = {
  posted_on: string;
  amount_minor: number;
  currency: string;
  ledger_account_id: number;
};

type MatchCandidate = {
  entryId: number;
  transactionId: string;
  description: string;
  occurredAt: string;
  debitMinor: number;
  creditMinor: number;
};

function validDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value;
}

function dateFormatter(timeZone: string): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    });
  } catch {
    throw new AppError(400, "BANK_RECONCILIATION_INVALID_TIME_ZONE", "A valid IANA time zone is required");
  }
}

function localDate(value: string, formatter: Intl.DateTimeFormat): string {
  const parts = Object.fromEntries(
    formatter.formatToParts(new Date(value))
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function exactMatchCandidates(
  db: Database,
  line: MatchLine,
  timeZone: string,
  requestedEntryId?: number,
  workspaceId = 1
): MatchCandidate[] {
  const formatter = dateFormatter(timeZone);
  const direction = line.amount_minor > 0
    ? "e.debit_minor = ? AND e.credit_minor = 0"
    : "e.credit_minor = ? AND e.debit_minor = 0";
  const entryFilter = requestedEntryId === undefined ? "" : "AND e.id = ?";
  const query = `SELECT e.id AS entryId, t.id AS transactionId, t.description,
      t.occurred_at AS occurredAt, e.debit_minor AS debitMinor, e.credit_minor AS creditMinor
    FROM ledger_entries e JOIN transactions t ON t.id = e.transaction_id AND t.status = 'posted'
    WHERE e.account_id = ? AND e.currency = ? AND e.workspace_id = ? AND t.workspace_id = ?
      AND date(t.occurred_at) BETWEEN date(?, '-1 day') AND date(?, '+1 day')
      AND ${direction}
      AND NOT EXISTS (SELECT 1 FROM bank_reconciliation_lines prior
        WHERE prior.matched_entry_id = e.id AND prior.workspace_id = ?)
      ${entryFilter}
    ORDER BY e.id LIMIT 50`;
  const params: Array<number | string> = [
    line.ledger_account_id, line.currency, line.posted_on, line.posted_on, Math.abs(line.amount_minor)
  ];
  params.splice(2, 0, workspaceId, workspaceId);
  params.push(workspaceId);
  if (requestedEntryId !== undefined) params.push(requestedEntryId);
  return (db.prepare(query).all(...params) as MatchCandidate[])
    .filter((candidate) => localDate(candidate.occurredAt, formatter) === line.posted_on);
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function parseCsv(text: string): string[][] {
  if (Buffer.byteLength(text, "utf8") > MAX_CSV_BYTES) {
    throw new AppError(413, "BANK_CSV_TOO_LARGE", "CSV input must be 1 MB or smaller");
  }
  const source = text.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    if (quoted) {
      if (character === '"' && source[index + 1] === '"') {
        field += '"';
        index++;
      } else if (character === '"') {
        quoted = false;
      } else {
        field += character;
      }
    } else if (character === '"') {
      if (field.length !== 0) throw new AppError(400, "BANK_CSV_INVALID", "CSV quotes must begin at the start of a field");
      quoted = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      if (character === "\r" && source[index + 1] === "\n") index++;
      row.push(field);
      if (row.some((cell) => cell.trim() !== "")) rows.push(row);
      if (rows.length > MAX_ROWS + 1) throw new AppError(400, "BANK_CSV_TOO_MANY_ROWS", `CSV input cannot exceed ${MAX_ROWS} data rows`);
      row = [];
      field = "";
    } else {
      field += character;
    }
    if (field.length > MAX_FIELD_LENGTH) throw new AppError(400, "BANK_CSV_FIELD_TOO_LONG", "CSV fields cannot exceed 2,000 characters");
  }
  if (quoted) throw new AppError(400, "BANK_CSV_INVALID", "CSV input contains an unterminated quoted field");
  row.push(field);
  if (row.some((cell) => cell.trim() !== "")) rows.push(row);
  if (rows.length < 2) throw new AppError(400, "BANK_CSV_EMPTY", "CSV must include a header and at least one data row");
  if (rows.length > MAX_ROWS + 1) throw new AppError(400, "BANK_CSV_TOO_MANY_ROWS", `CSV input cannot exceed ${MAX_ROWS} data rows`);
  return rows;
}

function parseAmount(value: string, currency: string): number {
  const digits = getCurrencyInfo(currency).digits;
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/.exec(value.trim());
  if (!match || (match[3]?.length ?? 0) > digits) {
    throw new AppError(400, "BANK_CSV_INVALID_AMOUNT", "Amount must be a non-zero decimal with no excess minor-unit precision");
  }
  const scale = 10n ** BigInt(digits);
  const fraction = (match[3] ?? "").padEnd(digits, "0");
  const absolute = BigInt(match[2]) * scale + BigInt(fraction || "0");
  const signed = match[1] === "-" ? -absolute : absolute;
  if (signed === 0n || signed > BigInt(Number.MAX_SAFE_INTEGER) || signed < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new AppError(400, "BANK_CSV_INVALID_AMOUNT", "Amount must be non-zero and within the supported range");
  }
  return Number(signed);
}

function readDataRows(csv: string, walletId: number, walletCurrency: string): ParsedBankRow[] {
  const rows = parseCsv(csv);
  const header = rows[0].map((cell) => cell.trim().toLowerCase());
  const required = ["date", "description", "amount", "currency"];
  if (header.length !== required.length || required.some((column, index) => header[index] !== column)) {
    throw new AppError(400, "BANK_CSV_INVALID_HEADER", "CSV header must be: date,description,amount,currency");
  }
  return rows.slice(1).map((cells, index) => {
    if (cells.length !== required.length) {
      throw new AppError(400, "BANK_CSV_INVALID_ROW", `CSV data row ${index + 2} must contain exactly four columns`);
    }
    const postedOn = cells[0].trim();
    const description = cells[1].trim().replace(/\s+/g, " ");
    const currency = cells[3].trim().toUpperCase();
    if (!validDate(postedOn)) {
      throw new AppError(400, "BANK_CSV_INVALID_DATE", `CSV data row ${index + 2} has an invalid YYYY-MM-DD date`);
    }
    if (!description || description.length > 200) {
      throw new AppError(400, "BANK_CSV_INVALID_DESCRIPTION", `CSV data row ${index + 2} description must contain 1 to 200 characters`);
    }
    if (currency !== walletCurrency) {
      throw new AppError(400, "BANK_CSV_CURRENCY_MISMATCH", `CSV data row ${index + 2} currency must match wallet currency ${walletCurrency}`);
    }
    const amountMinor = parseAmount(cells[2], currency);
    const fingerprint = digest([
      walletId,
      postedOn,
      description.toLocaleLowerCase("en-US"),
      amountMinor,
      currency
    ].join("\u001f"));
    return { rowNumber: index + 2, postedOn, description, amountMinor, currency, fingerprint };
  });
}

export function importBankCsv(
  db: Database,
  actor: Actor,
  walletId: number,
  csv: string
): { importId: string; totalRows: number; importedRows: number; duplicateRows: number } {
  if (!Number.isSafeInteger(walletId) || walletId < 1) {
    throw new AppError(400, "BANK_IMPORT_INVALID_WALLET", "A valid wallet is required");
  }
  if (typeof csv !== "string" || !csv.trim()) {
    throw new AppError(400, "BANK_CSV_EMPTY", "CSV input is required");
  }
  const wallet = db.prepare("SELECT id, currency FROM wallets WHERE id = ? AND workspace_id = ? AND is_archived = 0")
    .get(walletId, actor.workspaceId) as { id: number; currency: string } | undefined;
  if (!wallet) throw new AppError(404, "WALLET_NOT_FOUND", `Wallet ${walletId} was not found`);
  const rows = readDataRows(csv, walletId, wallet.currency);
  const normalizedCsv = csv.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trimEnd();
  const csvHash = digest(normalizedCsv);
  const importId = randomUUID();
  let importedRows = 0;
  let duplicateRows = 0;

  inTransaction(db, () => {
    const now = new Date().toISOString();
    db.prepare(`INSERT INTO bank_imports
      (id, wallet_id, csv_hash, total_rows, imported_rows, duplicate_rows, imported_by, imported_at, workspace_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(importId, walletId, csvHash, rows.length, rows.length, 0, actor.id, now, actor.workspaceId);
    const findDuplicate = db.prepare(`SELECT id FROM bank_reconciliation_lines
      WHERE wallet_id = ? AND fingerprint = ? AND status != 'duplicate' AND workspace_id = ? ORDER BY id LIMIT 1`);
    const insertLine = db.prepare(`INSERT INTO bank_reconciliation_lines
      (import_id, wallet_id, row_number, fingerprint, posted_on, description, amount_minor, currency,
       status, duplicate_of_line_id, created_at, workspace_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const row of rows) {
      const existing = findDuplicate.get(walletId, row.fingerprint, actor.workspaceId) as { id: number } | undefined;
      const status = existing ? "duplicate" : "unmatched";
      insertLine.run(importId, walletId, row.rowNumber, row.fingerprint, row.postedOn, row.description,
        row.amountMinor, row.currency, status, existing?.id ?? null, now, actor.workspaceId);
      if (existing) duplicateRows++;
      else importedRows++;
    }
    db.prepare("UPDATE bank_imports SET imported_rows = ?, duplicate_rows = ? WHERE id = ? AND workspace_id = ?")
      .run(importedRows, duplicateRows, importId, actor.workspaceId);
    audit(db, actor, "bank_statement_imported", "bank_import", importId, null, {
      walletId, csvHash, totalRows: rows.length, importedRows, duplicateRows
    });
  });
  return { importId, totalRows: rows.length, importedRows, duplicateRows };
}

export function listBankImports(db: Database, workspaceId = 1): unknown[] {
  return db.prepare(`SELECT i.id, i.wallet_id AS walletId, w.name AS walletName, w.currency,
      i.csv_hash AS csvHash, i.total_rows AS totalRows, i.imported_rows AS importedRows,
      i.duplicate_rows AS duplicateRows, i.imported_at AS importedAt
    FROM bank_imports i JOIN wallets w ON w.id = i.wallet_id
    WHERE i.workspace_id = ? ORDER BY i.imported_at DESC, i.id DESC LIMIT 100`).all(workspaceId);
}

export function listBankReconciliationLines(
  db: Database,
  search = "",
  status = "",
  walletId?: number,
  workspaceId = 1
): unknown[] {
  return db.prepare(`SELECT l.id, l.import_id AS importId, l.wallet_id AS walletId,
      w.name AS walletName, l.row_number AS rowNumber, l.posted_on AS postedOn,
      l.description, l.amount_minor AS amountMinor, l.currency, l.status,
      l.matched_entry_id AS matchedEntryId, l.duplicate_of_line_id AS duplicateOfLineId,
      l.created_at AS createdAt
    FROM bank_reconciliation_lines l JOIN wallets w ON w.id = l.wallet_id
    WHERE l.workspace_id = ? AND (? = '' OR l.status = ?)
      AND (? IS NULL OR l.wallet_id = ?)
      AND (? = '' OR l.description LIKE '%' || ? || '%' OR l.posted_on LIKE '%' || ? || '%')
    ORDER BY l.posted_on DESC, l.id DESC LIMIT 500`)
    .all(workspaceId, status, status, walletId ?? null, walletId ?? null, search, search, search);
}

export function findBankReconciliationMatches(
  db: Database, lineId: number, timeZone = "UTC", workspaceId = 1
): MatchCandidate[] {
  const line = db.prepare(`SELECT l.id, l.posted_on, l.amount_minor, l.currency, l.status,
      w.ledger_account_id
    FROM bank_reconciliation_lines l JOIN wallets w ON w.id = l.wallet_id
    WHERE l.id = ? AND l.workspace_id = ?`).get(lineId, workspaceId) as {
      id: number; posted_on: string; amount_minor: number; currency: string; status: string; ledger_account_id: number
    } | undefined;
  if (!line) throw new AppError(404, "BANK_RECONCILIATION_LINE_NOT_FOUND", "Reconciliation line was not found");
  if (line.status !== "unmatched") {
    throw new AppError(409, "BANK_RECONCILIATION_LINE_NOT_UNMATCHED", "Only unmatched statement lines can be matched");
  }
  return exactMatchCandidates(db, line, timeZone, undefined, workspaceId);
}

export function matchBankReconciliationLine(
  db: Database,
  actor: Actor,
  lineId: number,
  requestedEntryId?: number,
  timeZone = "UTC"
): number {
  if (!Number.isSafeInteger(lineId) || lineId < 1) {
    throw new AppError(400, "BANK_RECONCILIATION_INVALID_LINE", "Reconciliation line id must be positive");
  }
  if (requestedEntryId !== undefined && (!Number.isSafeInteger(requestedEntryId) || requestedEntryId < 1)) {
    throw new AppError(400, "BANK_RECONCILIATION_INVALID_ENTRY", "Ledger entry id must be positive");
  }
  return inTransaction(db, () => {
    const line = db.prepare(`SELECT l.id, l.wallet_id, l.posted_on, l.amount_minor, l.currency, l.status,
        w.ledger_account_id
      FROM bank_reconciliation_lines l JOIN wallets w ON w.id = l.wallet_id
      WHERE l.id = ? AND l.workspace_id = ?`).get(lineId, actor.workspaceId) as {
        id: number; wallet_id: number; posted_on: string; amount_minor: number; currency: string;
        status: string; ledger_account_id: number
      } | undefined;
    if (!line) throw new AppError(404, "BANK_RECONCILIATION_LINE_NOT_FOUND", "Reconciliation line was not found");
    if (line.status !== "unmatched") {
      throw new AppError(409, "BANK_RECONCILIATION_LINE_NOT_UNMATCHED", "Only unmatched statement lines can be reconciled");
    }
    const candidates = exactMatchCandidates(db, line, timeZone, requestedEntryId, actor.workspaceId);
    if (candidates.length === 0) {
      throw new AppError(409, "BANK_RECONCILIATION_NO_MATCH", "No unmatched ledger entry exactly matches this statement line");
    }
    if (requestedEntryId === undefined && candidates.length > 1) {
      throw new AppError(409, "BANK_RECONCILIATION_AMBIGUOUS", "Multiple ledger entries match; select a specific entry");
    }
    const entryId = candidates[0].entryId;
    db.prepare(`UPDATE bank_reconciliation_lines SET status = 'matched', matched_entry_id = ?
      WHERE id = ? AND status = 'unmatched' AND workspace_id = ?`).run(entryId, lineId, actor.workspaceId);
    audit(db, actor, "bank_statement_line_matched", "bank_reconciliation_line", String(lineId), null, { entryId });
    return entryId;
  });
}

export function markBankReconciliationTransfer(db: Database, actor: Actor, lineId: number): void {
  if (!Number.isSafeInteger(lineId) || lineId < 1) {
    throw new AppError(400, "BANK_RECONCILIATION_INVALID_LINE", "Reconciliation line id must be positive");
  }
  inTransaction(db, () => {
    const line = db.prepare("SELECT status FROM bank_reconciliation_lines WHERE id = ? AND workspace_id = ?")
      .get(lineId, actor.workspaceId) as
      | { status: string }
      | undefined;
    if (!line) throw new AppError(404, "BANK_RECONCILIATION_LINE_NOT_FOUND", "Reconciliation line was not found");
    if (line.status !== "unmatched") {
      throw new AppError(409, "BANK_RECONCILIATION_LINE_NOT_UNMATCHED", "Only unmatched statement lines can be marked as transfers");
    }
    db.prepare(`UPDATE bank_reconciliation_lines SET status = 'transfer'
      WHERE id = ? AND status = 'unmatched' AND workspace_id = ?`).run(lineId, actor.workspaceId);
    audit(db, actor, "bank_statement_line_marked_transfer", "bank_reconciliation_line", String(lineId), null, { status: "transfer" });
  });
}

function rehomeDuplicateLines(
  db: Database,
  actor: Actor,
  parent: { id: number; wallet_id: number; fingerprint: string },
  workspaceId: number,
  excludedImportId?: string
): void {
  const children = db.prepare(`SELECT id, import_id FROM bank_reconciliation_lines
    WHERE duplicate_of_line_id = ? AND workspace_id = ? AND (? IS NULL OR import_id != ?)
    ORDER BY id`).all(parent.id, workspaceId, excludedImportId ?? null, excludedImportId ?? null) as
    Array<{ id: number; import_id: string }>;
  if (!children.length) return;

  const replacement = db.prepare(`SELECT id FROM bank_reconciliation_lines
    WHERE wallet_id = ? AND fingerprint = ? AND status != 'duplicate' AND id != ? AND workspace_id = ?
      AND (? IS NULL OR import_id != ?)
    ORDER BY id LIMIT 1`).get(
    parent.wallet_id, parent.fingerprint, parent.id, workspaceId, excludedImportId ?? null, excludedImportId ?? null
  ) as { id: number } | undefined;
  let replacementId = replacement?.id;
  if (replacementId === undefined) {
    const promoted = children[0];
    replacementId = promoted.id;
    db.prepare(`UPDATE bank_reconciliation_lines
      SET status = 'unmatched', duplicate_of_line_id = NULL WHERE id = ? AND workspace_id = ?`)
      .run(promoted.id, workspaceId);
    db.prepare(`UPDATE bank_imports
      SET imported_rows = imported_rows + 1, duplicate_rows = duplicate_rows - 1
      WHERE id = ? AND workspace_id = ?`).run(promoted.import_id, workspaceId);
    audit(db, actor, "bank_statement_duplicate_promoted", "bank_reconciliation_line",
      String(promoted.id), { status: "duplicate" }, { status: "unmatched" });
  }
  db.prepare(`UPDATE bank_reconciliation_lines SET duplicate_of_line_id = ?
    WHERE duplicate_of_line_id = ? AND workspace_id = ? AND (? IS NULL OR import_id != ?) AND id != ?`)
    .run(replacementId, parent.id, workspaceId, excludedImportId ?? null, excludedImportId ?? null, replacementId);
}

export function deleteBankImport(db: Database, actor: Actor, importId: string): void {
  if (!importId || importId.length > 100) {
    throw new AppError(400, "BANK_IMPORT_INVALID_ID", "Import id is invalid");
  }
  inTransaction(db, () => {
    const imported = db.prepare(`SELECT id, wallet_id, total_rows, imported_rows, duplicate_rows
      FROM bank_imports WHERE id = ? AND workspace_id = ?`).get(importId, actor.workspaceId) as {
      id: string; wallet_id: number; total_rows: number; imported_rows: number; duplicate_rows: number
    } | undefined;
    if (!imported) throw new AppError(404, "BANK_IMPORT_NOT_FOUND", "Bank statement import was not found");
    const parents = db.prepare(`SELECT id, wallet_id, fingerprint
      FROM bank_reconciliation_lines WHERE import_id = ? AND status != 'duplicate' AND workspace_id = ? ORDER BY id`)
      .all(importId, actor.workspaceId) as Array<{ id: number; wallet_id: number; fingerprint: string }>;
    for (const parent of parents) rehomeDuplicateLines(db, actor, parent, actor.workspaceId, importId);

    db.prepare("DELETE FROM bank_imports WHERE id = ? AND workspace_id = ?").run(importId, actor.workspaceId);
    audit(db, actor, "bank_statement_import_deleted", "bank_import", importId, {
      walletId: imported.wallet_id,
      totalRows: imported.total_rows,
      importedRows: imported.imported_rows,
      duplicateRows: imported.duplicate_rows
    }, null);
  });
}

export function deleteBankReconciliationLine(db: Database, actor: Actor, lineId: number): void {
  if (!Number.isSafeInteger(lineId) || lineId < 1) {
    throw new AppError(400, "BANK_RECONCILIATION_INVALID_LINE", "Reconciliation line id must be positive");
  }
  inTransaction(db, () => {
    const line = db.prepare(`SELECT id, import_id, wallet_id, fingerprint, status, matched_entry_id,
        duplicate_of_line_id, posted_on, description, amount_minor, currency
      FROM bank_reconciliation_lines WHERE id = ? AND workspace_id = ?`).get(lineId, actor.workspaceId) as {
      id: number; import_id: string; wallet_id: number; fingerprint: string; status: string;
      matched_entry_id: number | null; duplicate_of_line_id: number | null; posted_on: string;
      description: string; amount_minor: number; currency: string
    } | undefined;
    if (!line) throw new AppError(404, "BANK_RECONCILIATION_LINE_NOT_FOUND", "Reconciliation line was not found");
    const imported = db.prepare("SELECT total_rows FROM bank_imports WHERE id = ? AND workspace_id = ?")
      .get(line.import_id, actor.workspaceId) as
      | { total_rows: number }
      | undefined;
    if (!imported) throw new AppError(409, "BANK_IMPORT_NOT_FOUND", "Reconciliation line has no statement import");

    rehomeDuplicateLines(db, actor, line, actor.workspaceId);
    db.prepare("DELETE FROM bank_reconciliation_lines WHERE id = ? AND workspace_id = ?").run(lineId, actor.workspaceId);
    const importDeleted = imported.total_rows === 1;
    if (importDeleted) {
      db.prepare("DELETE FROM bank_imports WHERE id = ? AND workspace_id = ?").run(line.import_id, actor.workspaceId);
      audit(db, actor, "bank_statement_import_deleted", "bank_import", line.import_id,
        { reason: "last_reconciliation_line_deleted" }, null);
    } else {
      const isDuplicate = line.status === "duplicate";
      db.prepare(`UPDATE bank_imports SET total_rows = total_rows - 1,
        imported_rows = imported_rows - ?, duplicate_rows = duplicate_rows - ? WHERE id = ? AND workspace_id = ?`)
        .run(isDuplicate ? 0 : 1, isDuplicate ? 1 : 0, line.import_id, actor.workspaceId);
    }
    audit(db, actor, "bank_statement_line_deleted", "bank_reconciliation_line", String(lineId), {
      importId: line.import_id,
      status: line.status,
      matchedEntryId: line.matched_entry_id,
      duplicateOfLineId: line.duplicate_of_line_id,
      postedOn: line.posted_on,
      description: line.description,
      amountMinor: line.amount_minor,
      currency: line.currency
    }, null);
  });
}
