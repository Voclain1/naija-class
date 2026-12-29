import type { Metadata } from "next";
import type { ReactNode } from "react";

// Student pages inherit the portal root metadata, which says "Parent
// Portal" — wrong name on the tab/history for a child signing in
// (#665 audit, 2026-12-29). Override here so /student and
// /student/login identify as the student portal.
export const metadata: Metadata = {
  title: "SchoolKit — Student Portal",
  description: "Sign in to see your profile and attendance.",
};

export default function StudentLayout({ children }: { children: ReactNode }) {
  return children;
}
