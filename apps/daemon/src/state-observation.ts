import type { AudienceScope, StateObservation, StateObservationInput } from "@kernelbrand/protocol";
import { stateObservationContract, type ExtensionHostView } from "@kernelbrand/sdk";

export async function projectContinuousState(
  host: ExtensionHostView,
  values: StateObservationInput["values"],
  anchors: StateObservationInput["anchors"],
  audience: AudienceScope = "only_owner"
): Promise<StateObservation> {
  const base = {
    computeEnergy: values.compute_energy, scheduleEnergy: values.schedule_energy,
    stateValence: values.state_valence, socialLonging: values.proactive_drive, samples: []
  };
  const providers = host.listPackages().filter(({ manifest, status }) =>
    status === "active" && host.allowsReadDomain(manifest.extension_id, "D2_CONTINUOUS_STATES") &&
    host.allowsAudienceScope(manifest.extension_id, audience) &&
    manifest.services?.provides?.some(ref => ref.owner === stateObservationContract.owner &&
      ref.name === stateObservationContract.name && ref.version === stateObservationContract.version)
  );
  if (providers.length !== 1) return base;
  try {
    const observe = host.bindService(stateObservationContract, providers[0]!.manifest.extension_id, audience);
    const result = await observe({ values: { ...values }, anchors: anchors.map(anchor => ({ ...anchor })) });
    return {
      computeEnergy: base.computeEnergy ?? result.computeEnergy,
      scheduleEnergy: base.scheduleEnergy ?? result.scheduleEnergy,
      stateValence: base.stateValence ?? result.stateValence,
      socialLonging: base.socialLonging ?? result.socialLonging,
      samples: result.samples
    };
  } catch {
    // A provider may be revoked between discovery and resolution.
    return base;
  }
}
