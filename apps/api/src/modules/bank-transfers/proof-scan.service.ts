import { connect } from "node:net";
import { inflateSync } from "node:zlib";

import { Injectable, Logger, Optional } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

export type ProofKind = "jpg" | "png" | "pdf";
export type ScanVerdict =
  | { verdict: "CLEAN" }
  | { verdict: "MALICIOUS"; reason: string }
  /** The scanner could not decide (ClamAV configured but unreachable, or a parser failure). Hold the file. */
  | { verdict: "ERROR"; reason: string };

// PDF names that run code, open things or pull in other content. A bank
// statement or a screenshot exported to PDF has none of them.
const ACTIVE_PDF_NAMES =
  /\/(JavaScript|JS|Launch|OpenAction|AA|EmbeddedFile|EmbeddedFiles|RichMedia|XFA|SubmitForm|ImportData|GoToR|GoToE|Encrypt)(?![A-Za-z0-9])/;
// A name written with #xx escapes can spell "/JavaScript" past the check above.
const ESCAPED_PDF_NAME = /\/[A-Za-z0-9_.-]*#[0-9A-Fa-f]{2}/;
// Markup that has no business inside a photo: the polyglot trick.
const IMAGE_MARKUP = /<\s*(script|html|svg|iframe|\?php)|javascript:/i;

const MAX_INFLATED = 8 * 1024 * 1024;
const CLAMD_TIMEOUT_MS = 10_000;

// Proof-of-transfer safety net (issue #577 P1). Two layers, deliberately:
//
//   1. A built-in STATIC check that always runs: the file must be a
//      structurally complete PNG / JPEG / PDF, carry no markup masquerading
//      inside an image, and no active content in a PDF (including inside
//      Flate-compressed object streams, which are inflated with a hard size cap).
//   2. ClamAV, when the platform sets CLAMAV_HOST. If it is configured and
//      cannot be reached, the file is QUARANTINED rather than waved through.
//
// The static layer is NOT antivirus: it cannot know a signature. It removes the
// PDF/polyglot routes a proof upload is actually exposed to; the files are also
// never rendered inline (attachment download only). ClamAV is the real scanner
// and is optional until the platform provides one.
@Injectable()
export class ProofScanService {
  private readonly logger = new Logger(ProofScanService.name);
  private readonly host: string | undefined;
  private readonly port: number;

  constructor(@Optional() config?: ConfigService) {
    this.host = config?.get<string>("CLAMAV_HOST") || process.env.CLAMAV_HOST || undefined;
    const port = Number(config?.get<string>("CLAMAV_PORT") ?? process.env.CLAMAV_PORT ?? 3310);
    this.port = Number.isInteger(port) && port > 0 && port < 65536 ? port : 3310;
  }

  get clamConfigured(): boolean {
    return !!this.host;
  }

  async scan(buffer: Buffer, kind: ProofKind): Promise<ScanVerdict> {
    let local: ScanVerdict;
    try {
      local = staticScan(buffer, kind);
    } catch (err) {
      this.logger.warn(`Static proof scan failed to run: ${String(err)}`);
      return { verdict: "ERROR", reason: "static scan failed" };
    }
    if (local.verdict !== "CLEAN") return local;
    if (!this.host) return local;
    return this.clamScan(buffer);
  }

  private clamScan(buffer: Buffer): Promise<ScanVerdict> {
    return new Promise((resolve) => {
      const socket = connect({ host: this.host, port: this.port });
      let reply = "";
      let settled = false;
      const done = (v: ScanVerdict) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(v);
      };
      socket.setTimeout(CLAMD_TIMEOUT_MS, () => done({ verdict: "ERROR", reason: "clamav timeout" }));
      socket.on("error", () => done({ verdict: "ERROR", reason: "clamav unreachable" }));
      socket.on("data", (d) => (reply += d.toString("utf8")));
      socket.on("end", () => {
        const text = reply.replace(/\0/g, "").trim();
        if (/\bFOUND$/.test(text)) return done({ verdict: "MALICIOUS", reason: "antivirus signature" });
        if (/\bOK$/.test(text)) return done({ verdict: "CLEAN" });
        return done({ verdict: "ERROR", reason: "clamav gave no verdict" });
      });
      socket.on("connect", () => {
        socket.write("zINSTREAM\0");
        for (let i = 0; i < buffer.length; i += 64 * 1024) {
          const chunk = buffer.subarray(i, i + 64 * 1024);
          const len = Buffer.alloc(4);
          len.writeUInt32BE(chunk.length);
          socket.write(len);
          socket.write(chunk);
        }
        socket.write(Buffer.alloc(4));
      });
    });
  }
}

export function staticScan(buffer: Buffer, kind: ProofKind): ScanVerdict {
  const bad = (reason: string): ScanVerdict => ({ verdict: "MALICIOUS", reason });
  if (kind === "png") return scanPng(buffer, bad);
  if (kind === "jpg") return scanJpeg(buffer, bad);
  return scanPdf(buffer, bad);
}

function scanPng(b: Buffer, bad: (r: string) => ScanVerdict): ScanVerdict {
  // signature, then chunks [len][type][data][crc] until IEND; nothing may follow IEND.
  let pos = 8;
  let first = true;
  while (pos + 12 <= b.length) {
    const len = b.readUInt32BE(pos);
    const type = b.subarray(pos + 4, pos + 8).toString("latin1");
    if (first && type !== "IHDR") return bad("png: missing header chunk");
    first = false;
    if (len > b.length) return bad("png: chunk length out of range");
    const end = pos + 12 + len;
    if (end > b.length) return bad("png: truncated chunk");
    if (type === "IEND") {
      if (end !== b.length) return bad("png: data after the end marker");
      return IMAGE_MARKUP.test(b.toString("latin1")) ? bad("png: embedded markup") : { verdict: "CLEAN" };
    }
    pos = end;
  }
  return bad("png: no end marker");
}

function scanJpeg(b: Buffer, bad: (r: string) => ScanVerdict): ScanVerdict {
  if (b.length < 4 || b[b.length - 2] !== 0xff || b[b.length - 1] !== 0xd9) return bad("jpeg: no end marker");
  return IMAGE_MARKUP.test(b.toString("latin1")) ? bad("jpeg: embedded markup") : { verdict: "CLEAN" };
}

function scanPdf(b: Buffer, bad: (r: string) => ScanVerdict): ScanVerdict {
  const text = b.toString("latin1");
  if (!text.includes("%%EOF", Math.max(0, text.length - 2048))) return bad("pdf: no end marker");
  const check = (s: string): string | null => {
    if (ESCAPED_PDF_NAME.test(s)) return "pdf: obfuscated name";
    const m = ACTIVE_PDF_NAMES.exec(s);
    return m ? `pdf: active content (${m[1]})` : null;
  };

  // Split the file into its readable structure and its stream bodies. Binary
  // stream bytes are never pattern-matched raw (random data would trip the
  // name checks); a Flate stream is inflated, bounded, and its CONTENT checked.
  const structure: string[] = [];
  const flate: Buffer[] = [];
  const re = /stream\r?\n/g;
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const start = m.index + m[0].length;
    const end = text.indexOf("endstream", start);
    if (end < 0) break;
    const dictStart = text.lastIndexOf("<<", m.index);
    const dict = dictStart >= 0 ? text.slice(Math.max(dictStart, cursor), m.index) : "";
    structure.push(text.slice(cursor, start));
    if (/\/FlateDecode/.test(dict)) flate.push(b.subarray(start, end));
    cursor = end;
    re.lastIndex = end + 9;
  }
  structure.push(text.slice(cursor));
  const direct = check(structure.join("\n"));
  if (direct) return bad(direct);

  for (const body of flate.slice(0, 256)) {
    let inflated: string;
    try {
      inflated = inflateSync(body, { maxOutputLength: MAX_INFLATED }).toString("latin1");
    } catch (err) {
      // Too big to inspect: hold it. Anything else (not plain zlib: a predictor,
      // image data) has nothing a name check could find.
      if ((err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
        return { verdict: "ERROR", reason: "pdf: a stream is too large to inspect" };
      }
      continue;
    }
    // Only structured (object-stream / dictionary) content is name-checked.
    if (/^\s*[0-9]+\s+[0-9]+\s|<<|\/Type/.test(inflated.slice(0, 4096))) {
      const hit = check(inflated);
      if (hit) return bad(hit);
    }
  }
  return { verdict: "CLEAN" };
}
