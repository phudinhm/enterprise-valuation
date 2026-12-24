// Company logos, fetched here so a reader's browser never calls a third party.
// A miss is a plain 404 and the header keeps the company's initials.

import { fail } from "@/lib/api";

export const runtime = "nodejs";

const DOMAIN = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

// Raster types only: an SVG served from this origin could carry script.
const RASTER = /^image\/(png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon)/;

const SOURCES = [
  (domain: string) => `https://icons.duckduckgo.com/ip3/${domain}.ico`,
  (domain: string) => `https://www.google.com/s2/favicons?domain=${domain}&sz=128`,
];

export async function GET(request: Request) {
  const domain = (new URL(request.url).searchParams.get("domain") ?? "").toLowerCase();
  if (!DOMAIN.test(domain)) return fail("A company domain is required.");

  for (const source of SOURCES) {
    try {
      const response = await fetch(source(domain), { signal: AbortSignal.timeout(4000) });
      const type = response.headers.get("content-type") ?? "";
      if (!response.ok || !RASTER.test(type)) continue;
      return new Response(await response.arrayBuffer(), {
        headers: {
          "Content-Type": type,
          "Cache-Control": "public, max-age=86400, s-maxage=604800",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch {
      // Try the next source.
    }
  }
  return new Response(null, { status: 404, headers: { "Cache-Control": "public, max-age=3600" } });
}
