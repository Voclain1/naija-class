import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setTokenProvider } from "../api/client";
import { shareGuardianReceipt } from "./guardian-receipt";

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

it("opens a server PDF with guardian authorization and deletes the private copy", async () => {
  const uri = "file:///private-cache/schoolkit-receipt-test-file.pdf";
  download.mockResolvedValue({ status: 200, headers: { "Content-Type": "application/pdf" }, uri });
  await shareGuardianReceipt("student", "payment");
  expect(download).toHaveBeenCalledWith(expect.stringMatching(/\/portal\/students\/student\/payments\/payment\/receipt.pdf$/), uri,
    { headers: { Authorization: "Bearer fictional-guardian" } });
  expect(share).toHaveBeenCalledWith(uri, expect.objectContaining({ mimeType: "application/pdf" }));
  expect(remove).toHaveBeenCalledWith(uri, { idempotent: true });
});

it.each([404, 409, 401])("does not share an unavailable receipt (%i)", async (status) => {
  download.mockResolvedValue({ status, headers: { "Content-Type": "application/json" } });
  await expect(shareGuardianReceipt("student", "payment")).rejects.toThrow();
  expect(share).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledOnce();
});
