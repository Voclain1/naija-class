import { describe, expect, it } from "vitest";

import {
  buildCandidates,
  isSyncableEmail,
  isTestSchool,
  syncCandidates,
  ResendApiError,
  withRateLimitRetry,
  type ResendClient,
} from "./resend-sync.service";

describe("resend sync candidates", () => {
  it("dedupes owner + setup-call booker by normalised email and merges sources", () => {
    const { candidates } = buildCandidates([
      { email: "Owner@School.ng ", firstName: "Ada", lastName: "O", schoolName: "Ada School", source: "registered_school" },
      { email: "owner@school.ng", firstName: "Ada", lastName: "O", schoolName: "Ada School", source: "setup_call" },
      { email: "booker@school.ng", firstName: "Bola", lastName: "B", schoolName: "Bola School", source: "setup_call" },
    ]);
    expect(candidates).toHaveLength(2);
    expect([...candidates[0]!.sources].sort()).toEqual(["registered_school", "setup_call"]);
  });

  it("excludes example, test and internal addresses", () => {
    expect(isSyncableEmail("a@example.com")).toBe(false);
    expect(isSyncableEmail("probe-1@example.test")).toBe(false);
    expect(isSyncableEmail("exists@schoolkit.ng")).toBe(false);
    expect(isSyncableEmail("test.owner@school.ng")).toBe(false);
    expect(isSyncableEmail("not-an-email")).toBe(false);
    expect(isSyncableEmail("owner@realschool.ng")).toBe(true);
  });

  it("flags test/demo schools by slug or name, not real schools", () => {
    expect(isTestSchool("demo-test", "Demo test")).toBe(true);
    expect(isTestSchool("test-school-nigeria", "Test School Nigeria")).toBe(true);
    expect(isTestSchool("virgo-fidelis-school", "Virgo Fidelis Montessori School")).toBe(false);
    expect(isTestSchool("testimonial-academy", "Testimonial Academy")).toBe(false);
  });
});

describe("syncCandidates", () => {
  it("creates new, updates existing without touching unsubscribed, adds segments", async () => {
    const calls: { kind: string; payload: unknown }[] = [];
    const client: ResendClient = {
      listContactProperties: async () => [{ id: "p1", key: "source" }],
      createContactProperty: async (key) => { calls.push({ kind: "property", payload: key }); },
      listSegments: async () => [{ id: "seg-reg", name: "Registered schools" }],
      createSegment: async (name) => ({ id: "seg-call", name }),
      listContacts: async () => [
        { id: "c1", email: "old@school.ng", unsubscribed: true },
      ],
      createContact: async (input) => { calls.push({ kind: "create", payload: input }); },
      updateContact: async (id, input) => { calls.push({ kind: "update", payload: { id, ...input } }); },
      addToSegment: async (contactId, segmentId) => { calls.push({ kind: "segment", payload: { contactId, segmentId } }); },
    };
    const { candidates } = buildCandidates([
      { email: "old@school.ng", firstName: "Old", lastName: "O", schoolName: "Old School", source: "registered_school" },
      { email: "old@school.ng", firstName: "Old", lastName: "O", schoolName: "Old School", source: "setup_call" },
      { email: "new@school.ng", firstName: "New", lastName: "N", schoolName: "New School", source: "registered_school" },
    ]);
    const outcome = await syncCandidates(candidates, client);
    expect(outcome).toEqual({ created: 1, updated: 1, segmentAdds: 3, failed: 0 });
    // missing school_name property is created before contacts sync
    expect(calls.filter((c) => c.kind === "property").map((c) => c.payload)).toEqual(["school_name"]);
    const update = calls.find((c) => c.kind === "update")!.payload as Record<string, unknown>;
    expect(update).not.toHaveProperty("unsubscribed");
    expect(update.properties).toEqual({
      source: "registered_school+setup_call",
      school_name: "Old School",
    });
    const create = calls.find((c) => c.kind === "create")!.payload as Record<string, unknown>;
    expect(create.unsubscribed).toBe(false);
    expect(create.segments).toEqual([{ id: "seg-reg" }]);
  });
});

describe("sync setup failure + rate limit", () => {
  it("segment setup failure propagates as ResendApiError (not silent)", async () => {
    const client = {
      listContactProperties: async () => [{ id: "p1", key: "source" }, { id: "p2", key: "school_name" }],
      createContactProperty: async () => {},
      listSegments: async () => { throw new ResendApiError("RESEND_HTTP_422", 422); },
      createSegment: async (name: string) => ({ id: "x", name }),
      listContacts: async () => [],
      createContact: async () => {},
      updateContact: async () => {},
      addToSegment: async () => {},
    } satisfies ResendClient;
    const { candidates } = buildCandidates([
      { email: "a@school.ng", firstName: "A", lastName: "A", schoolName: "A School", source: "registered_school" },
    ]);
    await expect(syncCandidates(candidates, client)).rejects.toMatchObject({ code: "RESEND_HTTP_422" });
  });

  it("retries 429 honouring retry-after then succeeds", async () => {
    let calls = 0;
    const result = await withRateLimitRetry(async () => {
      calls += 1;
      if (calls < 3) throw new ResendApiError("RESEND_RATE_LIMITED", 429, 1);
      return "ok";
    });
    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });
});
