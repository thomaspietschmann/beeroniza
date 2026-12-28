import { prisma } from "@/lib/db";
import { saveFile } from "@/lib/storage";
import { env } from "@/lib/env";
import { safePostWebhook } from "@/lib/http-guard";
import { renderDoc } from "@/server/render-doc";
import {
  templateDocSchema,
  modificationsSchema,
} from "@/lib/template/schema";

async function notifyWebhook(url: string, generationId: string, status: string) {
  try {
    await safePostWebhook(url, {
      id: generationId,
      status,
      url: `${env.appUrl}/api/v1/images/${generationId}`,
    });
  } catch (err) {
    console.error("[worker] webhook delivery failed", err);
  }
}

export interface ProcessOptions {
  // True when pg-boss has exhausted its retries for this job. The generation is
  // only marked FAILED (and the failed webhook fired) on the final attempt, so a
  // transient failure that later succeeds doesn't produce contradictory status
  // flips or two webhooks for one generation.
  isFinalAttempt: boolean;
}

export async function processRenderJob(
  generationId: string,
  opts: ProcessOptions = { isFinalAttempt: true },
): Promise<void> {
  const gen = await prisma.imageGeneration.findUnique({
    where: { id: generationId },
    include: { template: true },
  });
  if (!gen) return;

  await prisma.imageGeneration.update({
    where: { id: gen.id },
    data: { status: "PROCESSING", startedAt: new Date() },
  });

  try {
    let rawDoc: unknown = gen.template.data;
    if (gen.templateVersion != null) {
      const version = await prisma.templateVersion.findUnique({
        where: {
          templateId_version: {
            templateId: gen.templateId,
            version: gen.templateVersion,
          },
        },
      });
      if (version) rawDoc = version.data;
    }

    const doc = templateDocSchema.parse(rawDoc);
    const { buffer } = await renderDoc({
      doc,
      modifications: modificationsSchema.parse(gen.modifications),
      userId: gen.userId,
      format: gen.format === "jpg" ? "jpg" : gen.format === "webp" ? "webp" : "png",
    });

    // Record the dimensions actually rendered (the doc's canvas size), which is
    // the source of truth the renderer uses — the template's width/height
    // columns can drift from data.canvas.* across independent updates.
    const width = doc.canvas?.width ?? gen.width;
    const height = doc.canvas?.height ?? gen.height;

    const mimeType =
      gen.format === "jpg"
        ? "image/jpeg"
        : gen.format === "webp"
          ? "image/webp"
          : "image/png";
    const file = await saveFile({
      userId: gen.userId,
      kind: "GENERATED",
      mimeType,
      bytes: buffer,
      width,
      height,
    });

    await prisma.imageGeneration.update({
      where: { id: gen.id },
      data: {
        status: "COMPLETED",
        fileId: file.id,
        width,
        height,
        completedAt: new Date(),
        error: null,
      },
    });

    if (gen.webhookUrl) await notifyWebhook(gen.webhookUrl, gen.id, "completed");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[worker] render failed for ${gen.id}:`, message);
    // On a non-final attempt, leave the row PROCESSING and rethrow so pg-boss
    // retries; only commit FAILED + fire the failed webhook once retries run out.
    if (opts.isFinalAttempt) {
      // Store a generic message — the full error (with internal hostnames /
      // paths) is already logged above and must not leak to API callers.
      const publicError = "Rendering failed. Please check your inputs and try again.";
      await prisma.imageGeneration.update({
        where: { id: gen.id },
        data: { status: "FAILED", error: publicError, completedAt: new Date() },
      });
      if (gen.webhookUrl) await notifyWebhook(gen.webhookUrl, gen.id, "failed");
    }
    throw err;
  }
}
