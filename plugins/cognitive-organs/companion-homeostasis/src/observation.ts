import { computeSecondOrderCoupledAffect } from "./dynamics.js";
import type { StateObservation, StateObservationInput } from "@kernelbrand/protocol";

function scheduleAt(hour: number, anchors: StateObservationInput["anchors"]): number {
  if (!anchors.length) return 1;
  const extended = [
    { ...anchors.at(-1)!, hour: anchors.at(-1)!.hour - 24 },
    ...anchors,
    { ...anchors[0]!, hour: anchors[0]!.hour + 24 }
  ];
  const right = Math.max(1, extended.findIndex(anchor => anchor.hour >= hour));
  const a = extended[right - 1]!;
  const b = extended[right]!;
  if (hour === b.hour) return b.energy;
  return a.energy + (b.energy - a.energy) * (hour - a.hour) / Math.max(1, b.hour - a.hour);
}

export function observeHomeostasis({ values, anchors }: StateObservationInput, moodHalfLifeMs: number): StateObservation {
  const fast = values.instant_valence;
  const slow = values.mood_baseline_val;
  const ordered = [...anchors].sort((a, b) => a.hour - b.hour);
  const samples = fast === undefined || slow === undefined ? [] : Array.from({ length: 24 }, (_, hour) => {
    const forecast = computeSecondOrderCoupledAffect({
      v_instant_0: fast, v_mood_0: slow, v_base: 0,
      effective_elapsed_ms: hour * 3_600_000,
      half_life_slow_ms: moodHalfLifeMs, coupling_alpha: 0
    });
    return {
      hour, circadian: scheduleAt(hour, ordered),
      fastAffect: forecast.instant_valence, slowAffect: forecast.mood_baseline_val
    };
  });
  return {
    samples, computeEnergy: values.metabolic_energy, scheduleEnergy: values.circadian_energy,
    stateValence: fast, socialLonging: values.drive_social_longing
  };
}
