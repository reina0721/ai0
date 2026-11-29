import { z } from "zod";

const unit = z.number().finite().min(0).max(1);
const bipolar = z.number().finite().min(-1).max(1);
export const StateObservationInputSchema = z.object({
  values: z.record(z.number().finite()),
  anchors: z.array(z.object({ hour: z.number().min(0).max(24), energy: unit }))
});
export const StateObservationSchema = z.object({
  computeEnergy: unit.optional(),
  scheduleEnergy: unit.optional(),
  stateValence: bipolar.optional(),
  socialLonging: unit.optional(),
  samples: z.array(z.object({
    hour: z.number().int().min(0).max(23), circadian: unit, fastAffect: bipolar, slowAffect: bipolar
  })).max(24)
});
export type StateObservation = z.infer<typeof StateObservationSchema>;
export type StateObservationInput = z.infer<typeof StateObservationInputSchema>;
