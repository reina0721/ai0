import type { ReactElement } from "react";

import { CompactSelect, type CompactSelectOption } from "../primitives/CompactSelect.js";

export type BlackboardPermission = "none" | "read" | "propose";

export interface BlackboardDomainPermissionMatrixProps {
  pluginName: string;
  permissions: Readonly<Record<"D1" | "D2" | "D3" | "D4" | "D5", BlackboardPermission>>;
  capabilityToken: string;
  onPermissionChange: (domain: "D1" | "D2" | "D3" | "D4" | "D5", permission: BlackboardPermission) => void;
}

const domains = ["D1", "D2", "D3", "D4", "D5"] as const;
const labels: Record<(typeof domains)[number], string> = { D1: "Identity", D2: "Context", D3: "Soul", D4: "Memory", D5: "Models" };
const permissionOptions: readonly CompactSelectOption<BlackboardPermission>[] = [
  { value: "none", label: "No access" }, { value: "read", label: "Read" }, { value: "propose", label: "Propose" }
];

export function BlackboardDomainPermissionMatrix({
  pluginName, permissions, capabilityToken, onPermissionChange,
}: BlackboardDomainPermissionMatrixProps): ReactElement {
  return (
    <section className="rounded-lg border border-[color:color-mix(in_oklch,var(--kernelbrand-on-surface)_16%,transparent)] bg-[var(--kernelbrand-surface-main-card)] p-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div><p className="text-xs text-[var(--kernelbrand-on-surface)] opacity-65">Blackboard access</p><h2 className="mt-1 text-base font-semibold text-[var(--kernelbrand-on-surface)]">{pluginName}</h2></div>
        <span className="rounded-full border border-[color:color-mix(in_oklch,var(--kernelbrand-accent)_52%,transparent)] bg-[color:color-mix(in_oklch,var(--kernelbrand-accent)_13%,var(--kernelbrand-surface-main-card))] px-2 py-1 text-xs text-[var(--kernelbrand-on-surface)]">ScopedCapabilityToken · {capabilityToken}</span>
      </header>
      <div className="mt-5 overflow-hidden rounded-md border border-[color:color-mix(in_oklch,var(--kernelbrand-on-surface)_14%,transparent)]">
        {domains.map((domain) => (
          <div key={domain} className="flex items-center justify-between gap-4 border-b border-[color:color-mix(in_oklch,var(--kernelbrand-on-surface)_12%,transparent)] px-3 py-3 last:border-b-0">
            <div><span className="text-sm font-medium text-[var(--kernelbrand-on-surface)]">{domain}</span><span className="ml-2 text-xs text-[var(--kernelbrand-on-surface)] opacity-65">{labels[domain]}</span></div>
            <CompactSelect value={permissions[domain]} options={permissionOptions} ariaLabel={`${labels[domain]} permission`}
              onChange={(permission) => onPermissionChange(domain, permission)} />
          </div>
        ))}
      </div>
      <p className="mt-3 text-xs text-[var(--kernelbrand-on-surface)] opacity-65">Proposals remain reviewable; this token cannot commit domain changes.</p>
    </section>
  );
}
