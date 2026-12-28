import { describe, it, expect } from "vitest";
import {
  type Layer,
  applyPatch,
  layersOf,
  restoreSources,
  shortenSources,
  templateCreateSchema,
  templatePatchSchema,
  withDefaultsKept,
} from "./authoring";
import { placeholdersOf } from "./schema";

const title: Layer = {
  type: "Textbox",
  text: "Hi",
  left: 10,
  top: 10,
  bnzName: "title",
  bnzPlaceholder: { kind: "text" },
};
const parse = (objects: unknown[]) => templatePatchSchema.safeParse({ objects });

describe("layer validation", () => {
  it("accepts Fabric type spellings and keeps unknown properties", () => {
    const r = parse([{ type: "i-text", text: "x", shadow: { blur: 3 } }, { type: "rect" }]);
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.objects?.[0].shadow).toEqual({ blur: 3 });
  });

  it("rejects what would fail or misbehave at render time", () => {
    expect(parse([{ type: "Blob" }]).success).toBe(false);
    expect(parse([{ type: "Image", src: "file:///etc/passwd" }]).success).toBe(false);
    expect(parse([{ type: "Rect", bnzPlaceholder: { kind: "image" } }]).success).toBe(false);
    expect(parse([{ ...title, type: "Rect" }]).success).toBe(false);
    expect(parse([title, title]).success).toBe(false);
  });

  it("requires name and size when creating", () => {
    expect(templateCreateSchema.safeParse({ name: "x", width: 10 }).success).toBe(false);
    expect(templateCreateSchema.safeParse({ name: "x", width: 10, height: 10 }).success).toBe(true);
  });
});

describe("applyPatch", () => {
  it("builds a document with top-left origin and derived placeholders", () => {
    const doc = applyPatch(null, { width: 100, height: 50, objects: [title] });
    expect(layersOf(doc)[0]).toMatchObject({ originX: "left", originY: "top" });
    expect(placeholdersOf(doc).map((p) => p.key)).toEqual(["title"]);
  });

  it("changes only the given fields and drops placeholders of removed layers", () => {
    const base = applyPatch(null, { width: 100, height: 50, objects: [title] });
    const wider = applyPatch(base, { width: 200 });
    expect(wider.canvas).toMatchObject({ width: 200, height: 50 });
    expect(layersOf(wider)).toHaveLength(1);
    expect(base.canvas.width).toBe(100);
    expect(placeholdersOf(applyPatch(base, { objects: [] }))).toEqual([]);
  });

  it("requires a size without a base document", () => {
    expect(() => applyPatch(null, { objects: [] })).toThrow("width and height");
  });
});

describe("previews and image references", () => {
  it("keeps defaults in the copy only", () => {
    const doc = applyPatch(null, { width: 100, height: 50, objects: [title] });
    expect(layersOf(withDefaultsKept(doc))[0].bnzKeepDefault).toBe(true);
    expect(layersOf(doc)[0].bnzKeepDefault).toBeUndefined();
  });

  it("round-trips large embedded images and rejects unknown references", () => {
    const original = [{ type: "Image", src: "data:image/png;base64," + "A".repeat(5000) }];
    const short = shortenSources(original);
    expect(String(short[0].src).length).toBeLessThan(50);
    expect(restoreSources(short, original)).toEqual(original);
    expect(() => restoreSources(short, [])).toThrow("Unknown image reference");
  });
});
