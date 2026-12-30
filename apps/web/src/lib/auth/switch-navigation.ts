import { withBasePath } from "@/lib/base-path";

// Where to land after switching schools. On a school's own address
// (<code>.schoolkit.ng) the other branch lives at ITS address, so cross
// hosts; anywhere else (app.schoolkit.ng, local dev) stay on this host.
// The session cookie is on the shared domain, so it travels either way.
export function switchLandingUrl(schoolCode: string, currentHref: string): string {
  const dashboard = withBasePath("/dashboard");
  try {
    const url = new URL(currentHref);
    const labels = url.hostname.split(".");
    const isSchoolHost =
      labels.length === 3 &&
      labels[1] === "schoolkit" &&
      labels[2] === "ng" &&
      labels[0] !== "app" &&
      labels[0] !== "www";
    if (isSchoolHost && labels[0] !== schoolCode) {
      return `${url.protocol}//${schoolCode}.schoolkit.ng${dashboard}`;
    }
  } catch {
    // Unparseable href: fall through to the same-host dashboard.
  }
  return dashboard;
}
