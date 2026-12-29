import { describe, expect, it } from "vitest";
import {
  CsvFormatError,
  FIELD_LIMITS,
  IMPORT_HEADER,
  MAX_BYTES_PER_SEND,
  MAX_CSV_CHARACTERS,
  MAX_IMPORT_ROWS,
  MAX_MESSAGES_PER_SEND,
  buildImportMessages,
  chunkRows,
  groupForSendBatch,
  importMessageSchema,
  messageBytes,
  parseCsv,
  prepareImport,
  sendImportMessages,
  type ImportMessage,
  type ImportRow,
} from "../src/imports";

// The producer side of the bulk import, with no database and no real queue:
// CSV reading, the header and size checks, chunking and sendBatch grouping.

const HEADER = IMPORT_HEADER.join(",");
const ENVELOPE = { orgId: "org-test", userId: "user-test", requestId: "req-test" };
const IMPORT_ID = "11111111-2222-4333-8444-555555555555";

function csvOf(rows: string[]): string {
  return [HEADER, ...rows].join("\n");
}

function rowsOf(count: number): string[] {
  return Array.from({ length: count }, (_, i) => `2026-12-01,buyer${i}@example.com,Stapler,${(i % 9) + 1}`);
}

function errorOf(fn: () => unknown): CsvFormatError {
  try {
    fn();
  } catch (error) {
    if (error instanceof CsvFormatError) return error;
    throw error;
  }
  throw new Error("expected a CsvFormatError");
}

describe("parseCsv", () => {
  it("reads quoted fields with commas, quotes and line breaks, and keeps each record's first line", () => {
    const records = parseCsv('a,b\r\n"x, y","say ""hi""\nthere"\n\nlast,row\n');
    expect(records).toEqual([
      { line: 1, fields: ["a", "b"] },
      { line: 2, fields: ["x, y", 'say "hi"\nthere'] },
      { line: 5, fields: ["last", "row"] },
    ]);
  });

  it("refuses an unclosed quote and text after a closing quote", () => {
    expect(errorOf(() => parseCsv('a,"open\nb')).message).toMatch(/Line 1: a quoted field is never closed/);
    expect(errorOf(() => parseCsv('"done"x,b')).message).toMatch(/unexpected text after a closing quote/);
  });
});

describe("prepareImport", () => {
  it("turns each row into raw strings, quantity included, numbered by CSV line", () => {
    const rows = prepareImport(csvOf(["2026-12-01,a@example.com,Stapler,3", "2026-12-02,b@example.com,\"Pens, blue\",abc"]));
    expect(rows).toEqual([
      { rowNumber: 2, orderDate: "2026-12-01", customerEmail: "a@example.com", productName: "Stapler", quantity: "3" },
      { rowNumber: 3, orderDate: "2026-12-02", customerEmail: "b@example.com", productName: "Pens, blue", quantity: "abc" },
    ]);
  });

  it("trims the spaces around each field before checking its length, so a space after each comma is fine", () => {
    // Exactly at the limits once trimmed, but each field is over its limit with the spaces.
    const date = "2026-12-01";
    const quantity = "123456";
    const product = "P".repeat(FIELD_LIMITS.product_name);
    const rows = prepareImport(csvOf([`  ${date},  a@example.com , ${product} ,  ${quantity}  `]));
    expect(rows).toEqual([{ rowNumber: 2, orderDate: date, customerEmail: "a@example.com", productName: product, quantity }]);
  });

  it("accepts a byte order mark and a header with stray spaces or capitals", () => {
    const rows = prepareImport(`\uFEFF Order_Date, customer_email ,product_name,QUANTITY\n2026-12-01,a@example.com,Stapler,1`);
    expect(rows).toHaveLength(1);
  });

  it("refuses a wrong, reordered or missing header", () => {
    expect(errorOf(() => prepareImport("date,email,product,qty\n2026-12-01,a@x.com,Stapler,1")).message).toMatch(
      /header must be exactly: order_date,customer_email,product_name,quantity/,
    );
    expect(errorOf(() => prepareImport("customer_email,order_date,product_name,quantity\nx,y,z,1")).message).toMatch(/header must be exactly/);
    expect(errorOf(() => prepareImport("")).message).toMatch(/The CSV is empty/);
    expect(errorOf(() => prepareImport(HEADER + "\n")).message).toMatch(/no rows to import/);
  });

  it(`accepts ${MAX_IMPORT_ROWS} rows and refuses one more`, () => {
    expect(prepareImport(csvOf(rowsOf(MAX_IMPORT_ROWS)))).toHaveLength(MAX_IMPORT_ROWS);
    expect(errorOf(() => prepareImport(csvOf(rowsOf(MAX_IMPORT_ROWS + 1)))).message).toMatch(/2001 rows; the limit is 2000/);
  });

  it("refuses a CSV over the character limit before reading it", () => {
    expect(errorOf(() => prepareImport("x".repeat(MAX_CSV_CHARACTERS + 1))).message).toMatch(/the limit is 200000/);
  });

  it("refuses rows with the wrong number of fields, naming their lines", () => {
    const error = errorOf(() => prepareImport(csvOf(["2026-12-01,a@example.com,Stapler", "2026-12-01,a@example.com,Stapler,1,extra"])));
    expect(error.message).toMatch(/line 2 has 3 fields; line 3 has 5 fields/);
  });

  it("refuses a field over its length limit, naming the row and column", () => {
    const longName = "P".repeat(FIELD_LIMITS.product_name + 1);
    const error = errorOf(() => prepareImport(csvOf(["2026-12-01,a@example.com,Stapler,1", `2026-12-01,a@example.com,${longName},1234567`])));
    expect(error.message).toMatch(/line 3 product_name is 201 characters \(limit 200\); line 3 quantity is 7 characters \(limit 6\)/);
  });

  it("lists at most 10 problems, then says how many more", () => {
    const rows = Array.from({ length: 13 }, () => "2026-12-01,a@example.com,Stapler,1234567");
    expect(errorOf(() => prepareImport(csvOf(rows))).message).toMatch(/; and 3 more\.$/);
  });
});

describe("building and sending messages", () => {
  const rows = prepareImport(csvOf(rowsOf(120)));

  it("splits 120 rows into messages of 50, 50 and 20 that keep their row numbers", () => {
    const messages = buildImportMessages(ENVELOPE, IMPORT_ID, rows);
    expect(messages.map((m) => m.rows.length)).toEqual([50, 50, 20]);
    expect(messages[1].rows[0].rowNumber).toBe(52);
    expect(messages[2].rows.at(-1)?.rowNumber).toBe(121);
    for (const message of messages) {
      expect(importMessageSchema.parse(message)).toEqual(message);
      expect(message).toMatchObject({ v: 1, envelope: ENVELOPE, importId: IMPORT_ID });
    }
  });

  it("keeps every message under the queue's 128 KB limit even at the longest field lengths", () => {
    const longest: ImportRow = {
      rowNumber: 2,
      orderDate: "x".repeat(FIELD_LIMITS.order_date),
      customerEmail: "é".repeat(FIELD_LIMITS.customer_email),
      productName: "é".repeat(FIELD_LIMITS.product_name),
      quantity: "9".repeat(FIELD_LIMITS.quantity),
    };
    const [message] = buildImportMessages(ENVELOPE, IMPORT_ID, Array.from({ length: 50 }, () => longest));
    expect(messageBytes(message)).toBeLessThan(128_000);
  });

  it("never puts more than 100 messages in one sendBatch call", () => {
    const small = chunkRows(rows, 1)
      .slice(0, 1)
      .map((chunk): ImportMessage => ({ v: 1, envelope: ENVELOPE, importId: IMPORT_ID, rows: chunk }));
    const many = Array.from({ length: 250 }, () => small[0]);
    expect(groupForSendBatch(many).map((group) => group.length)).toEqual([100, 100, 50]);
  });

  it("splits by total size when long fields make 256 KB the limit, not the count", () => {
    const longRow: ImportRow = {
      rowNumber: 2,
      orderDate: "2026-12-01",
      customerEmail: "e".repeat(FIELD_LIMITS.customer_email),
      productName: "p".repeat(FIELD_LIMITS.product_name),
      quantity: "1",
    };
    const messages = buildImportMessages(ENVELOPE, IMPORT_ID, Array.from({ length: 1000 }, () => longRow));
    const groups = groupForSendBatch(messages);
    expect(groups.length).toBeGreaterThan(1);
    for (const group of groups) {
      expect(group.length).toBeLessThan(MAX_MESSAGES_PER_SEND);
      expect(group.reduce((sum, message) => sum + messageBytes(message), 0)).toBeLessThanOrEqual(MAX_BYTES_PER_SEND);
    }
    expect(groups.flat()).toEqual(messages);
  });

  it("sends every group to the queue in order, and stops at the first failure", async () => {
    const sent: ImportMessage[][] = [];
    const queue = {
      async sendBatch(batch: Iterable<MessageSendRequest<ImportMessage>>) {
        sent.push([...batch].map((request) => request.body));
      },
    };
    const messages = buildImportMessages(ENVELOPE, IMPORT_ID, rows);
    expect(await sendImportMessages(queue, messages)).toBe(1);
    expect(sent).toEqual([messages]);

    const failing = {
      async sendBatch(): Promise<void> {
        throw new Error("queue unavailable");
      },
    };
    await expect(sendImportMessages(failing, messages)).rejects.toThrow("queue unavailable");
  });
});
