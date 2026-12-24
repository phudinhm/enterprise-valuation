"use client";

import { useState } from "react";
import { monogram } from "@/lib/format";

function domainOf(website: unknown): string | null {
  if (typeof website !== "string" || !website.trim()) return null;
  try {
    const url = new URL(website.includes("://") ? website : `https://${website}`);
    return url.hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

/** The company's logo, over its initials. The initials stay when there is no
 *  website, no logo, or only one too small to draw sharply. */
export default function CompanyLogo({ name, website }: { name: string; website: unknown }) {
  const domain = domainOf(website);
  const [loaded, setLoaded] = useState<string | null>(null);
  const shown = domain !== null && loaded === domain;

  return (
    <div className={shown ? "monogram has-logo" : "monogram"}>
      {shown ? null : monogram(name)}
      {domain ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={domain}
          src={`/api/logo?domain=${encodeURIComponent(domain)}`}
          alt=""
          onLoad={(event) => {
            if (event.currentTarget.naturalWidth >= 32) setLoaded(domain);
          }}
        />
      ) : null}
    </div>
  );
}
