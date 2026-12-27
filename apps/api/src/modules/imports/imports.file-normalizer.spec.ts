// Multi-format import normalizer specs. All data is fictional; the DOCX
// shape (one Word file per class, S/N + Name + Gender, class only in the
// filename/heading) mirrors a real school's submission without using any
// real student names.

import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";

import { normalizeImportFiles, type ImportUploadFile } from "./imports.file-normalizer";

// --- minimal store-only zip writer (DOCX/XLSX container for fixtures) ---
function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipStore(entries: { name: string; data: Buffer; declaredSize?: number }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const declared = entry.declaredSize ?? entry.data.length;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(declared, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, entry.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(declared, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + entry.data.length;
  }
  const cdSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

function docxFile(
  originalname: string,
  tables: { heading?: string; rows: string[][] }[],
): ImportUploadFile {
  const body = tables
    .map((table) => {
      const heading = table.heading
        ? `<w:p><w:r><w:t>${table.heading}</w:t></w:r></w:p>`
        : "";
      const rows = table.rows
        .map(
          (row) =>
            `<w:tr>${row
              .map((cell) => `<w:tc><w:p><w:r><w:t>${cell}</w:t></w:r></w:p></w:tc>`)
              .join("")}</w:tr>`,
        )
        .join("");
      return `${heading}<w:tbl>${rows}</w:tbl>`;
    })
    .join("");
  const xml = `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
  const buffer = zipStore([
    { name: "[Content_Types].xml", data: Buffer.from("<Types/>") },
    { name: "word/document.xml", data: Buffer.from(xml) },
  ]);
  return { buffer, originalname, size: buffer.length };
}

function textFile(originalname: string, text: string): ImportUploadFile {
  const buffer = Buffer.from(text, "utf8");
  return { buffer, originalname, size: buffer.length };
}

describe("normalizeImportFiles", () => {
  it("passes a lone CSV through byte-for-byte", async () => {
    const file = textFile("students.csv", "fullName,gender\nAda Lovelace,F\n");
    const result = await normalizeImportFiles([file]);
    expect(result.formats).toEqual(["csv"]);
    expect(result.csvBuffer.equals(file.buffer)).toBe(true);
  });

  it("reads a per-class DOCX and injects Class from the filename", async () => {
    const file = docxFile("Class__Basic_2.docx", [
      {
        rows: [
          ["S/N", "Name", "Gender"],
          ["1", "Ada Lovelace", "F"],
          ["2", "Alan Turing", "M"],
        ],
      },
    ]);
    const result = await normalizeImportFiles([file]);
    expect(result.formats).toEqual(["docx"]);
    const csv = result.csvBuffer.toString("utf8");
    expect(csv).toContain("S/N,Name,Gender,Class");
    expect(csv).toContain("1,Ada Lovelace,F,Basic 2");
    expect(csv).toContain("2,Alan Turing,M,Basic 2");
  });

  it("merges several per-class DOCX files into one CSV", async () => {
    const basic = docxFile("Class__Basic_1.docx", [
      { rows: [["Name", "Gender"], ["Ada Lovelace", "F"]] },
    ]);
    const js = docxFile("Class__JS_1.docx", [
      { heading: "JS 1", rows: [["Name", "Gender", "Age"], ["Alan Turing", "M", "12"]] },
    ]);
    const result = await normalizeImportFiles([basic, js]);
    const csv = result.csvBuffer.toString("utf8");
    expect(result.fileCount).toBe(2);
    expect(csv).toContain("Ada Lovelace,F,Basic 1,");
    expect(csv).toContain("Alan Turing,M,JS 1,12");
  });

  it("uses a class heading above a DOCX table", async () => {
    const file = docxFile("students.docx", [
      { heading: "Nursery 2", rows: [["Name", "Gender"], ["Grace Hopper", "F"]] },
    ]);
    const csv = (await normalizeImportFiles([file])).csvBuffer.toString("utf8");
    expect(csv).toContain("Grace Hopper,F,Nursery 2");
  });

  it("refuses a DOCX with no table, clearly", async () => {
    const file = docxFile("letter.docx", []);
    await expect(normalizeImportFiles([file])).rejects.toMatchObject({
      code: "INVALID_FILE_FORMAT",
    });
  });

  it("reads XLSX sheets, dates as ISO, sheet name as class hint", async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet("Primary 3");
    sheet.addRow(["Name", "Gender", "Date of Birth", "Admission Number"]);
    sheet.addRow(["Ada Lovelace", "F", new Date(Date.UTC(2016, 4, 3)), "ADM/001"]);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
    const result = await normalizeImportFiles([
      { buffer, originalname: "pupils.xlsx", size: buffer.length },
    ]);
    const csv = result.csvBuffer.toString("utf8");
    expect(result.formats).toEqual(["xlsx"]);
    expect(csv).toContain("Ada Lovelace,F,2016-05-03,ADM/001,Primary 3");
  });

  it("reads TSV and semicolon TXT", async () => {
    const tsv = textFile("a.tsv", "Name\tGender\tClass\nAda Lovelace\tF\tBasic 1\n");
    expect((await normalizeImportFiles([tsv])).csvBuffer.toString("utf8")).toContain(
      "Ada Lovelace,F,Basic 1",
    );
    const txt = textFile("a.txt", "Name;Gender;Class\nAlan Turing;M;JS 2\n");
    expect((await normalizeImportFiles([txt])).csvBuffer.toString("utf8")).toContain(
      "Alan Turing,M,JS 2",
    );
  });

  it("rejects legacy .xls with the save-as fix", async () => {
    const buffer = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.alloc(64),
    ]);
    await expect(
      normalizeImportFiles([{ buffer, originalname: "old.xls", size: buffer.length }]),
    ).rejects.toMatchObject({ code: "INVALID_FILE_FORMAT" });
  });

  it("rejects a zip bomb by declared size before inflating", async () => {
    const buffer = zipStore([
      {
        name: "word/document.xml",
        data: Buffer.from("<w:document/>"),
        declaredSize: 500 * 1024 * 1024,
      },
    ]);
    await expect(
      normalizeImportFiles([{ buffer, originalname: "bomb.docx", size: buffer.length }]),
    ).rejects.toMatchObject({ code: "INVALID_FILE_FORMAT" });
  });

  it("rejects macro-bearing Office files", async () => {
    const buffer = zipStore([
      { name: "word/document.xml", data: Buffer.from("<w:document/>") },
      { name: "word/vbaProject.bin", data: Buffer.from("macro") },
    ]);
    await expect(
      normalizeImportFiles([{ buffer, originalname: "macro.docx", size: buffer.length }]),
    ).rejects.toMatchObject({ code: "INVALID_FILE_FORMAT" });
  });

  it("extracts a simple PDF table with a text layer", async () => {
    const pdf = minimalPdf([
      { x: 50, y: 750, text: "Name" },
      { x: 250, y: 750, text: "Gender" },
      { x: 350, y: 750, text: "Class" },
      { x: 50, y: 730, text: "Ada Lovelace" },
      { x: 250, y: 730, text: "F" },
      { x: 350, y: 730, text: "Basic 1" },
      { x: 50, y: 710, text: "Alan Turing" },
      { x: 250, y: 710, text: "M" },
      { x: 350, y: 710, text: "Basic 1" },
    ]);
    const result = await normalizeImportFiles([
      { buffer: pdf, originalname: "list.pdf", size: pdf.length },
    ]);
    const csv = result.csvBuffer.toString("utf8");
    expect(result.formats).toEqual(["pdf"]);
    expect(csv).toContain("Ada Lovelace,F,Basic 1");
    expect(csv).toContain("Alan Turing,M,Basic 1");
  });
});

// Hand-built one-page PDF with positioned text (no fixture files in repo).
function minimalPdf(items: { x: number; y: number; text: string }[]): Buffer {
  const content = items
    .map((i) => `BT /F1 12 Tf ${i.x} ${i.y} Td (${i.text}) Tj ET`)
    .join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf, "latin1");
}
