import { describe, expect, it } from "vitest";

import { attendanceCsv, PRESENCE_CSV_LIMIT, requireCompleteExport } from "./presence-csv.js";

describe("attendance CSV contract", () => {
  it("preserves UTF-8, commas, double quotes and multiline cells while neutralizing formulas", () => {
    const file = attendanceCsv(["name", "class", "duration"], [
      ["Ada, \"Fictional\"", "JSS\n1", 12],
      ["\u200b  =1+1", "+fixture", null],
      ["\t@fixture", "Èkó", 0],
    ]).toString("utf8");
    expect(file).toBe('\uFEFF"name","class","duration"\r\n"Ada, ""Fictional""","JSS\n1",12\r\n"\'\u200b  =1+1","\'+fixture",\r\n"\'\t@fixture","Èkó",0\r\n');
  });

  it("allows the exact bound and fails explicitly before writing an oversized export", () => {
    expect(() => requireCompleteExport(PRESENCE_CSV_LIMIT)).not.toThrow();
    expect(() => requireCompleteExport(PRESENCE_CSV_LIMIT + 1)).toThrowError(expect.objectContaining({
      code: "PRESENCE_EXPORT_TOO_LARGE", httpStatus: 413, details: { limit: 10_000 },
    }));
  });
});
