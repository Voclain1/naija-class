import type { MetadataRoute } from "next";

// The staff app (app.schoolkit.ng, and /staff on each school's own address)
// is a signed-in product: nothing on it is for search engines. This file is
// served at /staff/robots.txt (the app's basePath); the host's /robots.txt
// redirects here under the next.config.mjs catch-all, so after 2026-11-28
// (SEO Sprint 1) the app host finally answers robots.txt with a real file
// instead of a 404. The layout metadata says the same thing per page
// (robots: noindex, nofollow). Public marketing lives on schoolkit.ng and
// schools' public pages on their own addresses — neither is this app, and
// neither is affected by this disallow.
export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: "*",
      disallow: "/",
    },
  };
}
