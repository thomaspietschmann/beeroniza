import { test, expect, type APIRequestContext } from "@playwright/test";

// Agents design templates through the public API and the MCP server: preview a
// draft, save it, change it. Keys without write access must not get that far.

const draft = {
  width: 1200,
  height: 630,
  background_color: "#0e2a33",
  objects: [
    {
      type: "Circle",
      left: 80,
      top: 80,
      radius: 60,
      fill: "#d9d9df",
      bnzName: "avatar",
      bnzPlaceholder: { kind: "image", label: "Avatar" },
    },
    {
      type: "Textbox",
      left: 80,
      top: 240,
      width: 1040,
      text: "Your quote",
      fontFamily: "Inter",
      fontSize: 72,
      fontWeight: "700",
      fill: "#ffffff",
      bnzName: "quote",
      bnzMaxHeight: 300,
      bnzPlaceholder: { kind: "text", label: "Quote" },
    },
  ],
};

async function createKey(request: APIRequestContext, canWrite: boolean) {
  const res = await request.post("/api/api-keys", { data: { name: "e2e agent", canWrite } });
  expect(res.status()).toBe(201);
  return { Authorization: `Bearer ${(await res.json()).plaintext}` };
}

function pngSize(body: Buffer) {
  expect(body.subarray(1, 4).toString()).toBe("PNG");
  return { width: body.readUInt32BE(16), height: body.readUInt32BE(20) };
}

test.describe("template authoring for agents", () => {
  test("preview a draft, create, read, update and detect conflicts", async ({ page }) => {
    const headers = await createKey(page.request, true);

    const preview = await page.request.post("/api/v1/previews", {
      headers,
      data: { ...draft, max_width: 600 },
    });
    expect(preview.status()).toBe(200);
    expect(pngSize(await preview.body())).toEqual({ width: 600, height: 315 });
    expect(JSON.parse(preview.headers()["x-beeroniza-warnings"])).toEqual([]);

    const created = await page.request.post("/api/v1/templates", {
      headers,
      data: { name: "E2E agent card", ...draft },
    });
    expect(created.status()).toBe(201);
    const { template } = await created.json();
    expect(template.placeholders.map((p: { key: string }) => p.key).sort()).toEqual([
      "avatar",
      "quote",
    ]);

    try {
      const url = `/api/v1/templates/${template.id}`;
      const renamed = await page.request.patch(url, {
        headers,
        data: { name: "E2E renamed", expected_updated_at: template.updated_at },
      });
      expect(renamed.status()).toBe(200);
      expect((await renamed.json()).template.objects).toHaveLength(2);

      const stale = await page.request.patch(url, {
        headers,
        data: { name: "stale", expected_updated_at: template.updated_at },
      });
      expect(stale.status()).toBe(409);

      const read = await page.request.get(url, { headers });
      expect((await read.json()).template.name).toBe("E2E renamed");

      // What the API created must open in the editor.
      await page.goto(new URL(template.editor_url).pathname);
      await expect(page.locator("canvas").first()).toBeVisible();
    } finally {
      await page.request.delete(`/api/templates/${template.id}`);
    }
  });

  test("reports bad input and missing resources", async ({ page }) => {
    const headers = await createKey(page.request, false);
    const post = (data: object) => page.request.post("/api/v1/previews", { headers, data });

    expect((await post({ ...draft, objects: [{ type: "Blob" }] })).status()).toBe(400);
    expect((await post({ objects: [] })).status()).toBe(400);
    expect((await post({ template_id: "nope" })).status()).toBe(404);

    const warned = await post({
      ...draft,
      objects: [
        { type: "Textbox", text: "Hi", fontFamily: "No Such Font" },
        { type: "Image", src: "http://127.0.0.1/secret.png" },
      ],
    });
    expect(warned.status()).toBe(200);
    const warnings = JSON.parse(warned.headers()["x-beeroniza-warnings"]).join("\n");
    expect(warnings).toContain("No Such Font");
    expect(warnings).toContain("127.0.0.1");
  });

  test("read-only keys and anonymous callers cannot write", async ({ page, playwright, baseURL }) => {
    const headers = await createKey(page.request, false);
    const data = { name: "x", ...draft };
    expect((await page.request.post("/api/v1/templates", { headers, data })).status()).toBe(403);

    const anonymous = await playwright.request.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
    expect((await anonymous.post("/api/v1/previews", { data: draft })).status()).toBe(401);
    expect((await anonymous.post("/api/mcp", { data: {} })).status()).toBe(401);
    await anonymous.dispose();
  });

  test("MCP lists tools by permission and returns previews as images", async ({ page }) => {
    const rpc = async (headers: Record<string, string>, method: string, params: object) => {
      const res = await page.request.post("/api/mcp", {
        headers: { ...headers, accept: "application/json, text/event-stream" },
        data: { jsonrpc: "2.0", id: 1, method, params },
      });
      expect(res.status()).toBe(200);
      return (await res.json()).result;
    };
    const names = (r: { tools: { name: string }[] }) => r.tools.map((t) => t.name);

    const reader = await createKey(page.request, false);
    expect(names(await rpc(reader, "tools/list", {}))).not.toContain("create_template");
    const writer = await createKey(page.request, true);
    expect(names(await rpc(writer, "tools/list", {}))).toContain("create_template");

    const preview = await rpc(reader, "tools/call", { name: "preview_template", arguments: draft });
    expect(preview.isError).toBeFalsy();
    expect(preview.content[0]).toMatchObject({ type: "image", mimeType: "image/webp" });

    const bad = await rpc(reader, "tools/call", {
      name: "preview_template",
      arguments: { ...draft, objects: [{ type: "Blob" }] },
    });
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toContain("Unknown layer type");
  });
});
