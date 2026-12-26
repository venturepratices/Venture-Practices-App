import { z } from "zod";

const ID_MAX = 64;
const NOTE_MAX = 500;

const idSchema = z.string().min(1).max(ID_MAX);
const noteSchema = z.string().trim().max(NOTE_MAX, { error: "Notes can be up to 500 characters." });

export const addHotSchema = z
  .strictObject({
    leadId: idSchema.optional(),
    dealId: idSchema.optional(),
    note: noteSchema.optional(),
  })
  .refine((v) => (v.leadId === undefined) !== (v.dealId === undefined), {
    error: "Pick either a lead or a deal.",
  });

export const patchHotSchema = z.strictObject({
  rank: z.int().min(1).max(100).optional(),
  note: noteSchema.nullable().optional(),
  pinnedForWeek: z.boolean().optional(),
});

export const reorderSchema = z.strictObject({
  // Above the cap of 100: entries that were hidden (a deal reassigned away) can come back to a full list.
  order: z.array(idSchema).max(200),
});

export const doItSchema = z.strictObject({
  id: idSchema,
});

export type AddHotInput = z.infer<typeof addHotSchema>;
export type PatchHotInput = z.infer<typeof patchHotSchema>;
