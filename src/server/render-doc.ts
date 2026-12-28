import { getFile, readFileBytes } from "@/lib/storage";
import { env } from "@/lib/env";
import { safeFetchImage } from "@/lib/http-guard";
import { userFontFaceCssData } from "@/lib/fonts/server";
import { renderImage } from "@/server/render";
import type { Modification, OutputFormat, TemplateDoc } from "@/lib/template/schema";

// Everything between "a template document" and "image bytes": inlines images and
// fonts, then renders. Shared by the queue worker and the preview API so that a
// preview always shows exactly what a generation would produce.

// Extract the file id when a URL points at this instance's own /api/files/:id
// endpoint (relative, APP_URL-absolute, or loopback). Such files are read
// directly from storage with an ownership check — never via a loopback HTTP
// request that would bypass the public proxy's auth.
function localFileId(rawUrl: string): string | null {
  const rel = rawUrl.match(/^\/api\/files\/([^/?#]+)/);
  if (rel) return rel[1];
  try {
    const u = new URL(rawUrl);
    const appHost = new URL(env.appUrl).host;
    const isLocal =
      u.host === appHost || u.hostname === "127.0.0.1" || u.hostname === "localhost";
    if (!isLocal) return null;
    const m = u.pathname.match(/^\/api\/files\/([^/?#]+)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

// Inline a stored file the requesting user owns, straight from storage. Returns
// null (image dropped) when the file is missing or owned by someone else.
async function inlineLocalFile(id: string, ownerUserId: string): Promise<string | null> {
  const file = await getFile(id);
  if (!file || file.userId !== ownerUserId) return null;
  const bytes = await readFileBytes(file);
  return `data:${file.mimeType};base64,${bytes.toString("base64")}`;
}

// Fetch a remote image server-side (SSRF-guarded) and inline it as a data URL so
// the canvas stays CORS-clean (a tainted canvas cannot be exported).
async function inlineRemoteImage(url: string): Promise<string | null> {
  const img = await safeFetchImage(url);
  if (!img) return null;
  return `data:${img.contentType};base64,${img.bytes.toString("base64")}`;
}

async function preprocessModifications(
  mods: Modification[],
  ownerUserId: string,
  missing: string[],
): Promise<Modification[]> {
  return Promise.all(
    mods.map(async (m) => {
      if (!m.image_url) return m;
      const isHttp = /^https?:\/\//i.test(m.image_url);
      const isLocalRel = m.image_url.startsWith("/api/files/");
      if (!isHttp && !isLocalRel) return m; // data: URLs etc. pass through

      const fileId = localFileId(m.image_url);
      const inlined = fileId
        ? await inlineLocalFile(fileId, ownerUserId)
        : await inlineRemoteImage(m.image_url);
      if (!inlined) missing.push(m.image_url);
      // Drop the image when it can't be safely read/fetched, so the render
      // doesn't hang on an unreachable URL (the placeholder is removed).
      return { ...m, image_url: inlined ?? undefined };
    }),
  );
}

// Walk a fabric object tree and inline every image src that would otherwise be
// fetched by Chromium (SSRF via template body). Mirrors preprocessModifications.
async function inlineObjectSrc(
  obj: Record<string, unknown>,
  ownerUserId: string,
  missing: string[],
): Promise<void> {
  const src = typeof obj.src === "string" ? obj.src : null;
  if (src) {
    const fileId = localFileId(src);
    if (fileId || /^https?:\/\//i.test(src)) {
      const inlined = fileId
        ? await inlineLocalFile(fileId, ownerUserId)
        : await inlineRemoteImage(src);
      if (!inlined) missing.push(src);
      obj.src = inlined ?? ""; // empty string → Fabric skips the image load
    } else if (!/^data:/i.test(src)) {
      // Reject file:, blob:, or any other scheme.
      missing.push(src);
      obj.src = "";
    }
  }
  // Recurse into nested backgroundImage / clipPath objects.
  for (const key of ["backgroundImage", "clipPath"]) {
    const child = obj[key];
    if (child && typeof child === "object" && !Array.isArray(child)) {
      await inlineObjectSrc(child as Record<string, unknown>, ownerUserId, missing);
    }
  }
  // Walk nested objects arrays (groups, etc.).
  if (Array.isArray(obj.objects)) {
    for (const child of obj.objects) {
      if (child && typeof child === "object" && !Array.isArray(child)) {
        await inlineObjectSrc(child as Record<string, unknown>, ownerUserId, missing);
      }
    }
  }
}

// Replace every remote image src in the template's Fabric JSON with a server-
// side-fetched data: URL (SSRF-guarded). Must run before renderImage so the
// headless browser never makes outbound requests for template images.
async function inlineDocImages(
  doc: { fabric: Record<string, unknown> },
  ownerUserId: string,
  missing: string[],
): Promise<void> {
  const objects = doc.fabric?.objects;
  if (Array.isArray(objects)) {
    await Promise.all(
      objects.map((o) => {
        if (o && typeof o === "object" && !Array.isArray(o)) {
          return inlineObjectSrc(o as Record<string, unknown>, ownerUserId, missing);
        }
      }),
    );
  }
  const bg = doc.fabric?.backgroundImage;
  if (bg && typeof bg === "object" && !Array.isArray(bg)) {
    await inlineObjectSrc(bg as Record<string, unknown>, ownerUserId, missing);
  }
}

// Distinct fontFamily values referenced by a template's layers, used to narrow
// which of the owner's fonts get inlined into the render.
export function docFontFamilies(doc: { fabric: Record<string, unknown> }): string[] {
  const objects = doc.fabric?.objects;
  if (!Array.isArray(objects)) return [];
  const families = new Set<string>();
  for (const o of objects) {
    const fam = (o as { fontFamily?: unknown })?.fontFamily;
    if (typeof fam === "string" && fam) families.add(fam);
  }
  return [...families];
}

export interface RenderDocResult {
  buffer: Buffer;
  // Image URLs that could not be loaded and are therefore absent from the output.
  missingImages: string[];
}

export async function renderDoc(input: {
  doc: TemplateDoc;
  modifications: Modification[];
  // Whose uploads and custom fonts may be used.
  userId: string;
  format: OutputFormat;
  multiplier?: number;
}): Promise<RenderDocResult> {
  const missingImages: string[] = [];
  // Inlining rewrites image sources in place; keep the caller's document intact.
  const doc = structuredClone(input.doc);
  await inlineDocImages(doc, input.userId, missingImages);
  const modifications = await preprocessModifications(
    input.modifications,
    input.userId,
    missingImages,
  );
  // Only the families this template actually uses are inlined.
  const fontFaceCss = await userFontFaceCssData(input.userId, docFontFamilies(doc));

  const buffer = await renderImage({
    doc,
    modifications,
    format: input.format,
    multiplier: input.multiplier ?? 1,
    fontFaceCss,
  });
  return { buffer, missingImages };
}
