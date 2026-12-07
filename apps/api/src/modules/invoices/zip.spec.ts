import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { buildZip, crc32 } from "./zip.js";

// Reads the archive back the way an unzip tool does: end record, central
// directory, then each local entry, checking the CRC of what it inflates.
function readZip(zip: Buffer): Map<string, Buffer> {
  const end = zip.length - 22;
  expect(zip.readUInt32LE(end)).toBe(0x06054b50);
  const count = zip.readUInt16LE(end + 10);
  let p = zip.readUInt32LE(end + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i += 1) {
    expect(zip.readUInt32LE(p)).toBe(0x02014b50);
    const method = zip.readUInt16LE(p + 10);
    const crc = zip.readUInt32LE(p + 16);
    const csize = zip.readUInt32LE(p + 20);
    const usize = zip.readUInt32LE(p + 24);
    const nlen = zip.readUInt16LE(p + 28);
    const local = zip.readUInt32LE(p + 42);
    const name = zip.subarray(p + 46, p + 46 + nlen).toString("utf8");
    const dataStart = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(dataStart, dataStart + csize);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    expect(data.length).toBe(usize);
    expect(crc32(data)).toBe(crc);
    out.set(name, data);
    p += 46 + nlen;
  }
  return out;
}

describe("buildZip", () => {
  it("round-trips several entries, compressed and stored", () => {
    const text = Buffer.from("invoice ".repeat(500));
    const tiny = Buffer.from("x");
    const zip = buildZip([
      { name: "a.pdf", data: text },
      { name: "b.pdf", data: tiny },
    ]);
    const back = readZip(zip);
    expect([...back.keys()]).toEqual(["a.pdf", "b.pdf"]);
    expect(back.get("a.pdf")!.equals(text)).toBe(true);
    expect(back.get("b.pdf")!.equals(tiny)).toBe(true);
    expect(zip.length).toBeLessThan(text.length); // the repetitive entry was deflated
  });

  it("computes the standard CRC-32", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
  });

  it("is accepted by a real unzip tool", () => {
    const dir = mkdtempSync(join(tmpdir(), "zip-spec-"));
    try {
      const file = join(dir, "t.zip");
      writeFileSync(file, buildZip([{ name: "one.pdf", data: Buffer.from("%PDF-1.4 hello") }]));
      let out: string;
      try {
        out = execFileSync("unzip", ["-t", file], { encoding: "utf8" });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return; // no unzip on this machine
        throw e;
      }
      expect(out).toContain("No errors detected");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses an empty archive", () => {
    expect(() => buildZip([])).toThrow(RangeError);
  });
});
