import type {
  HostInfrastructureConfig,
  ModelInstance,
  ModelSlotBinding,
  ProviderCapabilityKind,
  ProviderSource
} from "@kernelbrand/protocol";
import { CompactInput, CompactSelect } from "../design-system/primitives/index.js";
import { WorkspaceField, WorkspaceGrid } from "./workspace-layout.js";

export interface ModelSourceOption {
  source: ProviderSource;
  models: ModelInstance[];
}

export function groupModelsBySource(
  infrastructure: Pick<HostInfrastructureConfig, "providerSources" | "modelInstances"> | undefined,
  ...capabilities: ProviderCapabilityKind[]
): ModelSourceOption[] {
  if (!infrastructure) return [];
  const modelsBySource = new Map<string, ModelInstance[]>();
  for (const model of infrastructure.modelInstances) {
    if (!capabilities.includes(model.capabilityKind)) continue;
    const models = modelsBySource.get(model.sourceId);
    if (models) models.push(model);
    else modelsBySource.set(model.sourceId, [model]);
  }
  return infrastructure.providerSources.flatMap((source) => {
    const models = modelsBySource.get(source.id);
    return models ? [{ source, models }] : [];
  });
}

export function boundModel(
  infrastructure: Pick<HostInfrastructureConfig, "providerSources" | "modelInstances"> | undefined,
  binding: ModelSlotBinding | undefined
) {
  const model = infrastructure?.modelInstances.find((candidate) => candidate.id === binding?.modelInstanceId);
  const source = infrastructure?.providerSources.find((candidate) => candidate.id === model?.sourceId);
  return { model, source };
}

export function ModelBindingPicker({
  label,
  sources,
  value,
  disabled,
  onChange,
  emptyLabel,
  emptyModelLabel = "未绑定",
  modelLabel = `${label}模型 ID`
}: {
  label: string;
  sources: readonly ModelSourceOption[];
  value?: ModelSlotBinding;
  disabled?: boolean;
  onChange: (binding: { modelInstanceId: string } | undefined) => void;
  emptyLabel?: string;
  emptyModelLabel?: string;
  modelLabel?: string;
}) {
  const unboundValue = "__unbound__";
  const selected = sources.find(({ models }) => models.some((model) => model.id === value?.modelInstanceId));
  const missing = Boolean(value?.modelInstanceId && !selected);
  const sourceOptions = [
    ...(emptyLabel ? [{ value: unboundValue, label: emptyLabel }] : []),
    ...sources.map(({ source }) => ({
      value: source.id,
      label: `${source.label}${source.enabled ? "" : " (已停用)"}`
    }))
  ];
  const sourceValue = selected?.source.id ?? (missing || !emptyLabel ? "" : unboundValue);
  if (!sourceValue) {
    sourceOptions.unshift({
      value: "",
      label: missing ? "已绑定模型不可用" : sources.length ? "选择服务提供商" : "请先在「服务提供商」接入模型"
    });
  }

  return (
    <WorkspaceGrid columns={2}>
      <WorkspaceField>
        <span>{label} · 服务提供商</span>
        <CompactSelect
          ariaLabel={`${label}服务提供商`}
          value={sourceValue}
          disabled={disabled || (!sources.length && !(missing && emptyLabel))}
          options={sourceOptions}
          onChange={(sourceId) => {
            if (sourceId === unboundValue) {
              onChange(undefined);
              return;
            }
            const models = sources.find(({ source }) => source.id === sourceId)?.models;
            const model = models?.find((candidate) => candidate.enabled) ?? models?.[0];
            if (model) onChange({ modelInstanceId: model.id });
          }}
        />
      </WorkspaceField>
      <WorkspaceField>
        <span>{modelLabel}</span>
        {selected ? (
          <CompactSelect
            ariaLabel={modelLabel}
            value={value?.modelInstanceId ?? ""}
            disabled={disabled}
            options={selected.models.map((model) => ({
              value: model.id,
              label: `${model.modelId}${model.enabled ? "" : " (已停用)"}`
            }))}
            onChange={(modelInstanceId) => onChange({ modelInstanceId })}
          />
        ) : (
          <CompactInput value={value?.modelInstanceId ?? emptyModelLabel} disabled ariaLabel={modelLabel} onInput={() => {}} />
        )}
      </WorkspaceField>
    </WorkspaceGrid>
  );
}
