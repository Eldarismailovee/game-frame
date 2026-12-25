import { z } from "zod";

export const reportReason = z.enum([
  "inaccurate",
  "unsafe",
  "irrelevant",
  "other",
]);
export const sceneReport = z.strictObject({
  operationId: z.uuidv4().toLowerCase(),
  sceneId: z.uuidv4().toLowerCase(),
  reason: reportReason,
});
export const receipt = z.strictObject({
  reportId: z.uuidv4(),
  status: z.enum(["pending", "accepted", "unconfirmed"]),
});
export type SceneReport = z.infer<typeof sceneReport>;
export type Receipt = z.infer<typeof receipt>;
