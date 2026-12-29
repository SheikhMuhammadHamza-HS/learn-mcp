import { z } from "zod";
import type { TenantEnvelope } from "./tenant";

// Bulk order import, the producer side (PLAN.md section 2): read the CSV,
// check its header and size limits, split the rows into messages and send
// them to the order-imports queue. The consumer side is in
// src/import-consumer.ts. No database or tenant lookups here, so every rule
// in this file can be tested without Neon.

// The queue names in wrangler.jsonc. The step number in them keeps a later
// step, which copies this config, from taking this step's messages.
export const ORDER_IMPORTS_QUEUE = "learn-mcp-step-12-order-imports";
export const ORDER_IMPORTS_DLQ = "learn-mcp-step-12-order-imports-dlq";
/** The main consumer's max_retries in wrangler.jsonc, quoted in the dead-letter reason. */
export const ORDER_IMPORTS_MAX_RETRIES = 3;

/** The CSV's first line, exactly. One row is one order with one product (decision D2). */
export const IMPORT_HEADER = ["order_date", "customer_email", "product_name", "quantity"] as const;
export type ImportColumn = (typeof IMPORT_HEADER)[number];

export const MAX_CSV_CHARACTERS = 200_000;
export const MAX_IMPORT_ROWS = 2_000;
export const ROWS_PER_MESSAGE = 50;

/**
 * The longest each field may be. Checked before anything is queued, so a
 * message never grows past the queue's 128 KB limit: 50 rows at these
 * lengths is about 25 KB.
 */
export const FIELD_LIMITS: Record<ImportColumn, number> = {
  order_date: 10,
  customer_email: 254,
  product_name: 200,
  quantity: 6,
};

// Cloudflare Queues limits for one sendBatch call: at most 100 messages and
// 256 KB in total (1 KB = 1000 bytes). About 100 bytes of Cloudflare's own
// metadata per message count toward the size, so that is added as a margin.
export const MAX_MESSAGES_PER_SEND = 100;
export const MAX_BYTES_PER_SEND = 256_000;
export const MAX_BYTES_PER_MESSAGE = 128_000;
export const MESSAGE_OVERHEAD_BYTES = 100;

/** How many offending rows an error lists before it stops, so the error stays short. */
const MAX_LISTED_PROBLEMS = 10;

/**
 * One CSV row as it travels in a message. Every field is the (trimmed) raw string
 * from the CSV, quantity included: the consumer parses and validates each
 * row on its own, so a bad value fails that row, never the whole message.
 */
export const importRowSchema = z.object({
  rowNumber: z.number().int().min(2),
  orderDate: z.string().max(FIELD_LIMITS.order_date),
  customerEmail: z.string().max(FIELD_LIMITS.customer_email),
  productName: z.string().max(FIELD_LIMITS.product_name),
  quantity: z.string().max(FIELD_LIMITS.quantity),
});
export type ImportRow = z.infer<typeof importRowSchema>;

/** The body of one order-imports message. The consumer checks every message against this. */
export const importMessageSchema = z.object({
  v: z.literal(1),
  envelope: z.object({
    orgId: z.string().min(1),
    userId: z.string().min(1),
    requestId: z.string().min(1),
  }),
  importId: z.uuid(),
  rows: z.array(importRowSchema).min(1).max(ROWS_PER_MESSAGE),
});
export type ImportMessage = z.infer<typeof importMessageSchema>;

/** A problem with the CSV as a whole. Its message is written for the user and safe to show as-is. */
export class CsvFormatError extends Error {}

/** One parsed CSV record and the line it starts on (a quoted field may span lines). */
interface CsvRecord {
  line: number;
  fields: string[];
}

/**
 * A small CSV reader (RFC 4180 style): fields split by commas, a field in
 * double quotes may hold commas, line breaks and "" for one quote. Written
 * here rather than added as a dependency, because this is all the import
 * needs. Accepts \n and \r\n line endings and skips blank lines.
 */
export function parseCsv(text: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let fields: string[] = [];
  let field = "";
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;
  // True once the current field started with a quote and that quote closed,
  // so a stray character after the closing quote can be reported.
  let afterQuote = false;

  const endRecord = () => {
    fields.push(field);
    // A blank line is one empty field: skip it rather than make an empty row.
    if (!(fields.length === 1 && fields[0] === "")) records.push({ line: recordLine, fields });
    fields = [];
    field = "";
    afterQuote = false;
  };

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (inQuotes) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
          afterQuote = true;
        }
      } else {
        if (char === "\n") line += 1;
        field += char;
      }
      continue;
    }
    if (char === '"' && field === "" && !afterQuote) {
      inQuotes = true;
    } else if (char === ",") {
      fields.push(field);
      field = "";
      afterQuote = false;
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[i + 1] === "\n") i += 1;
      endRecord();
      line += 1;
      recordLine = line;
    } else if (afterQuote) {
      throw new CsvFormatError(`Line ${line}: unexpected text after a closing quote. Put the whole field inside the quotes.`);
    } else {
      field += char;
    }
  }
  if (inQuotes) {
    throw new CsvFormatError(`Line ${recordLine}: a quoted field is never closed. Check for a missing " character.`);
  }
  endRecord();
  return records;
}

/** Lists up to MAX_LISTED_PROBLEMS items, then says how many more there are. */
function listProblems(problems: string[]): string {
  const shown = problems.slice(0, MAX_LISTED_PROBLEMS).join("; ");
  const more = problems.length - MAX_LISTED_PROBLEMS;
  return more > 0 ? `${shown}; and ${more} more` : shown;
}

/**
 * Reads the CSV and checks everything the tool checks before queuing:
 * the exact header, 1 to MAX_IMPORT_ROWS rows, the right number of fields
 * on every row and every field within its length limit. Any problem
 * throws a CsvFormatError and nothing is queued. Values are not validated
 * here (dates, emails, quantities): the consumer does that row by row.
 */
export function prepareImport(csv: string): ImportRow[] {
  if (csv.length > MAX_CSV_CHARACTERS) {
    throw new CsvFormatError(`The CSV is ${csv.length} characters long; the limit is ${MAX_CSV_CHARACTERS}. Split it into smaller files.`);
  }
  // A spreadsheet may save a byte order mark before the header.
  const records = parseCsv(csv.startsWith("\uFEFF") ? csv.slice(1) : csv);
  if (records.length === 0) {
    throw new CsvFormatError(`The CSV is empty. Its first line must be the header: ${IMPORT_HEADER.join(",")}`);
  }

  const [header, ...dataRows] = records;
  const headerMatches =
    header.fields.length === IMPORT_HEADER.length &&
    header.fields.every((name, index) => name.trim().toLowerCase() === IMPORT_HEADER[index]);
  if (!headerMatches) {
    throw new CsvFormatError(
      `The header must be exactly: ${IMPORT_HEADER.join(",")} (in this order). Found: ${header.fields.join(",")}`,
    );
  }

  if (dataRows.length === 0) {
    throw new CsvFormatError("The CSV has a header but no rows to import.");
  }
  if (dataRows.length > MAX_IMPORT_ROWS) {
    throw new CsvFormatError(
      `The CSV has ${dataRows.length} rows; the limit is ${MAX_IMPORT_ROWS} per import. Split it into smaller files.`,
    );
  }

  const columnProblems = dataRows
    .filter((record) => record.fields.length !== IMPORT_HEADER.length)
    .map((record) => `line ${record.line} has ${record.fields.length} fields`);
  if (columnProblems.length > 0) {
    throw new CsvFormatError(
      `Every row needs exactly ${IMPORT_HEADER.length} fields (${IMPORT_HEADER.join(",")}). ` +
        `Fix these and send the whole CSV again: ${listProblems(columnProblems)}.`,
    );
  }

  // Spaces around a value (as in "a, b, c") are not part of it, so each
  // field is trimmed before its length is checked and before it is queued.
  const trimmedRows = dataRows.map((record) => ({ line: record.line, fields: record.fields.map((value) => value.trim()) }));

  const lengthProblems: string[] = [];
  for (const record of trimmedRows) {
    IMPORT_HEADER.forEach((column, index) => {
      const value = record.fields[index];
      if (value.length > FIELD_LIMITS[column]) {
        lengthProblems.push(`line ${record.line} ${column} is ${value.length} characters (limit ${FIELD_LIMITS[column]})`);
      }
    });
  }
  if (lengthProblems.length > 0) {
    throw new CsvFormatError(`Some fields are too long, so nothing was queued. Fix these and send the whole CSV again: ${listProblems(lengthProblems)}.`);
  }

  return trimmedRows.map((record) => ({
    rowNumber: record.line,
    orderDate: record.fields[0],
    customerEmail: record.fields[1],
    productName: record.fields[2],
    quantity: record.fields[3],
  }));
}

/** Splits rows into consecutive chunks of at most `size`. */
export function chunkRows<T>(rows: T[], size: number = ROWS_PER_MESSAGE): T[][] {
  const chunks: T[][] = [];
  for (let start = 0; start < rows.length; start += size) chunks.push(rows.slice(start, start + size));
  return chunks;
}

/** One message per chunk of rows, each carrying the tenant envelope and the import ID. */
export function buildImportMessages(envelope: TenantEnvelope, importId: string, rows: ImportRow[]): ImportMessage[] {
  return chunkRows(rows).map((chunk) => ({ v: 1, envelope, importId, rows: chunk }));
}

/** A message's size as the queue counts it: its JSON in UTF-8 bytes, plus Cloudflare's metadata margin. */
export function messageBytes(message: ImportMessage): number {
  return new TextEncoder().encode(JSON.stringify(message)).length + MESSAGE_OVERHEAD_BYTES;
}

/**
 * Groups messages for sendBatch so that no call goes over either limit: at
 * most 100 messages and at most 256 KB in total. A message that would push a
 * group over either limit starts the next group.
 */
export function groupForSendBatch(messages: ImportMessage[]): ImportMessage[][] {
  const groups: ImportMessage[][] = [];
  let group: ImportMessage[] = [];
  let groupBytes = 0;
  for (const message of messages) {
    const bytes = messageBytes(message);
    // Can't happen with the field limits above; checked so a future change to
    // them fails loudly here instead of at the queue.
    if (bytes > MAX_BYTES_PER_MESSAGE) {
      throw new Error(`An import message is ${bytes} bytes; the queue's limit is ${MAX_BYTES_PER_MESSAGE}.`);
    }
    if (group.length === MAX_MESSAGES_PER_SEND || groupBytes + bytes > MAX_BYTES_PER_SEND) {
      groups.push(group);
      group = [];
      groupBytes = 0;
    }
    group.push(message);
    groupBytes += bytes;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

/**
 * The one queue method the producer uses, and only the part of it it uses
 * (the response is ignored), so the ORDER_IMPORTS binding fits it and tests
 * can pass a small fake queue.
 */
export interface ImportQueue {
  sendBatch(messages: Iterable<MessageSendRequest<ImportMessage>>): Promise<unknown>;
}

/** Sends every message, one sendBatch call per group. Throws if any call fails. */
export async function sendImportMessages(queue: ImportQueue, messages: ImportMessage[]): Promise<number> {
  const groups = groupForSendBatch(messages);
  for (const group of groups) {
    await queue.sendBatch(group.map((body) => ({ body })));
  }
  return groups.length;
}
