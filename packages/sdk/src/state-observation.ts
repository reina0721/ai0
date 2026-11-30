import { defineServiceContract } from "@kernelbrand/extension-core";
import { StateObservationInputSchema, StateObservationSchema } from "@kernelbrand/protocol";

export const stateObservationContract = defineServiceContract({
  owner: "cognition", name: "state_observation", version: 1,
  parseInput: (raw) => StateObservationInputSchema.parse(raw),
  parseOutput: (raw) => StateObservationSchema.parse(raw)
});
