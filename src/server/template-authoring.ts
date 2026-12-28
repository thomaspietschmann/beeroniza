import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { env } from "@/lib/env";
import { BUNDLED_FONTS } from "@/lib/fonts/bundled";
import { checkRateLimit } from "@/lib/ratelimit";
import { lockBlockingWrite } from "@/lib/template-lock-server";
import {
  modificationsSchema,
  outputFormatSchema,
  placeholdersOf,
  templateDocSchema,
  type TemplateDoc,
} from "@/lib/template/schema";
import {
  applyPatch,
  layersOf,
  templateCreateSchema,
  templatePatchSchema,
  withDefaultsKept,
} from "@/lib/template/authoring";
import { RenderQueueFullError } from "@/server/render";
import { docFontFamilies, renderDoc } from "@/server/render-doc";

// Template authoring shared by the REST API (/api/v1) and the MCP server.
// Failures are thrown as AuthoringError and translated by the caller.

export class AuthoringError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 422 | 429,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "AuthoringError";
  }
}

export const previewSchema = templatePatchSchema.extend({
  // Start from a saved template; the other fields override it without saving.
  template_id: z.string().min(1).optional(),
  modifications: modificationsSchema,
  format: outputFormatSchema,
  // The preview is scaled down to this width, never up.
  max_width: z.number().int().min(16).max(8000).default(1000),
});

export const updateSchema = templatePatchSchema.extend({
  // When set, the update fails with 409 if the template changed since.
  expected_updated_at: z.string().datetime().optional(),
});

export async function listFonts(userId: string) {
  const own = await prisma.font.findMany({
    where: { userId, fileId: { not: null } },
    distinct: ["family"],
    orderBy: { family: "asc" },
    select: { family: true },
  });
  const bundled = BUNDLED_FONTS.map((f) => ({ family: f.family, category: f.category as string }));
  const known = new Set(bundled.map((f) => f.family));
  return [
    ...bundled,
    ...own.filter((f) => !known.has(f.family)).map((f) => ({ family: f.family, category: "custom" })),
  ];
}

// An unknown family silently falls back to a system font, so say so.
async function fontWarnings(doc: TemplateDoc, userId: string): Promise<string[]> {
  const used = docFontFamilies(doc);
  if (used.length === 0) return [];
  const known = new Set((await listFonts(userId)).map((f) => f.family));
  return used
    .filter((f) => !known.has(f))
    .map((f) => `Font "${f}" is not available and will be replaced by a fallback font`);
}

async function loadTemplate(id: string) {
  const template = await prisma.template.findUnique({ where: { id } });
  if (!template) throw new AuthoringError(404, "Template not found");
  const parsed = templateDocSchema.safeParse(template.data);
  if (!parsed.success) throw new AuthoringError(422, "The stored template is invalid");
  return { template, doc: parsed.data };
}

function serialize(
  t: {
    id: string;
    name: string;
    platform: string | null;
    formatLabel: string | null;
    updatedAt: Date;
  },
  doc: TemplateDoc,
) {
  return {
    id: t.id,
    name: t.name,
    platform: t.platform,
    format_label: t.formatLabel,
    width: doc.canvas.width,
    height: doc.canvas.height,
    background_color: doc.canvas.backgroundColor ?? null,
    placeholders: placeholdersOf(doc),
    objects: layersOf(doc),
    updated_at: t.updatedAt.toISOString(),
    editor_url: `${env.appUrl}/editor/${t.id}`,
  };
}

export async function getTemplate(id: string) {
  const { template, doc } = await loadTemplate(id);
  return serialize(template, doc);
}

export async function createTemplate(userId: string, input: z.infer<typeof templateCreateSchema>) {
  const doc = applyPatch(null, input);
  const template = await prisma.template.create({
    data: {
      userId,
      name: input.name,
      platform: input.platform || null,
      formatLabel: input.format_label || null,
      width: doc.canvas.width,
      height: doc.canvas.height,
      data: doc as unknown as Prisma.InputJsonValue,
    },
  });
  return { template: serialize(template, doc), warnings: await fontWarnings(doc, userId) };
}

export async function updateTemplate(
  userId: string,
  id: string,
  input: z.infer<typeof updateSchema>,
) {
  const { template, doc: current } = await loadTemplate(id);

  const lock = await lockBlockingWrite(id, userId);
  if (lock) {
    throw new AuthoringError(
      409,
      `Template is being edited by ${lock.lockedByName ?? "another user"}`,
    );
  }

  const doc = applyPatch(current, input);
  // Always conditional: the new document is derived from the one read above, so
  // writing over a newer version would silently drop someone's changes.
  const expected = input.expected_updated_at
    ? new Date(input.expected_updated_at)
    : template.updatedAt;
  const { count } = await prisma.template.updateMany({
    where: { id, AND: [{ updatedAt: expected }, { updatedAt: template.updatedAt }] },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.platform !== undefined ? { platform: input.platform || null } : {}),
      ...(input.format_label !== undefined ? { formatLabel: input.format_label || null } : {}),
      width: doc.canvas.width,
      height: doc.canvas.height,
      data: doc as unknown as Prisma.InputJsonValue,
    },
  });
  if (count === 0) {
    throw new AuthoringError(409, "Template was changed in the meantime. Fetch it again and retry");
  }
  const saved = await loadTemplate(id);
  return {
    template: serialize(saved.template, saved.doc),
    warnings: await fontWarnings(saved.doc, userId),
  };
}

export async function previewTemplate(userId: string, input: z.infer<typeof previewSchema>) {
  const limit = await checkRateLimit(`preview:${userId}`, { limit: 60, windowMs: 60_000 });
  if (!limit.allowed) throw new AuthoringError(429, "Too many previews. Try again in a minute");

  const base = input.template_id ? (await loadTemplate(input.template_id)).doc : null;
  const doc = applyPatch(base, input);

  const names = new Set(placeholdersOf(doc).map((p) => p.key));
  const warnings = input.modifications
    .filter((m) => !names.has(m.name))
    .map((m) => `No placeholder named "${m.name}"`);
  warnings.push(...(await fontWarnings(doc, userId)));

  try {
    const { buffer, missingImages } = await renderDoc({
      doc: withDefaultsKept(doc),
      modifications: input.modifications,
      userId,
      format: input.format,
      multiplier: Math.min(1, input.max_width / doc.canvas.width),
    });
    warnings.push(...missingImages.map((u) => `Image could not be loaded: ${u.slice(0, 200)}`));
    const mimeType = input.format === "jpg" ? "image/jpeg" : `image/${input.format}`;
    return { buffer, mimeType, warnings };
  } catch (err) {
    if (err instanceof RenderQueueFullError) {
      throw new AuthoringError(429, "The renderer is busy. Try again shortly");
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error("[preview] render failed:", message);
    // Errors raised inside the page stem from the submitted layers. Pass on the
    // first line so an agent can fix them, minus URLs (loopback, data:).
    if (message.startsWith("page.evaluate:")) {
      const reason = message.split("\n")[0].slice("page.evaluate:".length);
      throw new AuthoringError(
        422,
        `Rendering failed: ${reason.replace(/(https?|data):\S+/g, "<url>").trim().slice(0, 300)}`,
      );
    }
    throw err;
  }
}
