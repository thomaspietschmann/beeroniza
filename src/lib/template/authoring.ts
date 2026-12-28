import { createHash } from "node:crypto";
import { z } from "zod";
import { emptyTemplateDoc } from "@/lib/templates";
import {
  clipShapeSchema,
  placeholderTypeSchema,
  placeholdersOf,
  templateDocSchema,
  type TemplateDoc,
} from "./schema";

// The write side of the public API: turns the compact description an agent sends
// (size, background, list of layers) into a full template document.

export class TemplateInputError extends Error {
  constructor(
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "TemplateInputError";
  }
}

const LAYER_TYPES = [
  "Rect",
  "Circle",
  "Ellipse",
  "Triangle",
  "Polygon",
  "Polyline",
  "Line",
  "Path",
  "Textbox",
  "IText",
  "Text",
  "Image",
] as const;

// Fabric accepts "Rect", "rect" and "i-text" style names alike.
const normalizeType = (type: string) => type.toLowerCase().replace(/-/g, "");
const KNOWN_TYPES = new Set(LAYER_TYPES.map(normalizeType));

const num = z.number().nullish();

// Only what the renderer depends on is validated; all other Fabric properties
// (shadow, gradients, strokes, …) pass through untouched.
export const layerSchema = z
  .looseObject({
    type: z
      .string()
      .refine((t) => KNOWN_TYPES.has(normalizeType(t)), {
        message: `Unknown layer type. Use one of: ${LAYER_TYPES.join(", ")}`,
      }),
    left: num,
    top: num,
    width: num,
    height: num,
    radius: num,
    fontSize: num,
    text: z.string().max(10_000).nullish(),
    fontFamily: z.string().max(200).nullish(),
    src: z
      .string()
      .refine((v) => v === "" || /^(https?:\/\/|data:image\/|\/api\/files\/)/i.test(v), {
        message: "src must be an http(s) URL, a data:image/... URL or an uploaded file URL",
      })
      .nullish(),
    bnzName: z.string().max(120).nullish(),
    bnzPlaceholder: z
      .looseObject({ kind: placeholderTypeSchema, label: z.string().max(200).nullish() })
      .nullish(),
    bnzKeepDefault: z.boolean().nullish(),
    bnzClip: clipShapeSchema.nullish(),
    bnzFit: z.enum(["shrink", "truncate", "wrap"]).nullish(),
    bnzMaxHeight: num,
    bnzImageFit: z.enum(["cover", "contain"]).nullish(),
    bnzImageAlign: z.enum(["left", "center", "right"]).nullish(),
  })
  .superRefine((layer, ctx) => {
    const type = normalizeType(layer.type);
    const need = (ok: unknown, path: string, message: string) => {
      if (!ok) ctx.addIssue({ code: "custom", path: [path], message });
    };
    if (layer.bnzPlaceholder) {
      need(layer.bnzName, "bnzName", "A placeholder layer needs a bnzName (its API key)");
    }
    if (type === "image") need(typeof layer.src === "string", "src", "An Image layer needs a src");
    if (type === "circle") need(layer.radius, "radius", "A Circle layer needs a radius");
    if (["textbox", "itext", "text"].includes(type)) {
      need(typeof layer.text === "string", "text", "A text layer needs text");
    }
    const kind = layer.bnzPlaceholder?.kind;
    const isText = ["textbox", "itext", "text"].includes(type);
    if (kind === "text") need(isText, "bnzPlaceholder", "kind \"text\" needs a text layer");
    if (kind === "image") {
      need(
        ["image", "rect", "circle", "ellipse", "triangle", "polygon"].includes(type),
        "bnzPlaceholder",
        "kind \"image\" needs an Image, Rect, Circle, Ellipse, Triangle or Polygon layer",
      );
    }
  });
export type Layer = z.infer<typeof layerSchema>;

const layersSchema = z.array(layerSchema).superRefine((layers, ctx) => {
  const seen = new Set<string>();
  layers.forEach((l, i) => {
    if (!l.bnzPlaceholder || !l.bnzName) return;
    if (seen.has(l.bnzName)) {
      ctx.addIssue({
        code: "custom",
        path: [i, "bnzName"],
        message: `Duplicate placeholder name "${l.bnzName}"`,
      });
    }
    seen.add(l.bnzName);
  });
});

const dimension = z.number().int().positive().max(8000);

export const templatePatchSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  platform: z.string().max(100).nullish(),
  format_label: z.string().max(100).nullish(),
  width: dimension.optional(),
  height: dimension.optional(),
  background_color: z.string().max(100).optional(),
  // Bottom to top. Replaces all existing layers.
  objects: layersSchema.optional(),
});
export type TemplatePatch = z.infer<typeof templatePatchSchema>;

export const templateCreateSchema = templatePatchSchema.required({
  name: true,
  width: true,
  height: true,
});

/** Apply a patch to a document (or to a blank one) and validate the result. */
export function applyPatch(base: TemplateDoc | null, patch: TemplatePatch): TemplateDoc {
  const width = patch.width ?? base?.canvas.width;
  const height = patch.height ?? base?.canvas.height;
  if (!width || !height) throw new TemplateInputError("width and height are required");

  const doc = structuredClone(base ?? emptyTemplateDoc(width, height));
  doc.canvas.width = width;
  doc.canvas.height = height;
  if (patch.background_color !== undefined) {
    doc.canvas.backgroundColor = patch.background_color;
    doc.fabric.background = patch.background_color;
  }
  if (patch.objects) {
    // Fabric positions objects by their centre unless told otherwise, whereas
    // people and agents think in top-left coordinates.
    doc.fabric.objects = patch.objects.map((o) => ({ originX: "left", originY: "top", ...o }));
    // Rebuild the index, or placeholders of removed layers would linger in it.
    doc.placeholders = [];
    doc.placeholders = placeholdersOf(doc);
  }

  const parsed = templateDocSchema.safeParse(doc);
  if (!parsed.success) throw new TemplateInputError("Invalid template", parsed.error.issues);
  return parsed.data;
}

export function layersOf(doc: TemplateDoc): Record<string, unknown>[] {
  const objects = doc.fabric.objects;
  return Array.isArray(objects) ? (objects as Record<string, unknown>[]) : [];
}

/**
 * A copy in which every placeholder keeps its default. Generations drop unfilled
 * placeholders; a preview has to show the whole layout instead.
 */
export function withDefaultsKept(doc: TemplateDoc): TemplateDoc {
  const objects = layersOf(doc).map((o) => ({ ...o, bnzKeepDefault: true }));
  return { ...doc, fabric: { ...doc.fabric, objects } };
}

// Embedded images can be megabytes of base64, which would flood an agent's
// context. MCP replaces them with a short content hash and resolves it again when
// the agent sends the layer back.
const REF_PREFIX = "bnz-ref:";
const REF_MIN_LENGTH = 1000;
const refFor = (src: string) =>
  REF_PREFIX + createHash("sha256").update(src).digest("hex").slice(0, 24);

export function shortenSources(objects: Record<string, unknown>[]): Record<string, unknown>[] {
  return objects.map((o) =>
    typeof o.src === "string" && o.src.startsWith("data:") && o.src.length > REF_MIN_LENGTH
      ? { ...o, src: refFor(o.src) }
      : o,
  );
}

export function restoreSources(
  objects: Record<string, unknown>[],
  original: Record<string, unknown>[],
): Record<string, unknown>[] {
  const byRef = new Map<string, string>();
  for (const o of original) if (typeof o.src === "string") byRef.set(refFor(o.src), o.src);
  return objects.map((o) => {
    if (typeof o.src !== "string" || !o.src.startsWith(REF_PREFIX)) return o;
    const src = byRef.get(o.src);
    if (!src) throw new TemplateInputError(`Unknown image reference ${o.src}`);
    return { ...o, src };
  });
}

// Shown to agents via the OpenAPI description and the MCP server instructions.
export const AUTHORING_GUIDE = `
A template is a canvas (width, height, background_color) plus \`objects\`: a list of
Fabric.js layers ordered bottom to top. Coordinates are pixels; left/top is the
layer's top-left corner unless originX/originY say otherwise.

Layer types: ${LAYER_TYPES.join(", ")}. Common properties: left, top, width, height,
fill (CSS color or Fabric gradient), stroke, strokeWidth, opacity, angle, shadow.
Rect: rx/ry for rounded corners. Circle: radius. Polygon: points. Line: x1,y1,x2,y2.
Textbox (preferred for text, wraps at width): text, fontFamily, fontSize, fontWeight,
fill, textAlign, lineHeight. Use only font families the instance knows.
Image: src (http(s), data:image/... or an uploaded file URL). width/height are SOURCE
pixels and crop; omit them and resize with scaleX/scaleY.

Placeholders make a layer fillable: set bnzName (unique key used by the API) and
bnzPlaceholder {"kind":"text"|"image"|"color","label":"..."}.
- text: Textbox. Set bnzMaxHeight so long text shrinks to fit (bnzFit: shrink, truncate, wrap).
- image: use a Rect or Circle as the frame; the image is cropped to it
  (bnzImageFit "cover") or fitted inside (bnzImageFit "contain", for logos, with bnzImageAlign).
- color: any shape; its fill is replaced.
An unfilled placeholder is left out of generated images unless bnzKeepDefault is true.

Example:
{"name":"Quote card","width":1200,"height":630,"background_color":"#0e2a33","objects":[
{"type":"Circle","left":80,"top":80,"radius":60,"fill":"#d9d9df","bnzName":"avatar","bnzPlaceholder":{"kind":"image","label":"Avatar"}},
{"type":"Textbox","left":80,"top":240,"width":1040,"text":"Your quote","fontFamily":"Inter","fontSize":72,"fontWeight":"700","fill":"#ffffff","bnzName":"quote","bnzMaxHeight":300,"bnzPlaceholder":{"kind":"text","label":"Quote"}}]}

Work iteratively: preview the draft, look at the image, fix it, then save.
`.trim();
