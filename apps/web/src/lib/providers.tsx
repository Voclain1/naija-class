"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeProvider } from "next-themes";
import { Suspense, useState } from "react";
import type { ReactNode } from "react";

import { NavigationProgress } from "@/components/navigation-progress";
import { Toaster } from "@/components/ui/sonner";

import { AssistantProvider } from "@/components/assistant/assistant-provider";
import { InstallAppProvider } from "@/components/pwa/install-app";

import { AuthProvider } from "./auth/auth-provider";
import { PostHogProvider } from "./observability/posthog-provider";

export function Providers({ children }: { children: ReactNode }) {
  // useState ensures the QueryClient is stable across re-renders without
  // becoming a module-level singleton that would leak across users in
  // server-rendered or hot-reloaded scenarios.
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            // Slice 5 is read-light — keep retries off so failed /auth/me
            // calls surface immediately rather than waiting for backoff.
            retry: false,
            refetchOnWindowFocus: false,
          },
        },
      }),
  );

  return (
    <ThemeProvider attribute="class" defaultTheme="light" enableSystem>
      <QueryClientProvider client={queryClient}>
        <PostHogProvider>
          {/* AuthProvider sits INSIDE PostHogProvider so its identify/reset
              calls can rely on the SDK being mounted. PostHogProvider
              renders children unwrapped when the key is blank, so the
              no-key dev path costs zero. */}
          <AuthProvider>
            {/* The assistant's in-memory conversation lives above the staff
                shells so it survives navigation between them. */}
            <AssistantProvider>
              {/* Inside AuthProvider: the install banner waits for sign-in. */}
              <InstallAppProvider>{children}</InstallAppProvider>
            </AssistantProvider>
          </AuthProvider>
        </PostHogProvider>
        {/* useSearchParams() requires a Suspense boundary or Next fails the
            build ("should be wrapped in a suspense boundary") — null fallback
            is fine, NavigationProgress renders nothing until a click pends. */}
        <Suspense fallback={null}>
          <NavigationProgress />
        </Suspense>
        <Toaster />
      </QueryClientProvider>
    </ThemeProvider>
  );
}
