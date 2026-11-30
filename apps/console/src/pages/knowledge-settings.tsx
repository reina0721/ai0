import { useState } from "react";
import { ArrowLeft } from "lucide-react";
import type { KnowledgeCapabilityConfig } from "@kernelbrand/protocol";
import {
  WorkspaceField,
  WorkspaceGrid,
  WorkspaceItem,
  WorkspaceRow,
  WorkspaceSection
} from "./workspace-layout.js";

import { useConsole } from "../context/ConsoleContext.js";
import { ModelBindingPicker, groupModelsBySource } from "./model-binding-picker.js";
import { CompactInput, RippleButton, TonalSlider } from "../design-system/primitives/index.js";

import {
  useWorkspaceDraft,
  useWorkspaceSave,
  WorkspaceHeader,
  WorkspaceConfirm,
  WorkspaceSaveButton
} from "./workspace.js";

export function KnowledgeSettings({ back }: { back: () => void }) {
  const [leaving, setLeaving] = useState(false);
  const ctx = useConsole();
  const snap = ctx?.snapshot;
  const embedSources = groupModelsBySource(snap?.infrastructure, "embedding");
  const rerankSources = groupModelsBySource(snap?.infrastructure, "rerank");
  const knowledgeSource: KnowledgeCapabilityConfig = snap?.instanceProfiles?.capabilities.knowledge ?? {
    chunkSize: 500, chunkOverlap: 80, topK: 4, denseWeight: 0.65, bm25Weight: 0.35, honestForgetThreshold: 0.38
  };
  const rag = useWorkspaceDraft<KnowledgeCapabilityConfig>(knowledgeSource);
  const {
    chunkSize,
    chunkOverlap,
    topK,
    denseWeight,
    bm25Weight,
    honestForgetThreshold: honestThreshold
  } = rag.value;
  const setRag = (
    key: "chunkSize" | "chunkOverlap" | "topK" | "denseWeight" | "bm25Weight" | "honestForgetThreshold",
    value: number
  ) => rag.setValue((previous) => ({ ...previous, [key]: value }));
  const form = useWorkspaceSave(
    "capabilities.knowledge",
    rag.dirty,
    rag.discard,
    async () => {
      if (chunkOverlap >= chunkSize) throw new Error("切片重叠长度必须小于切片大小。");
      await ctx?.patchAdmin(
        "capabilities/knowledge",
        {
          ...rag.value,
          embeddingBinding: rag.value.embeddingBinding ?? null,
          rerankBinding: rag.value.rerankBinding ?? null
        },
        "live"
      );
    },
    "知识库模型绑定与检索参数已保存",
    rag.accept
  );

  return (
    <>
      <RippleButton variant="ghost" size="sm"
        type="button"
        className="kb-back"
        disabled={form.saving}
        onClick={() => (rag.dirty ? setLeaving(true) : back())}
      >
        <ArrowLeft size={14} />
        知识库目录
      </RippleButton>
      {leaving && (
        <WorkspaceConfirm
          title="放弃未保存的检索设置？"
          description="返回目录后，本次编辑将被丢弃。"
          onCancel={() => setLeaving(false)}
          onConfirm={back}
        />
      )}
      <WorkspaceHeader title="检索设置">
        <RippleButton variant="secondary" onClick={() => ctx?.navigateConsole("/integrations/providers")}>
          管理服务商
        </RippleButton>
        <WorkspaceSaveButton form={form} />
      </WorkspaceHeader>
      <WorkspaceSection>
        <WorkspaceRow>
          <h2>检索模型</h2>
          <small>未绑定模型时使用本地全文检索。凭据在「服务提供商」中维护。</small>
        </WorkspaceRow>
        <WorkspaceGrid columns={2}>
          <WorkspaceItem>
            <strong>向量嵌入 (Embedding)</strong>
            <ModelBindingPicker
              label="Embedding "
              sources={embedSources}
              value={rag.value.embeddingBinding}
              disabled={!form.canWrite}
              emptyLabel="仅使用内置 FTS5 关键词检索"
              onChange={(embeddingBinding) => rag.setValue((prev) => ({ ...prev, embeddingBinding }))}
            />
          </WorkspaceItem>

          <WorkspaceItem>
            <strong>结果重排 (Reranker)</strong>
            <ModelBindingPicker
              label="Reranker "
              sources={rerankSources}
              value={rag.value.rerankBinding}
              disabled={!form.canWrite}
              emptyLabel="不启用精排重打分"
              onChange={(rerankBinding) => rag.setValue((prev) => ({ ...prev, rerankBinding }))}
            />
          </WorkspaceItem>
        </WorkspaceGrid>
      </WorkspaceSection>
      <WorkspaceSection>
        <h2>切片与混合检索权重</h2>
        <WorkspaceGrid columns={2}>
          <WorkspaceField>
            <label>分块大小 (chunk_size)</label>
            <CompactInput
              disabled={!form.canWrite}
              id="rag-chunk-size"
              type="number"
              value={chunkSize}
              unit="chars"
              onInput={(v) => setRag("chunkSize", Number(v) || 500)}
            />
          </WorkspaceField>
          <WorkspaceField>
            <label>分块重叠 (chunk_overlap)</label>
            <CompactInput
              disabled={!form.canWrite}
              id="rag-chunk-overlap"
              type="number"
              value={chunkOverlap}
              unit="chars"
              onInput={(v) => setRag("chunkOverlap", Number(v))}
            />
          </WorkspaceField>
          <WorkspaceField>
            <label>召回数量 (Top-K)</label>
            <CompactInput
              disabled={!form.canWrite}
              id="rag-topk"
              type="number"
              value={topK}
              onInput={(v) => setRag("topK", Number(v) || 4)}
            />
          </WorkspaceField>
          <WorkspaceField>
            <label>低置信度诚实兜底阈值</label>
            <CompactInput
              disabled={!form.canWrite}
              id="rag-honest-threshold"
              type="number"
              step={0.05}
              value={honestThreshold}
              onInput={(v) => setRag("honestForgetThreshold", Number(v))}
            />
          </WorkspaceField>
          <TonalSlider
            disabled={!form.canWrite}
            id="rag-dense-weight"
            label="稠密向量权重"
            min={0}
            max={1}
            step={0.05}
            value={denseWeight}
            onInput={(value) => setRag("denseWeight", value)}
          />
          <TonalSlider
            disabled={!form.canWrite}
            id="rag-bm25-weight"
            label="FTS5 BM25 权重"
            min={0}
            max={1}
            step={0.05}
            value={bm25Weight}
            onInput={(value) => setRag("bm25Weight", value)}
          />
        </WorkspaceGrid>
      </WorkspaceSection>
    </>
  );
}
