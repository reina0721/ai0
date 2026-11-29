import { defineServiceContract } from "@ai0/extension-core";
import { StateObservationInputSchema, StateObservationSchema } from "@ai0/protocol";

export const stateObservationContract = defineServiceContract({
  owner: "cognition", name: "state_observation", version: 1,
  parseInput: (raw) => StateObservationInputSchema.parse(raw),
  parseOutput: (raw) => StateObservationSchema.parse(raw)
});
