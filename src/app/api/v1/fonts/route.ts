import { withApiKey, json } from "@/lib/api-helpers";
import { listFonts } from "@/server/template-authoring";

// GET /api/v1/fonts — font families usable as `fontFamily` in a layer.
export const GET = withApiKey(async (_req, user) => json({ fonts: await listFonts(user.id) }));
