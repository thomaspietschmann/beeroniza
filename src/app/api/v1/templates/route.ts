import { prisma } from "@/lib/db";
import { placeholdersOf } from "@/lib/template/schema";
import { templateDocSchema } from "@/lib/template/schema";
import { templateCreateSchema } from "@/lib/template/authoring";
import { createTemplate } from "@/server/template-authoring";
import { withAuthoringErrors } from "@/server/authoring-response";
import { withApiKey, withWriteApiKey, badRequest, json } from "@/lib/api-helpers";

// GET /api/v1/templates — list templates available to this API key, including
// their placeholders so callers know what they can fill in.
export const GET = withApiKey(async (_req, user) => {
  const templates = await prisma.template.findMany({
    where: {},
    orderBy: { updatedAt: "desc" },
  });

  const result = templates.map((t) => {
    const parsed = templateDocSchema.safeParse(t.data);
    return {
      id: t.id,
      name: t.name,
      width: t.width,
      height: t.height,
      placeholders: parsed.success ? placeholdersOf(parsed.data) : [],
    };
  });

  return json({ templates: result });
});

// POST /api/v1/templates — create a template from a list of layers.
export const POST = withWriteApiKey((req, user) =>
  withAuthoringErrors(async () => {
    const parsed = templateCreateSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return badRequest("Invalid template", parsed.error.issues);
    return json(await createTemplate(user.id, parsed.data), 201);
  }),
);
