"use client";

import { useState } from "react";

export function StaffAvatar({ name, url, large = false }: { name: string; url?: string; large?: boolean }) {
  const [failedUrl, setFailedUrl] = useState<string>();
  const initials = name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
  return (
    <span aria-hidden className={`flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-primary/10 font-semibold text-primary ${large ? "h-14 w-14 text-lg" : "h-9 w-9 text-xs"}`}>
      {url && url !== failedUrl ? (
        // eslint-disable-next-line @next/next/no-img-element -- short-lived signed staff photo
        <img src={url} alt="" className="h-full w-full object-cover" onError={() => setFailedUrl(url)} />
      ) : initials}
    </span>
  );
}
