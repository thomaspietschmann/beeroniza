import { withApiKeyParams, withWriteApiKeyParams, badRequest, json } from "@/lib/api-helpers";
import { getTemplate, updateSchema, updateTemplate } from "@/server/template-authoring";
import { withAuthoringErrors } from "@/server/authoring-response";

type Params = { id: string };

// GET /api/v1/templates/:id — a template including its layers.
export const GET = withApiKeyParams<Params>((_req, _user, { id }) =>
  withAuthoringErrors(async () => json({ template: await getTemplate(id) })),
);

// PATCH /api/v1/templates/:id — change the given fields. `objects` replaces all
// layers.
export const PATCH = withWriteApiKeyParams<Params>((req, user, { id }) =>
  withAuthoringErrors(async () => {
    const parsed = updateSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return badRequest("Invalid template", parsed.error.issues);
    return json(await updateTemplate(user.id, id, parsed.data));
  }),
);
