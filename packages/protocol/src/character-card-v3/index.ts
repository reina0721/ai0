import { z } from "zod";

const text = z.string().default("");

export const CharacterCardV3Schema = z
  .object({
    spec: z.literal("chara_card_v3"),
    spec_version: z.literal("3.0"),
    data: z
      .object({
        name: z.string().trim().min(1),
        description: text,
        personality: text,
        scenario: text,
        first_mes: text,
        mes_example: text,
        creator_notes: text,
        system_prompt: text,
        post_history_instructions: text,
        alternate_greetings: z.array(z.string()).default([]),
        tags: z.array(z.string()).default([]),
        creator: text,
        character_version: text,
        character_book: z
          .object({
            entries: z.array(z.object({ content: z.string() }).passthrough())
          })
          .passthrough()
          .optional(),
        extensions: z.record(z.string(), z.unknown()).default({})
      })
      .passthrough()
  })
  .passthrough();

export type CharacterCardV3 = z.infer<typeof CharacterCardV3Schema>;
