import type { ComponentProps } from "react";

import { PageHeader } from "@/components/layout/page-primitives";

export function CoreWorkspaceHeading(props: ComponentProps<typeof PageHeader>) {
  return (
    <div className="min-w-0 rounded-2xl border border-border/70 bg-card p-4 shadow-sm sm:p-6 print:border-0 print:bg-transparent print:p-0 print:shadow-none">
      <PageHeader {...props} />
    </div>
  );
}
