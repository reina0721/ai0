import type { ReactNode } from "react";
import type { KnowledgeCollection, KnowledgeDocument } from "@kernelbrand/protocol";
import { ArrowLeft } from "lucide-react";
import { RippleButton } from "../design-system/primitives/index.js";
import type { LibraryProfile } from "./knowledge-directory.js";

export const knowledgeCollectionsPath = "capabilities/knowledge/collections";
export interface KnowledgeCatalog {
  collections: KnowledgeCollection[];
  profiles: LibraryProfile[];
}
export interface KnowledgeDetail {
  failures: { name: string; reason: string; documentId: string | null }[];
  documents: KnowledgeDocument[];
  cited: { title: string; excerpt: string; count: number }[];
}
export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function Back({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return (
    <RippleButton variant="ghost" size="sm" type="button" className="kb-back" onClick={onClick}>
      <ArrowLeft size={14} />
      {children}
    </RippleButton>
  );
}
export function Feedback({ error }: { error: string }) {
  return error ? (
    <p className="kb-error" role="alert">
      {error}
    </p>
  ) : null;
}
