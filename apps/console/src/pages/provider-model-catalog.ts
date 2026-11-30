import type { ProviderSource } from "@kernelbrand/protocol";
import { useRef, useState } from "react";
import { useConsole } from "../context/ConsoleContext.js";

export interface CatalogRequest {
  loading: boolean;
  notice: string;
  failed?: boolean;
}

export function useProviderModelCatalog() {
  const ctx = useConsole();
  const canWrite = ctx?.mode === "live" && Boolean(ctx.ownerToken);
  const [catalogRequests, setCatalogRequests] = useState<Record<string, CatalogRequest>>({});
  const fetchingCatalogs = useRef(new Map<string, symbol>());
  const automaticallyRefreshedModelCatalogs = useRef(new Set<string>());

  const handleFetchRemoteModels = async (source: ProviderSource, showToast = true) => {
    if (!ctx || !canWrite || fetchingCatalogs.current.has(source.id)) return;
    const sourceId = source.id;
    const request = Symbol(sourceId);
    fetchingCatalogs.current.set(sourceId, request);
    const isCurrent = () => fetchingCatalogs.current.get(sourceId) === request;
    setCatalogRequests((current) => ({
      ...current,
      [sourceId]: { ...current[sourceId], loading: true, notice: "正在向上游拉取可用模型目录…" }
    }));
    try {
      const res = await ctx.postAdmin<{
        ok: boolean;
        detail: string;
      }>(`integrations/sources/${encodeURIComponent(sourceId)}/fetch-models`, {}, "live");
      if (!isCurrent()) return;
      if (res.ok && !(await ctx.refreshSnapshot())) {
        throw new Error("模型目录已拉取，读取最新状态失败，请重试。");
      }
      if (!isCurrent()) return;
      setCatalogRequests((current) => ({
        ...current,
        [sourceId]: { loading: false, notice: res.detail, failed: !res.ok }
      }));
      if (showToast) ctx.showToast(res.detail);
    } catch (err) {
      if (!isCurrent()) return;
      const msg = err instanceof Error ? err.message : String(err);
      setCatalogRequests((current) => ({
        ...current,
        [sourceId]: { loading: false, notice: `拉取失败：${msg}`, failed: true }
      }));
      if (showToast) ctx.showToast(`拉取模型失败：${msg}`);
    } finally {
      if (isCurrent()) fetchingCatalogs.current.delete(sourceId);
    }
  };

  const fetchModelCatalogOnce = (source: ProviderSource) => {
    if (automaticallyRefreshedModelCatalogs.current.has(source.id)) return;
    automaticallyRefreshedModelCatalogs.current.add(source.id);
    void handleFetchRemoteModels(source, false);
  };

  function invalidate(sourceId: string) {
    fetchingCatalogs.current.delete(sourceId);
    automaticallyRefreshedModelCatalogs.current.delete(sourceId);
    setCatalogRequests(({ [sourceId]: _request, ...requests }) => requests);
  }

  return { catalogRequests, handleFetchRemoteModels, fetchModelCatalogOnce, invalidate };
}
