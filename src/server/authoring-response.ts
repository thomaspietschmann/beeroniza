import { badRequest, json } from "@/lib/api-helpers";
import { TemplateInputError } from "@/lib/template/authoring";
import { AuthoringError } from "@/server/template-authoring";

// Translates authoring failures into HTTP responses.
export async function withAuthoringErrors(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof TemplateInputError) return badRequest(err.message, err.details);
    if (err instanceof AuthoringError) {
      return json({ error: err.message, details: err.details }, err.status);
    }
    throw err;
  }
}
