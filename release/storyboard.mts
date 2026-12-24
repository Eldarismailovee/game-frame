// Reference server validators for Zod 4. The provider never supplies scene IDs.
import { z } from "zod";
import contract from "./contract.json" with { type: "json" };

const { limits } = contract;
const text = (bounds: number[]) =>
  z
    .string()
    .trim()
    .refine((value) => {
      const length = Array.from(value).length;
      return length >= bounds[0] && length <= bounds[1];
    });

export const scene = z.strictObject({
  description: text(limits.description),
  durationSec: z
    .number()
    .int()
    .min(limits.durationSec[0])
    .max(limits.durationSec[1]),
  imagePrompt: text(limits.imagePrompt),
});

const scenes = <T extends z.ZodType>(item: T) =>
  z.array(item).min(limits.scenes[0]).max(limits.scenes[1]);

export const generation = z.strictObject({ scenes: scenes(scene) });
const uuid = z.uuidv4().toLowerCase();
const draftText = (bounds: number[]) =>
  z.string().refine((value) => Array.from(value).length <= bounds[1]);
export const editableCard = scene.extend({
  id: uuid,
  description: draftText(limits.description),
  imagePrompt: draftText(limits.imagePrompt),
});

export const storyboard = z.strictObject({
  revision: z.number().int().nonnegative(),
  script: text(limits.script),
  scenes: scenes(scene.extend({ id: uuid })).refine(
    (items) => new Set(items.map((item) => item.id)).size === items.length,
  ),
});

const reference = z.strictObject({ sceneId: uuid, operationId: uuid });
export const putStoryboard = storyboard
  .extend({
    operations: z.array(reference).max(limits.scenes[1]).optional(),
  })
  .refine(({ scenes, operations = [] }) => {
    const ids = new Set(scenes.map((s) => s.id));
    return operations.every((ref) => ids.delete(ref.sceneId));
  }, "Each operation must reference a distinct scene in the document");

const source = z.enum(["manual", "ai", "demo", "unknown"]);
if (JSON.stringify(source.options) !== JSON.stringify(contract.sceneSources))
  throw new Error("Scene sources differ from contract.json");

export const sceneOrigin = z
  .strictObject({
    source,
    operationId: uuid.nullable(),
    editedManually: z.boolean(),
  })
  .refine(
    (value) =>
      (value.source === "ai" || value.source === "demo") ===
      (value.operationId !== null),
  );

export const storyboardResponse = storyboard
  .extend({
    provenance: z.record(uuid, sceneOrigin),
  })
  .refine(
    ({ scenes, provenance }) =>
      Object.keys(provenance).length === scenes.length &&
      scenes.every((s) => Object.hasOwn(provenance, s.id)),
  );
