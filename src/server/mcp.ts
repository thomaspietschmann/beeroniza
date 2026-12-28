import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ApiKeyIdentity } from "@/lib/apikey";
import { prisma } from "@/lib/db";
import { modificationsSchema } from "@/lib/template/schema";
import {
  AUTHORING_GUIDE,
  TemplateInputError,
  restoreSources,
  shortenSources,
  templateCreateSchema,
} from "@/lib/template/authoring";
import {
  AuthoringError,
  createTemplate,
  getTemplate,
  listFonts,
  previewSchema,
  previewTemplate,
  updateSchema,
  updateTemplate,
} from "@/server/template-authoring";

// MCP tools for designing templates. A thin layer over the same functions the
// REST API uses; bulk image generation stays with the REST API.

const layersInput = z
  .array(z.record(z.string(), z.unknown()))
  .describe("Fabric.js layers, bottom to top. See the server instructions for the format.");

const canvasInput = {
  width: z.number().int().optional().describe("Canvas width in px (max 8000)"),
  height: z.number().int().optional().describe("Canvas height in px (max 8000)"),
  background_color: z.string().optional().describe("CSS color"),
  objects: layersInput.optional(),
};

const metaInput = {
  platform: z.string().optional().describe("Group in the template list, e.g. Instagram"),
  format_label: z.string().optional().describe("e.g. Square 1080×1080"),
};

const text = (value: unknown) => ({
  type: "text" as const,
  text: typeof value === "string" ? value : JSON.stringify(value),
});

// Turn expected failures into tool errors the agent can read and act on.
async function guarded<T>(run: () => Promise<T>) {
  try {
    return await run();
  } catch (err) {
    if (err instanceof z.ZodError) {
      return { isError: true, content: [text({ error: "Invalid input", details: err.issues })] };
    }
    if (err instanceof TemplateInputError || err instanceof AuthoringError) {
      return { isError: true, content: [text({ error: err.message, details: err.details })] };
    }
    console.error("[mcp] tool failed", err);
    return { isError: true, content: [text({ error: "Internal error" })] };
  }
}

async function resolveLayers(objects: Record<string, unknown>[] | undefined, templateId?: string) {
  if (!objects) return undefined;
  const original = templateId ? (await getTemplate(templateId)).objects : [];
  return restoreSources(objects, original);
}

function shorten<T extends { objects: Record<string, unknown>[] }>(template: T): T {
  return { ...template, objects: shortenSources(template.objects) };
}

export function createMcpServer({ user, canWrite }: ApiKeyIdentity): McpServer {
  const server = new McpServer(
    { name: "beeroniza", version: "1.0.0" },
    {
      instructions:
        AUTHORING_GUIDE +
        "\n\nLarge embedded images appear as src \"bnz-ref:…\"; send that value back unchanged to keep the image." +
        (canWrite ? "" : "\n\nThis API key is read-only: templates can be previewed but not saved."),
    },
  );

  server.registerTool(
    "list_templates",
    {
      description: "List all templates with id, name and size.",
      inputSchema: { search: z.string().optional().describe("Filter by name") },
      annotations: { readOnlyHint: true },
    },
    ({ search }) =>
      guarded(async () => ({
        content: [
          text(
            await prisma.template.findMany({
              where: search ? { name: { contains: search, mode: "insensitive" } } : {},
              orderBy: { updatedAt: "desc" },
              select: {
                id: true,
                name: true,
                platform: true,
                formatLabel: true,
                width: true,
                height: true,
              },
            }),
          ),
        ],
      })),
  );

  server.registerTool(
    "get_template",
    {
      description: "Get one template with its layers and placeholders. A good starting point for a variation.",
      inputSchema: { template_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    ({ template_id }) =>
      guarded(async () => ({ content: [text(shorten(await getTemplate(template_id)))] })),
  );

  server.registerTool(
    "list_fonts",
    {
      description: "List the font families that can be used as fontFamily.",
      annotations: { readOnlyHint: true },
    },
    () => guarded(async () => ({ content: [text(await listFonts(user.id))] })),
  );

  server.registerTool(
    "preview_template",
    {
      description:
        "Render a preview and return it as an image. Pass template_id for a saved template, " +
        "width/height/objects for an unsaved draft, or both to try changes on a saved template. " +
        "Saves nothing. Unfilled placeholders show their defaults.",
      inputSchema: {
        template_id: z.string().optional(),
        ...canvasInput,
        modifications: modificationsSchema
          .optional()
          .describe("Fill placeholders with sample values, e.g. to test long text"),
        max_width: z.number().int().optional().describe("Default 1000"),
      },
      annotations: { readOnlyHint: true },
    },
    (input) =>
      guarded(async () => {
        const objects = await resolveLayers(input.objects, input.template_id);
        const parsed = previewSchema.parse({ ...input, objects, format: "webp" });
        const { buffer, mimeType, warnings } = await previewTemplate(user.id, parsed);
        return {
          content: [
            { type: "image" as const, data: buffer.toString("base64"), mimeType },
            ...(warnings.length > 0 ? [text({ warnings })] : []),
          ],
        };
      }),
  );

  if (!canWrite) return server;

  server.registerTool(
    "create_template",
    {
      description: "Save a new template. Preview it first.",
      inputSchema: {
        name: z.string(),
        ...metaInput,
        ...canvasInput,
        width: z.number().int(),
        height: z.number().int(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    (input) =>
      guarded(async () => {
        const objects = await resolveLayers(input.objects);
        const result = await createTemplate(
          user.id,
          templateCreateSchema.parse({ ...input, objects }),
        );
        return { content: [text({ ...result, template: shorten(result.template) })] };
      }),
  );

  server.registerTool(
    "update_template",
    {
      description:
        "Change a saved template. Only the given fields change, but objects replaces ALL layers. " +
        "Templates are shared by everyone on this instance: create a new one for a variation.",
      inputSchema: {
        template_id: z.string(),
        name: z.string().optional(),
        ...metaInput,
        ...canvasInput,
        expected_updated_at: z
          .string()
          .optional()
          .describe("updated_at from get_template; fails if someone changed it since"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    ({ template_id, ...input }) =>
      guarded(async () => {
        const objects = await resolveLayers(input.objects, template_id);
        const result = await updateTemplate(
          user.id,
          template_id,
          updateSchema.parse({ ...input, objects }),
        );
        return { content: [text({ ...result, template: shorten(result.template) })] };
      }),
  );

  return server;
}
