import type { AdminOperation, AdminRouteHandler } from "@kernelbrand/gateway";
import { createLifecycleAdminHandlers } from "./instance-lifecycle.js";
import type { DaemonAdminHandler } from "./admin-handler-context.js";
import { createInstanceAdminHandlers, type InstanceAdminResources } from "./admin-instance-handlers.js";
import type { KernelBrandDaemonRuntime } from "./daemon-runtime.js";
import { createExtensionsAdminHandlers } from "./admin-extensions-handlers.js";
import { createRuntimeAdminHandlers } from "./admin-runtime-handlers.js";
import { createIntegrationsAdminHandlers } from "./admin-integrations-handlers.js";
import { createWorkspaceAdminHandlers } from "./admin-workspace-tools.js";
import { createConfigurationAdminHandlers } from "./admin-configuration-handlers.js";

export type { ScheduleAnchor, DaemonMutableState } from "./admin-handler-context.js";
export { readRedactionLedgerCount } from "./admin-handler-context.js";

export function createRealAdminHandlers(
  getRuntime: () => KernelBrandDaemonRuntime,
  resources: InstanceAdminResources
): Partial<Record<AdminOperation, AdminRouteHandler>> {
  const operations = {
    ...createLifecycleAdminHandlers(),
    ...createInstanceAdminHandlers(resources),
    ...createExtensionsAdminHandlers(),
    ...createWorkspaceAdminHandlers(),
    ...createRuntimeAdminHandlers(),
    ...createIntegrationsAdminHandlers(),
    ...createConfigurationAdminHandlers()
  };
  const handlers: Partial<Record<AdminOperation, AdminRouteHandler>> = {};
  const forkStorageOperations = new Set<AdminOperation>(["knowledge.library", "memory.knowledge.unmountGist"]);
  for (const [operation, handle] of Object.entries(operations) as [AdminOperation, DaemonAdminHandler][]) {
    handlers[operation] = (request, context) => {
      const target = context.target_instance;
      if (target !== "live" && target !== "sandbox:console" && !forkStorageOperations.has(operation)) {
        return { status: 404, body: { error: "UNKNOWN_AGENT_HOST" } };
      }
      return handle(getRuntime(), request, context);
    };
  }
  return handlers;
}
