import { describe, expect, it } from "vitest";
import { adjacentSelection, parseTxnParam, txnParam } from "./transaction-detail";

describe("transaction detail deep link", () => {
  it("round-trips a selection", () => {
    const selection = { type: "INBOUND_CREDIT" as const, id: "abc-123" };
    expect(parseTxnParam(txnParam(selection))).toEqual(selection);
  });
  it("rejects unknown types and missing ids", () => {
    expect(parseTxnParam("EXPENSE:abc")).toBeNull();
    expect(parseTxnParam("PAYMENT:")).toBeNull();
    expect(parseTxnParam(null)).toBeNull();
  });
  it("steps prev/next and stops at the ends", () => {
    const rows = [{ type: "PAYMENT" as const, id: "1" }, { type: "REFUND" as const, id: "2" }] as const;
    expect(adjacentSelection([...rows], rows[0], 1)).toEqual(rows[1]);
    expect(adjacentSelection([...rows], rows[0], -1)).toBeNull();
    expect(adjacentSelection([...rows], rows[1], 1)).toBeNull();
  });
});
