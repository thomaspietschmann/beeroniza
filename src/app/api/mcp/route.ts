import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { apiKeyUnauthorized, json } from "@/lib/api-helpers";
import { authenticateApiKey } from "@/lib/apikey";
import { createMcpServer } from "@/server/mcp";

// MCP endpoint (Streamable HTTP), authenticated with an API key. Stateless: each
// request gets its own server, so any replica can answer any request.
export async function POST(req: Request): Promise<Response> {
  const identity = await authenticateApiKey(req.headers.get("authorization"));
  if (!identity) return apiKeyUnauthorized();

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await createMcpServer(identity).connect(transport);
  return transport.handleRequest(req);
}

// No server-initiated streams and no sessions to end.
function methodNotAllowed() {
  const res = json({ error: "Method not allowed" }, 405);
  res.headers.set("allow", "POST");
  return res;
}
export const GET = methodNotAllowed;
export const DELETE = methodNotAllowed;
