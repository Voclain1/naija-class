// Multi-format import normalizer.
//
// Schools keep student lists in whatever they have: a Word table per class
// (Win-Right Kings Academy sent 16 .docx files, S/N + Name + Gender, class
// in the filename), an Excel workbook, a TSV export, sometimes a PDF.
// Telling those schools to "save as CSV first" is onboarding friction we
// can remove server-side.
//
// Design: NORMALIZE AT UPLOAD, CHANGE NOTHING DOWNSTREAM. Every accepted
// format is parsed into tables here and re-serialized as one canonical CSV
// buffer, which is what gets stored as source.csv. The mapping wizard,
// validate/commit workers, bad-rows and error-report downloads therefore
// keep working on exactly the bytes they already understand — no worker,
// schema or DTO change. The original file is NOT retained: the canonical
// CSV is the record of what was imported, and keeping a second copy of a
// PII-bearing document buys nothing.
//
// Accepted: CSV, TSV, TXT (delimiter-sniffed), XLSX (all visible sheets),
// DOCX (all tables), PDF with a text layer (best-effort table extraction).
// Multiple files in one upload are merged (union of columns) — that is the
// per-class-Word-file shape. When a table has no class column, a class
// hint from its heading / sheet name / filename (e.g. "Class__Basic_2.docx"
// or a "Basic 2" heading above the table) is injected as a `Class` column
// so the mapping wizard can auto-map it to classArm. Hints are only taken
// from text that actually looks like a class name; the admin sees the
// values in the sample rows before mapping, so a wrong hint is visible
// and correctable, never silent.
//
// Rejected clearly, never silently: legacy .xls/.doc (OLE binary — ask for
// .xlsx/.docx/CSV), macro-bearing Office files, encrypted/password files,
// scanned PDFs with no text layer, zips that are not Office documents.
//
// Security posture (uploads are untrusted, PII-bearing, tenant-scoped):
//   - Format is sniffed from magic bytes, not the extension or MIME type
//     (both are attacker-controlled and, from Nigerian school PCs, often
//     just wrong).
//   - DOCX/XLSX are zips: entry count, per-entry and total uncompressed
//     size, and compression ratio are all capped BEFORE inflation, and
//     inflation itself runs with a hard output cap (zip-bomb guard). Only
//     the entries we need are ever inflated; nothing is written to disk,
//     no path from the archive is ever used as a filesystem path.
//   - Macros are never executed and macro-bearing files are refused.
//     Spreadsheet formulas are read as their cached result only.
//   - Row/column/cell caps mirror the CSV preflight (10k rows enforced
//     there on the normalized CSV; columns/cells capped here).
//   - No new dependency: XLSX uses exceljs and PDF uses pdfjs-dist, both
//     already in apps/api. DOCX needs only word/document.xml out of the
//     zip, which Node's zlib + the small central-directory reader below
//     cover — adding a general unzip/XML stack for one entry was not
//     justified. pdf-parse stays disqualified (see curriculum
//     document-parser.ts for the cross-tenant leak that banned it).

import { inflateRawSync } from "node:zlib";

import { parse as parseCsv } from "csv-parse/sync";
import ExcelJS from "exceljs";

import { ValidationError } from "@school-kit/types";

export type ImportSourceFormat = "csv" | "tsv" | "txt" | "xlsx" | "docx" | "pdf";

export interface ImportUploadFile {
  buffer: Buffer;
  originalname: string;
  size: number;
}

export interface NormalizedImport {
  /** Canonical CSV bytes — stored as source.csv, parsed by preflight/workers. */
  csvBuffer: Buffer;
  formats: ImportSourceFormat[];
  /** Tables/sheets merged into the CSV (1 for a plain CSV). */
  tableCount: number;
  fileCount: number;
}

interface Table {
  headers: string[];
  rows: string[][];
  classHint: string | null;
}

const MAX_COLUMNS = 64;
const MAX_CELL_CHARS = 2_000;
const MAX_ZIP_ENTRIES = 512;
const MAX_ZIP_ENTRY_BYTES = 25 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 50 * 1024 * 1024;
const MAX_ZIP_RATIO = 100;

const CLASS_HINT_PATTERN =
  /\b(creche|crèche|pre[-\s]?nursery|reception|nursery|kindergarten|kg|basic|primary|pry|grade|year|form|jss?|sss?|ss|arm)\s*\d*\b/i;
const CLASS_HEADER_PATTERN = /^(class|classarm|classname|currentclass|arm)$/;

function invalid(message: string, reason?: string): ValidationError {
  return new ValidationError("INVALID_FILE_FORMAT", message, reason ? { reason } : undefined);
}

function looksLikeClass(text: string): boolean {
  return text.length > 0 && text.length <= 60 && CLASS_HINT_PATTERN.test(text);
}

/** "Class__Basic_2.docx" -> "Basic 2"; "students.docx" -> null. */
function classHintFromFilename(originalname: string): string | null {
  const stem = originalname.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
  const cleaned = stem.replace(/^class\s+/i, "").trim();
  return looksLikeClass(cleaned) ? cleaned : null;
}

function cleanCell(value: string): string {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > MAX_CELL_CHARS ? text.slice(0, MAX_CELL_CHARS) : text;
}

function tableFromRows(rawRows: string[][], classHint: string | null): Table | null {
  const rows = rawRows
    .map((row) => row.map((cell) => cleanCell(cell ?? "")))
    .filter((row) => row.some((cell) => cell.length > 0));
  if (rows.length === 0) return null;
  const width = Math.max(...rows.map((row) => row.length));
  if (width > MAX_COLUMNS) {
    throw invalid(
      `This file has ${width} columns. The limit is ${MAX_COLUMNS} columns per import.`,
    );
  }
  const headers = rows[0].map((header, i) => header || `Column ${i + 1}`);
  while (headers.length < width) headers.push(`Column ${headers.length + 1}`);
  const body = rows.slice(1).map((row) => {
    const padded = [...row];
    while (padded.length < width) padded.push("");
    return padded;
  });
  return { headers, rows: body, classHint };
}

function hasClassColumn(headers: string[]): boolean {
  return headers.some(
    (h) => CLASS_HEADER_PATTERN.test(h.toLowerCase().replace(/[^a-z0-9]/g, "")),
  );
}

/** Merge tables into one CSV: union of columns, class hint injected. */
function tablesToCsv(tables: Table[]): Buffer {
  const usable = tables.filter((t) => t.rows.length > 0);
  if (usable.length === 0) {
    throw invalid("No student rows were found in this file. Check it contains a table with a header row.");
  }
  const headers: string[] = [];
  const seen = new Set<string>();
  for (const table of usable) {
    const cols = hasClassColumn(table.headers) || !table.classHint
      ? table.headers
      : [...table.headers, "Class"];
    for (const header of cols) {
      const key = header.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        headers.push(header);
      }
    }
  }
  const escape = (cell: string) =>
    /[",\n\r]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell;
  const lines = [headers.map(escape).join(",")];
  for (const table of usable) {
    const injectClass = !hasClassColumn(table.headers) && table.classHint;
    for (const row of table.rows) {
      const byHeader = new Map<string, string>();
      table.headers.forEach((header, i) => byHeader.set(header.toLowerCase(), row[i] ?? ""));
      if (injectClass) byHeader.set("class", table.classHint as string);
      lines.push(headers.map((h) => escape(byHeader.get(h.toLowerCase()) ?? "")).join(","));
    }
  }
  return Buffer.from(lines.join("\n") + "\n", "utf8");
}

// ---------------------------------------------------------------------------
// Zip (DOCX/XLSX container) — central-directory reader with bomb guards.
// ---------------------------------------------------------------------------

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  encrypted: boolean;
}

function readZipEntries(buffer: Buffer): ZipEntry[] {
  // End of central directory: search the last 64KiB for its signature.
  const eocdSig = 0x06054b50;
  let eocd = -1;
  const start = Math.max(0, buffer.length - 65_557);
  for (let i = buffer.length - 22; i >= start; i--) {
    if (buffer.readUInt32LE(i) === eocdSig) {
      eocd = i;
      break;
    }
  }
  if (eocd === -1) throw invalid("This Office file is damaged and could not be opened.");
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw invalid("This file contains too many parts to import safely.");
  }
  const entries: ZipEntry[] = [];
  let offset = cdOffset;
  let totalUncompressed = 0;
  for (let n = 0; n < entryCount; n++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw invalid("This Office file is damaged and could not be opened.");
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localHeaderOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    // Zip-bomb guards, checked from declared sizes before any inflation.
    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      throw invalid("This file expands to more data than we can import safely.");
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_ZIP_TOTAL_BYTES) {
      throw invalid("This file expands to more data than we can import safely.");
    }
    if (compressedSize > 0 && uncompressedSize / compressedSize > MAX_ZIP_RATIO) {
      throw invalid("This file expands to more data than we can import safely.");
    }
    entries.push({
      name,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      encrypted: (flags & 0x1) !== 0,
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  if (entries.some((e) => /(^|\/)vbaProject\.bin$/i.test(e.name))) {
    throw invalid(
      "This file contains macros, so we cannot import it. Save it as .xlsx or .docx without macros and try again.",
    );
  }
  return entries;
}

function extractZipEntry(buffer: Buffer, entry: ZipEntry): Buffer {
  if (entry.encrypted) {
    throw invalid("This file is password-protected. Remove the password and try again.");
  }
  const offset = entry.localHeaderOffset;
  if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== 0x04034b50) {
    throw invalid("This Office file is damaged and could not be opened.");
  }
  const nameLength = buffer.readUInt16LE(offset + 26);
  const extraLength = buffer.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + nameLength + extraLength;
  const data = buffer.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.method === 0) return Buffer.from(data);
  if (entry.method === 8) {
    try {
      // Hard output cap: a lying header cannot inflate past its declared
      // size (already capped above).
      return inflateRawSync(data, { maxOutputLength: entry.uncompressedSize + 1 });
    } catch {
      throw invalid("This Office file is damaged and could not be opened.");
    }
  }
  throw invalid("This Office file uses a compression method we cannot read.");
}

// ---------------------------------------------------------------------------
// DOCX — tables out of word/document.xml.
// ---------------------------------------------------------------------------

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, "&");
}

function xmlText(fragment: string): string {
  const withBreaks = fragment
    .replace(/<w:tab\b[^>]*\/>/g, " ")
    .replace(/<w:br\b[^>]*\/>/g, " ");
  const parts: string[] = [];
  const re = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(withBreaks)) !== null) parts.push(decodeXmlEntities(match[1]));
  return parts.join(" ");
}

function parseDocx(buffer: Buffer, entries: ZipEntry[], filenameHint: string | null): Table[] {
  const documentEntry = entries.find((e) => e.name === "word/document.xml");
  if (!documentEntry) throw invalid("This Word file could not be read.");
  const xml = extractZipEntry(buffer, documentEntry).toString("utf8");

  const tables: Table[] = [];
  // Walk top-level tables in document order, remembering the last
  // paragraph before each one as its possible class heading.
  const tableRe = /<w:tbl(?:\s[^>]*)?>([\s\S]*?)<\/w:tbl>/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = tableRe.exec(xml)) !== null) {
    const before = xml.slice(lastIndex, match.index);
    const paragraphs = [...before.matchAll(/<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)]
      .map((p) => cleanCell(xmlText(p[1])))
      .filter((p) => p.length > 0);
    const heading = paragraphs[paragraphs.length - 1] ?? null;
    const headingHint = heading && looksLikeClass(heading)
      ? heading.replace(/^class\s*[:\-]\s*/i, "").trim()
      : null;

    const rows: string[][] = [];
    for (const rowMatch of match[1].matchAll(/<w:tr(?:\s[^>]*)?>([\s\S]*?)<\/w:tr>/g)) {
      const cells: string[] = [];
      for (const cellMatch of rowMatch[1].matchAll(/<w:tc(?:\s[^>]*)?>([\s\S]*?)<\/w:tc>/g)) {
        cells.push(xmlText(cellMatch[1]));
        const span = /<w:gridSpan[^>]*w:val="(\d+)"/.exec(cellMatch[1]);
        if (span) for (let s = 1; s < Number(span[1]); s++) cells.push("");
      }
      if (cells.length > 0) rows.push(cells);
    }
    const table = tableFromRows(rows, headingHint ?? filenameHint);
    if (table) tables.push(table);
    lastIndex = match.index + match[0].length;
  }
  if (tables.length === 0) {
    throw invalid(
      "No table was found in this Word file. Put the student list in a table with a header row (for example Name, Gender, Class) and try again.",
    );
  }
  return tables;
}

// ---------------------------------------------------------------------------
// XLSX — exceljs, already a dependency. Formulas read as cached results.
// ---------------------------------------------------------------------------

function xlsxCellText(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") {
    if ("richText" in value) return value.richText.map((part) => part.text).join(" ");
    if ("text" in value) return String(value.text ?? "");
    if ("result" in value) return xlsxCellText(value.result as ExcelJS.CellValue);
    if ("error" in value) return "";
    return "";
  }
  return String(value);
}

async function parseXlsx(buffer: Buffer, filenameHint: string | null): Promise<Table[]> {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer as unknown as ExcelJS.Buffer);
  } catch {
    throw invalid("This Excel file could not be opened. It may be damaged or password-protected.");
  }
  const tables: Table[] = [];
  workbook.eachSheet((sheet) => {
    if (sheet.state !== "visible") return;
    const rows: string[][] = [];
    sheet.eachRow({ includeEmpty: false }, (row) => {
      const cells: string[] = [];
      row.eachCell({ includeEmpty: true }, (cell) => {
        cells[Number(cell.col) - 1] = xlsxCellText(cell.value);
      });
      rows.push(cells.map((c) => c ?? ""));
    });
    const sheetHint = looksLikeClass(sheet.name.trim()) ? sheet.name.trim() : null;
    const table = tableFromRows(rows, sheetHint ?? filenameHint);
    if (table) tables.push(table);
  });
  if (tables.length === 0) {
    throw invalid("No student rows were found in this Excel file.");
  }
  return tables;
}

// ---------------------------------------------------------------------------
// PDF — text layer only, best-effort columns from the header line.
// ---------------------------------------------------------------------------

type PdfjsModule = typeof import("pdfjs-dist/legacy/build/pdf.mjs");
const importEsmViaFunction = new Function("specifier", "return import(specifier)") as (
  specifier: string,
) => Promise<PdfjsModule>;

async function importPdfjs(): Promise<PdfjsModule> {
  const specifier = "pdfjs-dist/legacy/build/pdf.mjs";
  try {
    return await importEsmViaFunction(specifier);
  } catch (err) {
    // Vitest's VM has no dynamic-import callback; plain import works there
    // and the Function bridge works in the compiled CJS bundle. Same
    // pairing as curriculum/document-parser.ts.
    if (!/dynamic import callback was not specified/i.test(String(err))) throw err;
    return (await import(specifier)) as PdfjsModule;
  }
}

const PDF_HEADER_KEYWORDS = [
  "name", "gender", "sex", "class", "admission", "dob", "date of birth", "age",
];

async function parsePdf(buffer: Buffer, filenameHint: string | null): Promise<Table[]> {
  const pdfjs = await importPdfjs();
  let doc: Awaited<ReturnType<PdfjsModule["getDocument"]>["promise"]>;
  try {
    doc = await pdfjs.getDocument({ data: new Uint8Array(buffer) }).promise;
  } catch {
    throw invalid("This PDF could not be opened. It may be damaged or password-protected.");
  }
  try {
    const tables: Table[] = [];
    let totalChars = 0;
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
      const page = await doc.getPage(pageNo);
      const content = await page.getTextContent();
      const items = content.items
        .filter((item): item is typeof item & { str: string; transform: number[] } =>
          "str" in item && item.str.trim().length > 0)
        .map((item) => ({ text: item.str.trim(), x: item.transform[4], y: item.transform[5] }));
      totalChars += items.reduce((sum, item) => sum + item.text.length, 0);
      // Group into lines by y (PDF origin is bottom-left: sort descending).
      const lines: { y: number; items: typeof items }[] = [];
      for (const item of [...items].sort((a, b) => b.y - a.y || a.x - b.x)) {
        const line = lines.find((l) => Math.abs(l.y - item.y) <= 2);
        if (line) line.items.push(item);
        else lines.push({ y: item.y, items: [item] });
      }
      for (const line of lines) line.items.sort((a, b) => a.x - b.x);

      let headerIndex = -1;
      let boundaries: number[] = [];
      let headers: string[] = [];
      for (let i = 0; i < lines.length; i++) {
        const texts = lines[i].items.map((item) => item.text.toLowerCase());
        const hits = PDF_HEADER_KEYWORDS.filter((kw) =>
          texts.some((t) => t === kw || t.startsWith(`${kw} `)));
        if (hits.length >= 2 && lines[i].items.length >= 2) {
          headerIndex = i;
          headers = lines[i].items.map((item) => item.text);
          boundaries = lines[i].items.map((item) => item.x);
          break;
        }
      }
      if (headerIndex === -1) continue;
      const heading = headerIndex > 0
        ? lines[headerIndex - 1].items.map((item) => item.text).join(" ")
        : null;
      const rows: string[][] = [headers];
      for (let i = headerIndex + 1; i < lines.length; i++) {
        const cells = headers.map(() => "");
        for (const item of lines[i].items) {
          let col = 0;
          for (let b = 0; b < boundaries.length; b++) {
            if (item.x >= boundaries[b] - 4) col = b;
          }
          cells[col] = cells[col] ? `${cells[col]} ${item.text}` : item.text;
        }
        if (cells.some((c) => c.length > 0)) rows.push(cells);
      }
      const hint = heading && looksLikeClass(heading) ? heading : filenameHint;
      const table = tableFromRows(rows, hint);
      if (table) tables.push(table);
    }
    if (totalChars < 50) {
      throw invalid(
        "This PDF looks like a scan with no readable text. Use the Word or Excel file, or scan the register with Smart Import instead.",
      );
    }
    if (tables.length === 0) {
      throw invalid(
        "No student table was found in this PDF. A Word, Excel or CSV file will import more reliably.",
      );
    }
    return tables;
  } finally {
    await doc.destroy();
  }
}

// ---------------------------------------------------------------------------
// Delimited text (CSV / TSV / TXT).
// ---------------------------------------------------------------------------

function parseDelimited(buffer: Buffer, delimiter: string): Table[] {
  let rows: string[][];
  try {
    rows = parseCsv(buffer, {
      bom: true,
      skip_empty_lines: true,
      trim: false,
      relax_quotes: true,
      columns: false,
      delimiter,
    }) as string[][];
  } catch {
    throw invalid("Could not read this file. Check the formatting and try again.");
  }
  const table = tableFromRows(rows, null);
  if (!table) throw invalid("The uploaded file is empty.");
  return [table];
}

function sniffDelimiter(buffer: Buffer): string | null {
  const text = buffer.subarray(0, 8192).toString("utf8");
  const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0).slice(0, 5);
  if (lines.length === 0) return null;
  let best: { delimiter: string; score: number } | null = null;
  for (const delimiter of ["\t", ",", ";", "|"]) {
    const counts = lines.map((l) => l.split(delimiter).length - 1);
    if (counts[0] === 0) continue;
    const consistent = counts.filter((c) => c === counts[0]).length;
    const score = counts[0] * consistent;
    if (!best || score > best.score) best = { delimiter, score };
  }
  return best?.delimiter ?? null;
}

// ---------------------------------------------------------------------------
// Entry point.
// ---------------------------------------------------------------------------

async function normalizeOne(file: ImportUploadFile): Promise<{ format: ImportSourceFormat; tables: Table[] }> {
  const { buffer, originalname } = file;
  const filenameHint = classHintFromFilename(originalname);
  const ext = (originalname.split(".").pop() ?? "").toLowerCase();

  if (buffer.subarray(0, 5).toString("latin1") === "%PDF-") {
    return { format: "pdf", tables: await parsePdf(buffer, filenameHint) };
  }
  // OLE compound file: legacy .xls/.doc. No maintained reader in the tree;
  // refuse with the fix instead of failing obscurely downstream.
  if (buffer.length >= 8 && buffer.readUInt32LE(0) === 0xe011cfd0) {
    throw invalid(
      "This is an old-format Excel/Word file (.xls/.doc). Open it and save as .xlsx, .docx or CSV, then upload again.",
    );
  }
  if (buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50) {
    const entries = readZipEntries(buffer);
    if (entries.some((e) => e.name === "word/document.xml")) {
      return { format: "docx", tables: parseDocx(buffer, entries, filenameHint) };
    }
    if (entries.some((e) => e.name === "xl/workbook.xml")) {
      return { format: "xlsx", tables: await parseXlsx(buffer, filenameHint) };
    }
    throw invalid("This zip file is not a Word or Excel document. Upload the .docx/.xlsx file itself.");
  }
  if (ext === "docx" || ext === "xlsx" || ext === "pdf") {
    throw invalid(`This file is named .${ext} but its contents are not a valid ${ext.toUpperCase()} file.`);
  }
  // Text formats.
  if (ext === "tsv") return { format: "tsv", tables: parseDelimited(buffer, "\t") };
  const delimiter = sniffDelimiter(buffer);
  if (ext === "txt") {
    if (!delimiter) {
      throw invalid(
        "This text file has no columns we can detect. Separate columns with tabs or commas, with a header row first.",
      );
    }
    return { format: "txt", tables: parseDelimited(buffer, delimiter) };
  }
  // .csv or unknown extension with text content: comma unless sniffing
  // clearly says otherwise (Excel in some locales exports ";" CSVs).
  return {
    format: "csv",
    tables: parseDelimited(buffer, delimiter && delimiter !== "," ? delimiter : ","),
  };
}

/**
 * Normalize one or more uploaded files into a single canonical CSV.
 * A lone CSV keeps its original bytes (existing behaviour, byte-for-byte);
 * everything else is parsed and re-serialized.
 */
export async function normalizeImportFiles(
  files: ImportUploadFile[],
): Promise<NormalizedImport> {
  if (files.length === 0) throw invalid("No file uploaded.");
  const lone = files[0];
  const loneExt = (lone.originalname.split(".").pop() ?? "").toLowerCase();
  const isPlainCsv =
    files.length === 1 &&
    (loneExt === "csv" || loneExt === "") &&
    !(lone.buffer.length >= 4 && lone.buffer.readUInt32LE(0) === 0x04034b50) &&
    lone.buffer.subarray(0, 5).toString("latin1") !== "%PDF-" &&
    sniffDelimiter(lone.buffer) === ",";
  if (isPlainCsv) {
    return { csvBuffer: lone.buffer, formats: ["csv"], tableCount: 1, fileCount: 1 };
  }
  const formats: ImportSourceFormat[] = [];
  const tables: Table[] = [];
  for (const file of files) {
    const normalized = await normalizeOne(file);
    formats.push(normalized.format);
    tables.push(...normalized.tables);
  }
  return {
    csvBuffer: tablesToCsv(tables),
    formats,
    tableCount: tables.length,
    fileCount: files.length,
  };
}
