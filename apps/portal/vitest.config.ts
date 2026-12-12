import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

// apps/portal — Vitest config, added 2026-10-05 with the portal's first pure
// module that needed a spec (src/lib/client-ip-signature.ts). Same shape and
// limits as apps/web's: node environment, *.spec.ts only, pure logic. Rendered
// behaviour is covered by Playwright.
export default defineConfig({
  // The "@/" alias apps/portal uses everywhere. Vitest does not read tsconfig
  // paths, so a spec importing a route handler that imports "@/lib/..." fails
  // to resolve here even though tsc and Next both accept it. Added 2026-11-28
  // (SEO Sprint 1 corrections), when src/app/robots.txt/route.spec.ts became
  // the first spec to import through the alias — same fix apps/web made on
  // 2026-09-09.
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.spec.ts"],
    exclude: ["node_modules/**", ".next/**"],
  },
});
