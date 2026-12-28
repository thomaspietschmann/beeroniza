import { withApiKey, badRequest } from "@/lib/api-helpers";
import { previewSchema, previewTemplate } from "@/server/template-authoring";
import { withAuthoringErrors } from "@/server/authoring-response";

// Header values must be ASCII; JSON escapes keep the text lossless.
function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

// POST /api/v1/previews — render a saved template or an unsaved draft and return
// the image itself. Nothing is stored.
export const POST = withApiKey((req, user) =>
  withAuthoringErrors(async () => {
    const parsed = previewSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return badRequest("Invalid preview request", parsed.error.issues);
    const { buffer, mimeType, warnings } = await previewTemplate(user.id, parsed.data);
    return new Response(new Uint8Array(buffer), {
      headers: {
        "content-type": mimeType,
        "cache-control": "no-store",
        "x-beeroniza-warnings": asciiJson(warnings.slice(0, 20)),
      },
    });
  }),
);
