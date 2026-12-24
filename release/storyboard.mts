// Reference server validators for Zod 4. The provider never supplies scene IDs.
import { z } from "zod";
import contract from "./contract.json" with { type: "json" };

const { limits } = contract;
const text = (bounds: number[]) => z.string().trim().refine(value => {
  const length = Array.from(value).length;
  return length >= bounds[0] && length <= bounds[1];
});

export const scene = z.strictObject({
  description: text(limits.description),
  durationSec: z.number().int().min(limits.durationSec[0]).max(limits.durationSec[1]),
  imagePrompt: text(limits.imagePrompt),
});

const scenes = <T extends z.ZodType>(item: T) =>
  z.array(item).min(limits.scenes[0]).max(limits.scenes[1]);

export const generation = z.strictObject({ scenes: scenes(scene) });
export const storyboard = z.strictObject({
  revision: z.number().int().nonnegative(),
  script: text(limits.script),
  scenes: scenes(scene.extend({ id: z.uuidv4() })).refine(items =>
    new Set(items.map(item => item.id.toLowerCase())).size === items.length),
});
