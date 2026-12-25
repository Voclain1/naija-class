import { describe, expect, it, vi } from "vitest";

import {
  africaTalkingReportTokenMatches,
  parseAfricaTalkingDeliveryReport,
} from "./africastalking-reports.js";
import { AfricaTalkingService } from "./africastalking.service.js";

function makeService(values: Record<string, string | undefined>): AfricaTalkingService {
  return new AfricaTalkingService({ get: (key: string) => values[key] } as never);
}

const enabled = {
  AFRICASTALKING_SMS_ENABLED: "on",
  AFRICASTALKING_USERNAME: "schoolkit",
  AFRICASTALKING_API_KEY: "fixture-key",
};

describe("AfricaTalkingService", () => {
  it("is off by default and never calls the provider", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    try {
      const svc = makeService({ AFRICASTALKING_API_KEY: "fixture-key" });
      expect(svc.isConfigured).toBe(false);
      await expect(svc.sendSmsWithOutcome("2348012345678", "hello")).resolves.toEqual({
        status: "REJECTED",
        reason: "SMS_NOT_CONFIGURED",
      });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("treats the .env.example placeholder key as unconfigured", () => {
    expect(makeService({ ...enabled, AFRICASTALKING_API_KEY: "replace-me" }).isConfigured).toBe(false);
  });

  it("sends one transactional SMS with the SchoolKit sender ID by default", async () => {
    const fetchMock = vi.fn(async (_url: string, _options: RequestInit) =>
      new Response(
        JSON.stringify({
          SMSMessageData: {
            Recipients: [{ statusCode: 101, status: "Sent", messageId: "at-fixture-1" }],
          },
        }),
        { status: 200 },
      ));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const svc = makeService(enabled);
      await expect(svc.sendSmsWithOutcome("2348012345678", "hello")).resolves.toEqual({
        status: "ACCEPTED",
        providerRef: "at-fixture-1",
      });
      const [url, options] = fetchMock.mock.calls[0]!;
      expect(url).toBe("https://api.africastalking.com/version1/messaging");
      expect((options.headers as Record<string, string>).apiKey).toBe("fixture-key");
      const body = new URLSearchParams(options.body as string);
      expect(body.get("username")).toBe("schoolkit");
      expect(body.get("to")).toBe("+2348012345678");
      expect(body.get("from")).toBe("SchoolKit");
      expect(body.get("bulkSMSMode")).toBe("1");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects malformed recipients and sender IDs locally", async () => {
    const svc = makeService(enabled);
    await expect(svc.sendSmsWithOutcome("08012345678", "hello")).resolves.toMatchObject({
      status: "REJECTED",
      reason: "INVALID_RECIPIENT",
    });
    await expect(
      svc.sendSmsWithOutcome("+2348012345678", "hello", "TooLongSenderId"),
    ).resolves.toMatchObject({ status: "REJECTED", reason: "INVALID_SENDER_ID" });
  });

  it("classifies provider refusal, HTTP failure and silence without retrying", async () => {
    const svc = makeService(enabled);
    const responses = [
      new Response(
        JSON.stringify({
          SMSMessageData: { Recipients: [{ statusCode: 406, status: "UserInBlacklist" }] },
        }),
        { status: 200 },
      ),
      new Response("no", { status: 401 }),
      new Response("no", { status: 503 }),
    ];
    const fetchMock = vi.fn(async () => responses.shift()!);
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(svc.sendSmsWithOutcome("2348012345678", "hello")).resolves.toEqual({
        status: "REJECTED",
        reason: "PROVIDER_STATUS_406",
      });
      await expect(svc.sendSmsWithOutcome("2348012345678", "hello")).resolves.toEqual({
        status: "REJECTED",
        reason: "PROVIDER_HTTP_401",
      });
      await expect(svc.sendSmsWithOutcome("2348012345678", "hello")).resolves.toEqual({
        status: "UNKNOWN",
        reason: "PROVIDER_HTTP_503",
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
    }

    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network"); }));
    try {
      await expect(svc.sendSmsWithOutcome("2348012345678", "hello")).resolves.toEqual({
        status: "UNKNOWN",
        reason: "PROVIDER_NO_ANSWER",
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Africa's Talking delivery reports", () => {
  it("parses a delivered report and drops the phone number", () => {
    expect(
      parseAfricaTalkingDeliveryReport({
        id: "at-fixture-1",
        status: "Success",
        phoneNumber: "+2348012345678",
        networkCode: "62130",
        failureReason: "",
        retryCount: "0",
      }),
    ).toEqual({
      providerRef: "at-fixture-1",
      state: "DELIVERED",
      failureReason: null,
      retryCount: 0,
    });
  });

  it("maps failure states and rejects unknown or malformed reports", () => {
    expect(
      parseAfricaTalkingDeliveryReport({ id: "at-2", status: "Failed", failureReason: "AbsentSubscriber" }),
    ).toMatchObject({ state: "FAILED", failureReason: "AbsentSubscriber" });
    expect(parseAfricaTalkingDeliveryReport({ id: "at-3", status: "Mystery" })).toBeNull();
    expect(parseAfricaTalkingDeliveryReport({ status: "Success" })).toBeNull();
    expect(parseAfricaTalkingDeliveryReport("nope")).toBeNull();
  });

  it("requires a long configured callback token and compares it safely", () => {
    const token = "fixture-token-that-is-long-enough-123456";
    expect(africaTalkingReportTokenMatches(token, token)).toBe(true);
    expect(africaTalkingReportTokenMatches(token, "wrong")).toBe(false);
    expect(africaTalkingReportTokenMatches("short", "short")).toBe(false);
    expect(africaTalkingReportTokenMatches(undefined, token)).toBe(false);
  });
});
