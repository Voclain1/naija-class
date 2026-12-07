import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setTokenProvider } from "../api/client";
import { shareGuardianInvoice, shareGuardianInvoicesZip } from "./guardian-invoice";

const { download, remove, share } = vi.hoisted(() => ({ download: vi.fn(), remove: vi.fn(), share: vi.fn() }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "test-file" }));
vi.mock("expo-file-system/legacy", () => ({
  cacheDirectory: "file:///private-cache/",
  downloadAsync: download,
  deleteAsync: remove,
}));
vi.mock("expo-sharing", () => ({ isAvailableAsync: async () => true, shareAsync: share }));

beforeEach(() => {
  vi.clearAllMocks();
  setTokenProvider(() => "fictional-guardian");
  remove.mockResolvedValue(undefined);
});
afterEach(() => setTokenProvider(() => null));

it("shares an invoice PDF fetched with guardian authorization, then deletes the private copy", async () => {
  const uri = "file:///private-cache/schoolkit-invoice-test-file.pdf";
  download.mockResolvedValue({ status: 200, headers: { "content-type": "application/pdf" }, uri });
  await shareGuardianInvoice("student", "invoice");
  expect(download).toHaveBeenCalledWith(expect.stringMatching(/\/portal\/students\/student\/invoices\/invoice\/invoice.pdf$/), uri,
    { headers: { Authorization: "Bearer fictional-guardian" } });
  expect(share).toHaveBeenCalledWith(uri, expect.objectContaining({ mimeType: "application/pdf", UTI: "com.adobe.pdf" }));
  expect(remove).toHaveBeenCalledWith(uri, { idempotent: true });
});

it("shares the all-invoices zip with the zip type", async () => {
  const uri = "file:///private-cache/schoolkit-invoices-test-file.zip";
  download.mockResolvedValue({ status: 200, headers: { "Content-Type": "application/zip" }, uri });
  await shareGuardianInvoicesZip("student");
  expect(download).toHaveBeenCalledWith(expect.stringMatching(/\/portal\/students\/student\/invoices\.zip$/), uri, expect.anything());
  expect(share).toHaveBeenCalledWith(uri, expect.objectContaining({ mimeType: "application/zip", UTI: "public.zip-archive" }));
});

it("encodes ids so a crafted id cannot change the path", async () => {
  download.mockResolvedValue({ status: 404, headers: { "Content-Type": "application/json" } });
  await expect(shareGuardianInvoice("a/b", "../c")).rejects.toThrow();
  expect(download.mock.calls[0]![0]).toMatch(/students\/a%2Fb\/invoices\/\.\.%2Fc\/invoice\.pdf$/);
});

it.each([404, 401, 413])("does not share an unavailable invoice (%i)", async (status) => {
  download.mockResolvedValue({ status, headers: { "Content-Type": "application/json" } });
  await expect(shareGuardianInvoice("student", "invoice")).rejects.toThrow("unavailable");
  expect(share).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledOnce();
});

it("does not share a 200 that is not the promised file type", async () => {
  download.mockResolvedValue({ status: 200, headers: { "Content-Type": "text/html" }, uri: "x" });
  await expect(shareGuardianInvoicesZip("student")).rejects.toThrow("unavailable");
  expect(share).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledOnce();
});
