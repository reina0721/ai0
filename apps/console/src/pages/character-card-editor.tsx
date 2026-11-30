import {
  parseCharacterCardV3,
  patchCharacterCard,
  projectCharacterIdentity,
  type CharacterCardV3,
  type CharacterIdentity
} from "@kernelbrand/sdk/character-card";
import { useEffect, useId, useRef, useState } from "react";
import { useConsole } from "../context/ConsoleContext.js";
import { CompactInput, CompactSelect, RippleButton } from "../design-system/primitives/index.js";
import type { ConsoleLiveSnapshot } from "../live-snapshot.js";
import { WorkspaceField, WorkspaceGrid, WorkspaceItem, WorkspaceRow } from "./workspace-layout.js";
import { useAdminResource, WorkspaceReadState } from "./workspace.js";

export interface CharacterCardDraft {
  card: CharacterCardV3;
  name: string;
  worldBook?: string;
}

export function characterCardDraft(card?: CharacterCardV3, name = "", prompt = ""): CharacterCardDraft {
  return {
    card: card ?? parseCharacterCardV3({ name: name.trim() || "Agent", system_prompt: prompt }),
    name: card?.data.name ?? name
  };
}

export function readCharacterCardDraft(draft: CharacterCardDraft): CharacterCardV3 {
  if (!draft.name.trim()) throw new Error("请输入角色名称。");
  const card = patchCharacterCard(draft.card, { data: { name: draft.name } });
  if (draft.worldBook === undefined) return card;
  if (!draft.worldBook.trim()) {
    const { character_book: _removed, ...data } = card.data;
    return parseCharacterCardV3({ ...card, data });
  }
  const book: unknown = JSON.parse(draft.worldBook);
  return parseCharacterCardV3({ ...card, data: { ...card.data, character_book: book } });
}

function previewCharacter(draft: CharacterCardDraft): { identity?: CharacterIdentity; error?: string } {
  try {
    return { identity: projectCharacterIdentity(readCharacterCardDraft(draft)) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function validCharacterCardDraft(draft: CharacterCardDraft): boolean {
  return Boolean(previewCharacter(draft).identity);
}

export function CharacterCardEditor({ draft, onChange, disabled, readOnly }: {
  draft: CharacterCardDraft;
  onChange?: (draft: CharacterCardDraft) => void;
  disabled?: boolean;
  readOnly?: boolean;
}) {
  const id = useId();
  const data = draft.card.data;
  const preview = previewCharacter(draft);
  const changeField = (field: string, value: string | string[]) => onChange?.({
    ...draft,
    card: patchCharacterCard(draft.card, { data: { [field]: value } })
  });
  const field = (name: string, label: string, help: string, rows?: number) => (
    <WorkspaceField as="label">
      <span>{label}</span>
      <CompactInput id={id + name} ariaLabel={label} value={String(data[name] ?? "")} disabled={disabled}
        ariaDescribedBy={id + name + "-help"} readOnly={readOnly} multiline={rows !== undefined} rows={rows}
        onInput={(value) => changeField(name, value)} />
      <small id={id + name + "-help"} className="kernelbrand-character-field-help">{help}</small>
    </WorkspaceField>
  );

  return (
    <div className="kernelbrand-character-editor" data-character-card-editor="true">
      <WorkspaceField as="label">
        <span>角色名称</span>
        <CompactInput ariaLabel="角色名称" data-character-name="true" value={draft.name}
          ariaDescribedBy={id + "name-help"} disabled={disabled} readOnly={readOnly} required onInput={(name) => onChange?.({ ...draft, name })} />
        <small id={id + "name-help"} className="kernelbrand-character-field-help">填写交谈时使用的名称。同名角色仍可保存在不同的卡片中。</small>
      </WorkspaceField>
      {field("system_prompt", "系统提示词", "写清目标、工作方式和持续遵守的边界。这段文本排在身份提示最前面。", 4)}
      {field("description", "角色描述", "填写稳定的身份事实，例如职责、背景或擅长的领域。", 3)}
      {field("personality", "性格", "描述可观察的表达习惯，例如遇到不确定时如何回答。", 3)}
      {field("scenario", "场景", "交代这张卡适用的情境，以及角色与交谈者的关系。", 3)}
      <details className="kernelbrand-workspace-inset">
        <summary>高级角色卡字段</summary>
        <div className="kernelbrand-character-editor">
          {field("first_mes", "开场白", "写一句适合开始对话的话，用于 WebChat 新会话的开场展示。", 3)}
          <WorkspaceField>
            <span>备选开场白</span>
            <small id={id + "alternate-help"} className="kernelbrand-character-field-help">每条保存一个备选问候，可以写多行。</small>
            {data.alternate_greetings.map((text, index) => (
              <WorkspaceField key={index}>
                <CompactInput ariaLabel={`备选开场白 ${index + 1}`} ariaDescribedBy={id + "alternate-help"} multiline rows={2} disabled={disabled} readOnly={readOnly}
                  value={text} onInput={(next) => changeField("alternate_greetings",
                    data.alternate_greetings.map((old, position) => position === index ? next : old))} />
                {!readOnly && <RippleButton size="sm" disabled={disabled}
                  onClick={() => changeField("alternate_greetings", data.alternate_greetings.filter((_old, position) => position !== index))}>
                  移除第 {index + 1} 条
                </RippleButton>}
              </WorkspaceField>
            ))}
            {!readOnly && <RippleButton size="sm" disabled={disabled}
              onClick={() => changeField("alternate_greetings", [...data.alternate_greetings, ""])}>
              添加备选开场白
            </RippleButton>}
          </WorkspaceField>
          {field("mes_example", "示例对话", "用简短问答示范语气。多组用 <START> 分隔，分别用 {{user}}: 和 {{char}}: 标记说话者。", 4)}
          {field("post_history_instructions", "历史后指令", "填写角色回答前需要再次看到的指导。它会随本轮请求放在对话历史之后。", 3)}
          {field("creator_notes", "作者说明", "给使用这张卡的人写说明，例如适用场景、来源或编辑记录。", 3)}
          <WorkspaceGrid columns={2}>
            {field("creator", "作者", "填写作者或维护者的署名。")}
            {field("character_version", "角色卡版本", "填写这张角色卡自己的版本号，例如 1.2。")}
          </WorkspaceGrid>
          <WorkspaceField as="label">
            <span>标签（每行一个）</span>
            <CompactInput ariaLabel="标签（每行一个）" ariaDescribedBy={id + "tags-help"} multiline rows={2} disabled={disabled} readOnly={readOnly}
              value={data.tags.join("\n")} onInput={(value) => changeField("tags", value.split(/\r?\n/u))} />
            <small id={id + "tags-help"} className="kernelbrand-character-field-help">给角色库添加分类标记，例如研究、写作或中文。</small>
          </WorkspaceField>
          <WorkspaceField as="label">
            <span>世界书（JSON）</span>
            <CompactInput ariaLabel="世界书（JSON）" ariaDescribedBy={id + "book-help"} multiline rows={5} disabled={disabled} readOnly={readOnly}
              value={draft.worldBook ?? (data.character_book ? JSON.stringify(data.character_book, null, 2) : "")}
              onInput={(worldBook) => onChange?.({ ...draft, worldBook })} />
            <small id={id + "book-help"} className="kernelbrand-character-field-help">填写带有 entries 数组的对象。每条词条至少包含 content 文本。</small>
          </WorkspaceField>
          {Object.keys(data.extensions).length > 0 && (
            <small>保留卡片扩展 {Object.keys(data.extensions).join("、")}</small>
          )}
        </div>
      </details>
      <WorkspaceItem className="kernelbrand-workspace-inset kernelbrand-character-preview" data-character-preview="true">
        <strong>角色身份预览</strong>
        <div>{preview.identity?.displayName ?? "等待角色名称"}</div>
        <pre>{preview.identity?.coreSystemPrompt || "未设置核心提示。"}</pre>
        {preview.error && draft.name.trim() && <small role="alert">角色卡校验失败：{preview.error}</small>}
      </WorkspaceItem>
    </div>
  );
}

export interface CharacterImportReview {
  card: CharacterCardV3;
  identity: CharacterIdentity;
  distilled?: {
    stripped_jailbreak_lines?: string[] | number;
    stripped_pua_lines?: string[] | number;
    stripped_manipulative_lines?: string[] | number;
  };
}

export function CharacterCardImport({ disabled, onReview }: {
  disabled?: boolean;
  onReview: (review: CharacterImportReview | null) => void;
}) {
  const ctx = useConsole();
  const id = useId();
  const [text, setText] = useState("");
  const [file, setFile] = useState<File>();
  const [loading, setLoading] = useState(false);
  const unavailable = disabled || !ctx?.ownerToken;
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);

  function previewImport() {
    if (!ctx?.ownerToken || loading || (!text.trim() && !file)) return;
    const request = new AbortController();
    pending.current = request;
    setLoading(true);
    onReview(null);
    void (async () => {
      try {
        const body = file
          ? file.name.toLowerCase().endsWith(".png")
            ? { base64Png: await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result).split(",", 2)[1] ?? "");
                reader.onerror = () => reject(reader.error ?? new Error("无法读取 PNG。"));
                reader.readAsDataURL(file);
              }) }
            : { card: await file.text() }
          : { card: text };
        const review = await ctx.postStudio<CharacterImportReview>("distill-apply", { ...body, apply: false });
        if (!request.signal.aborted) onReview(review);
      } catch (error) {
        if (!request.signal.aborted) ctx.showToast(`角色卡导入失败：${error instanceof Error ? error.message : String(error)}`);
      } finally {
        if (!request.signal.aborted) setLoading(false);
        if (pending.current === request) pending.current = null;
      }
    })();
  }

  return (
    <div className="kernelbrand-character-editor">
      <WorkspaceField as="label">
        <span>角色卡内容（JSON 或 Markdown）</span>
        <CompactInput id={id + "-content"} ariaLabel="角色卡内容（JSON 或 Markdown）"
          data-character-import-content="true" multiline rows={5} value={text} disabled={unavailable || loading}
          onInput={(next) => { setText(next); setFile(undefined); onReview(null); }} />
      </WorkspaceField>
      <WorkspaceRow>
        <WorkspaceField as="label">
          <span>选择角色卡文件</span>
          <input id={id + "-file"} type="file" accept=".json,.md,.markdown,.png" aria-label="选择角色卡文件"
            disabled={unavailable || loading} onChange={(event) => {
              setFile(event.target.files?.[0]);
              setText("");
              onReview(null);
              event.target.value = "";
            }} />
        </WorkspaceField>
        <RippleButton size="sm" variant="secondary" data-distill-preview="true" loading={loading}
          disabled={unavailable || (!text.trim() && !file)} onClick={previewImport}>预览导入</RippleButton>
      </WorkspaceRow>
      {file && <small>已选择 {file.name}</small>}
    </div>
  );
}

export type CharacterCardSource =
  | { kind: "blank"; draft: CharacterCardDraft }
  | { kind: "library"; cardId: string }
  | { kind: "import"; draft: CharacterCardDraft | null };

export function characterSourcePayload(source: CharacterCardSource): { cardId?: string; card?: CharacterCardV3 } | undefined {
  if (source.kind === "library") return source.cardId ? { cardId: source.cardId } : undefined;
  if (!source.draft) return undefined;
  try { return { card: readCharacterCardDraft(source.draft) }; }
  catch { return undefined; }
}

export function characterLibraryOptions(cards: ConsoleLiveSnapshot["hostCards"], placeholder: string) {
  const names = new Map<string, number>();
  for (const card of cards ?? []) names.set(card.name, (names.get(card.name) ?? 0) + 1);
  return [
    { value: "", label: cards?.length ? placeholder : "角色库暂无卡片" },
    ...(cards ?? []).map((card) => ({
      value: card.cardId, label: names.get(card.name) === 1 ? card.name : `${card.name} · ${card.cardId}`
    }))
  ];
}

export function CharacterSourcePicker({ source, onChange, cards, initialDraft, disabled }: {
  source: CharacterCardSource;
  onChange: (source: CharacterCardSource) => void;
  cards: ConsoleLiveSnapshot["hostCards"];
  initialDraft?: CharacterCardDraft;
  disabled?: boolean;
}) {
  const cardId = source.kind === "library" ? source.cardId : "";
  const libraryCard = useAdminResource<{ card: CharacterCardV3 }>(cardId ? "cards/" + encodeURIComponent(cardId) : undefined);
  return (
    <div className="kernelbrand-character-editor">
      <WorkspaceField>
        <span>角色来源</span>
        <CompactSelect ariaLabel="角色来源" value={source.kind} disabled={disabled}
          options={[
            { value: "blank", label: initialDraft ? "编辑当前角色" : "空白角色卡" },
            { value: "library", label: "从角色库选择" },
            { value: "import", label: "导入角色卡" }
          ]}
          onChange={(kind) => onChange(kind === "library" ? { kind, cardId: "" }
            : kind === "import" ? { kind, draft: null } : { kind: "blank", draft: initialDraft ?? characterCardDraft() })} />
      </WorkspaceField>
      {source.kind === "library" ? (
        <>
          <WorkspaceField>
            <span>角色库卡片</span>
            <CompactSelect ariaLabel="角色库卡片" value={source.cardId} disabled={disabled || !cards?.length}
              options={characterLibraryOptions(cards, "选择角色卡")}
              onChange={(nextId) => onChange({ kind: "library", cardId: nextId })} />
          </WorkspaceField>
          {libraryCard.data ? <CharacterCardEditor draft={characterCardDraft(libraryCard.data.card)} readOnly />
            : cardId && <WorkspaceReadState loading={libraryCard.loading} error={libraryCard.error}
              empty="未找到这张角色卡。" onRetry={libraryCard.refresh} />}
        </>
      ) : source.kind === "import" ? (
        <>
          <CharacterCardImport disabled={disabled}
            onReview={(review) => onChange({ kind: "import", draft: review ? characterCardDraft(review.card) : null })} />
          {source.draft && <CharacterCardEditor draft={source.draft} disabled={disabled}
            onChange={(draft) => onChange({ kind: "import", draft })} />}
        </>
      ) : <CharacterCardEditor draft={source.draft} disabled={disabled}
        onChange={(draft) => onChange({ kind: "blank", draft })} />}
    </div>
  );
}
