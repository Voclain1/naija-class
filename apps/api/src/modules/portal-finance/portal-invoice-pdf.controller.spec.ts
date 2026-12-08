import { beforeEach, describe, expect, it, vi } from "vitest";

import { NotFoundError } from "@school-kit/types";

const link = vi.hoisted(() => ({ found: true, where: undefined as unknown }));
vi.mock("@school-kit/db", () => ({
  withTenant: async (_schoolId: string, fn: (db: unknown) => Promise<unknown>) =>
    fn({ studentGuardian: { findFirst: async (args: unknown) => { link.where = args; return link.found ? { guardianId: "g1" } : null; } } }),
}));

import { PortalInvoicePdfController } from "./portal-invoice-pdf.controller";

const ctx = { schoolId: "s1", guardianId: "g1" } as never;
const res = () => {
  const r = { status: vi.fn(), set: vi.fn(), end: vi.fn() };
  r.status.mockReturnValue(r);
  r.set.mockReturnValue(r);
  return r;
};

describe("PortalInvoicePdfController", () => {
  const pdfs = { render: vi.fn(), renderZipForStudent: vi.fn() };
  const controller = new PortalInvoicePdfController(pdfs as never);
  beforeEach(() => {
    link.found = true;
    pdfs.render.mockReset().mockResolvedValue({ filename: "invoice-1.pdf", pdf: Buffer.from("%PDF") });
    pdfs.renderZipForStudent.mockReset().mockResolvedValue({ filename: "invoices.zip", zip: Buffer.from("PK"), count: 1 });
  });

  it("serves a linked guardian's invoice, scoped to that child and to issued invoices only", async () => {
    const r = res();
    await controller.downloadOne(ctx, "stu1", "inv1", r as never);
    expect(link.where).toMatchObject({ where: { guardianId: "g1", studentId: "stu1" } });
    expect(pdfs.render).toHaveBeenCalledWith("s1", "inv1", { studentId: "stu1", issuedOnly: true });
    expect(r.set.mock.calls[0]![0]).toMatchObject({ "Content-Type": "application/pdf", "Cache-Control": "no-store" });
  });

  it("serves the all-invoices zip with the zip content type", async () => {
    const r = res();
    await controller.downloadAll(ctx, "stu1", r as never);
    expect(pdfs.renderZipForStudent).toHaveBeenCalledWith("s1", "stu1");
    expect(r.set.mock.calls[0]![0]).toMatchObject({ "Content-Type": "application/zip" });
  });

  it("a guardian not linked to the student gets a 404 and nothing is rendered", async () => {
    link.found = false;
    await expect(controller.downloadOne(ctx, "stu1", "inv1", res() as never)).rejects.toBeInstanceOf(NotFoundError);
    await expect(controller.downloadAll(ctx, "stu1", res() as never)).rejects.toBeInstanceOf(NotFoundError);
    expect(pdfs.render).not.toHaveBeenCalled();
    expect(pdfs.renderZipForStudent).not.toHaveBeenCalled();
  });
});
