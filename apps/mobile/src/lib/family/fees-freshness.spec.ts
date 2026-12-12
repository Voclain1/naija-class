import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { QueryClient, QueryObserver, focusManager, onlineManager } from "@tanstack/react-query";
import type { PortalInvoiceDto } from "@school-kit/types";
import { describe, expect, it } from "vitest";

import { FAMILY_FEES_STALE_TIME_MS, totalOwed } from "./fees";

// PR #605 / D-E05 — the family-fees freshness bound.
//
// A cancelled or paid invoice must stop being shown as owed within five
// minutes on EVERY screen observing the fees query. Phase 8 proved the
// student-home owed line broke this: it observed ["me","fees"] with a
// 30-minute staleTime while My fees used five minutes, so a 6-minute-old
// cache still showed a cancelled ₦150,000 as outstanding on home.
// These tests pin the shared bound, the screens' use of it, and the
// actual TanStack Query cache behaviour at the corrected value.
// Fictional invoice only; money paths remain server-gated regardless.

const HERE = dirname(fileURLToPath(import.meta.url));
const MOBILE_ROOT = join(HERE, "..", "..", "..");

function screenSource(relative: string): string {
  return readFileSync(join(MOBILE_ROOT, relative), "utf8");
}

const ISSUED = {
  id: "inv-fictional-1",
  status: "ISSUED",
  totalDue: 150_000_00,
  totalPaid: 0,
} as unknown as PortalInvoiceDto;

describe("family fees freshness bound (D-E05)", () => {
  it("is five minutes", () => {
    expect(FAMILY_FEES_STALE_TIME_MS).toBe(5 * 60_000);
  });

  it("is the staleTime every family fee/invoice observer uses", () => {
    // Student home owed line + My fees: same ["me","fees"] query.
    for (const screen of ["app/me/index.tsx", "app/me/fees.tsx"]) {
      const source = screenSource(screen);
      expect(source, screen).toContain("queryKey: queryKeys.myFees");
      expect(source, screen).toContain("staleTime: FAMILY_FEES_STALE_TIME_MS");
    }
    // Guardian home per-child invoices.
    const guardianHome = screenSource("app/students/index.tsx");
    expect(guardianHome).toContain("queryKey: queryKeys.invoices(student.id)");
    expect(guardianHome).toContain("staleTime: FAMILY_FEES_STALE_TIME_MS");
    // Guardian child page is stronger than the bound: always refetch.
    const guardianChild = screenSource("app/students/[id]/index.tsx");
    expect(guardianChild).toContain('refetchOnMount: "always"');
  });

  it("drops a cancelled invoice from the owed total once the bound expires", async () => {
    // Server state: INV issued, then cancelled server-side, which removes
    // it from the family list entirely (portal-invoices.service filter).
    let serverInvoices: PortalInvoiceDto[] = [ISSUED];
    let fetches = 0;
    const queryFn = async () => {
      fetches += 1;
      return { data: serverInvoices };
    };
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const queryKey = ["me", "fees"] as const;

    const first = await client.fetchQuery({
      queryKey,
      queryFn,
      staleTime: FAMILY_FEES_STALE_TIME_MS,
    });
    expect(totalOwed(first.data)).toBe(150_000_00);
    expect(fetches).toBe(1);

    // Cancel server-side. Reopen inside the bound: cached display is the
    // accepted residual, no refetch yet.
    serverInvoices = [];
    const query = client.getQueryCache().find({ queryKey });
    expect(query).toBeDefined();
    query?.setState({ dataUpdatedAt: Date.now() - 4 * 60_000 });
    const withinBound = new QueryObserver(client, {
      queryKey,
      queryFn,
      staleTime: FAMILY_FEES_STALE_TIME_MS,
    });
    const unsubWithin = withinBound.subscribe(() => {});
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(fetches).toBe(1);
    expect(totalOwed(withinBound.getCurrentResult().data?.data ?? [])).toBe(150_000_00);
    unsubWithin();

    // Reopen after the bound (the Phase 8 failure case was 6 minutes):
    // mount refetch fires, cancelled invoice is gone, owed drops to zero.
    query?.setState({ dataUpdatedAt: Date.now() - 6 * 60_000 });
    const afterBound = new QueryObserver(client, {
      queryKey,
      queryFn,
      staleTime: FAMILY_FEES_STALE_TIME_MS,
    });
    const unsubAfter = afterBound.subscribe(() => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetches).toBe(2);
    expect(afterBound.getCurrentResult().data?.data).toEqual([]);
    expect(totalOwed(afterBound.getCurrentResult().data?.data ?? [])).toBe(0);
    unsubAfter();
    client.clear();
  });

  it("refetches on reconnect, not on focus, and never on a timer while mounted", async () => {
    // Mirrors src/lib/query/client.ts defaults: refetchOnWindowFocus false
    // (and no AppState->focusManager wiring in the app), refetchOnReconnect
    // true (onlineManager is NetInfo-driven, src/lib/query/online-manager.ts),
    // no refetchInterval anywhere. So the bound is: remount or reconnect
    // after expiry refetches; foregrounding alone does not; a screen left
    // continuously mounted does NOT periodically refresh, and offline the
    // persisted copy stands (labelled by FreshnessLabel). staleTime alone
    // guarantees none of those last two — stated here so nobody claims it.
    let serverInvoices: PortalInvoiceDto[] = [ISSUED];
    let fetches = 0;
    const queryFn = async () => {
      fetches += 1;
      return { data: serverInvoices };
    };
    const client = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          refetchOnWindowFocus: false,
          refetchOnReconnect: true,
          refetchInterval: false,
        },
      },
    });
    const queryKey = ["me", "fees"] as const;
    // QueryClientProvider mounts the client in the app; without mount()
    // the focus/online listeners are never attached.
    client.mount();
    await client.fetchQuery({ queryKey, queryFn, staleTime: FAMILY_FEES_STALE_TIME_MS });
    expect(fetches).toBe(1);

    serverInvoices = [];
    client.getQueryCache().find({ queryKey })?.setState({
      dataUpdatedAt: Date.now() - 6 * 60_000,
    });
    // Mount WITHOUT triggering the mount refetch path under test here:
    // subscribe after marking stale would refetch on mount, so instead
    // mount first on fresh data in a second client is overkill — observe
    // the already-mounted screen by subscribing with refetchOnMount off
    // for this observer only, isolating focus/reconnect/timer behaviour.
    const mounted = new QueryObserver(client, {
      queryKey,
      queryFn,
      staleTime: FAMILY_FEES_STALE_TIME_MS,
      refetchOnMount: false,
    });
    const unsub = mounted.subscribe(() => {});
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(fetches).toBe(1);
    expect(totalOwed(mounted.getCurrentResult().data?.data ?? [])).toBe(150_000_00);

    // Foreground/focus: no refetch (policy), stale display stands.
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(fetches).toBe(1);

    // Continuously mounted: no timer fires a refresh.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(fetches).toBe(1);

    // Reconnect: stale query refetches, cancelled invoice drops out.
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetches).toBe(2);
    expect(totalOwed(mounted.getCurrentResult().data?.data ?? [])).toBe(0);

    unsub();
    client.unmount();
    client.clear();
    focusManager.setFocused(undefined);
    onlineManager.setOnline(true);
  });
});
