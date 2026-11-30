import { HandshakeManifestSchema } from "@kernelbrand/protocol";
import { describe, expect, it } from "vitest";
import {
  ExpressionCore,
  GroundingReceiptTracker,
  SentenceChunkSegmenter,
  StreamingMarkerSplitter
} from "./index.js";

describe("expression grounding", () => {
  it("tracks 4-stage grounding truth and recovers exact unsaid_remainder across silenced + done dual boundaries", () => {
    const tracker = new GroundingReceiptTracker();
    tracker.recordGenerated({
      intent_id: "int_stream_1",
      correlation_event_id: "evt_10",
      chunk_seq: 0,
      is_final: false,
      action_type: "speak",
      fallback_text: "第一段话已经说完，",
      extensions: {}
    });
    tracker.recordGenerated({
      intent_id: "int_stream_1",
      correlation_event_id: "evt_10",
      chunk_seq: 1,
      is_final: true,
      action_type: "speak",
      fallback_text: "第二段话说到一半被打断了",
      extensions: {}
    });
    expect(tracker.stage("int_stream_1", 0)).toBe("generated_unpresented");

    tracker.receive({
      intent_id: "int_stream_1",
      chunk_seq: 0,
      status: "completed",
      spoken_char_offset: 9
    });
    expect(tracker.stage("int_stream_1", 0)).toBe("physically_presented");
    expect(tracker.acknowledgeInterlocutor("int_stream_1", 0, "evt_user_reply_11")).toBe(true);
    expect(tracker.stage("int_stream_1", 0)).toBe("interlocutor_grounded");

    // Boundary 1: silenced freezes spoken offset at 4 chars ("第二段话"), does not settle yet
    expect(
      tracker.receive({
        intent_id: "int_stream_1",
        chunk_seq: 1,
        status: "playing",
        interruption_boundary: "silenced",
        spoken_char_offset: 4,
        interrupted_by_event_id: "evt_barge_in"
      })
    ).toBeUndefined();

    // Late in-flight progress after silenced must NOT advance presented offset past 4
    const settled = tracker.receive({
      intent_id: "int_stream_1",
      chunk_seq: 1,
      status: "interrupted",
      interruption_boundary: "done",
      spoken_char_offset: 9
    });
    expect(settled).toEqual({
      intent_id: "int_stream_1",
      chunk_seq: 1,
      spoken_char_offset: 4,
      unsaid_remainder: "说到一半被打断了",
      interrupted_by_event_id: "evt_barge_in"
    });
  });

  it("splits inline <|TAG:value|> markers across arbitrary stream boundaries and segments low-latency TTS sentences", () => {
    const splitter = new StreamingMarkerSplitter();
    const parsed = [
      ...["你好<|GES", "TURE:nod|>今天", "我们先检<|DELAY:0.5|>查构建。未闭合<|BROK"].flatMap((part) => splitter.push(part)),
      ...splitter.flush()
    ];
    const literals = parsed.filter((s) => s.kind === "literal").map((s) => s.text).join("");
    const markers = parsed.filter((s) => s.kind === "marker").map((s) => ({ tag: s.tag, value: s.value }));

    expect(literals).toBe("你好今天我们先检查构建。未闭合<|BROK");
    expect(markers).toEqual([
      { tag: "GESTURE", value: "nod" },
      { tag: "DELAY", value: "0.5" }
    ]);

    const segmenter = new SentenceChunkSegmenter(4);
    const sentences = [
      ...segmenter.push("好的，没问题。现在开始构建"),
      ...segmenter.push("并运行全部单元测试！最后收尾"),
      ...segmenter.flush()
    ];
    expect(sentences).toEqual(["好的，没问题。", "现在开始构建并运行全部单元测试！", "最后收尾"]);

    const expr = new ExpressionCore();
    expr.mountChannel(
      HandshakeManifestSchema.parse({
        protocol_version: "0.1.0",
        channel_id: "channel.voice",
        channel_kind: "hardware_iot",
        display_name: "Voice Stage",
        venue_type: "private_1on1",
        current_audience: { scope: "only_owner", member_count: 1 },
        latency_budget_ms: 150,
        capabilities: {
          supports_card_assets: false,
          sensors: ["audio_transcript"],
          actuators: [],
          supported_extensions: []
        },
        auth_token: "tok"
      })
    );

    const emittedSeqs: number[] = [];
    const session = expr.createStreamingSession({
      intentId: "int_live_stream",
      correlationEventId: "evt_corr_1",
      audienceScope: "only_owner",
      preferredChannelId: "channel.voice",
      minClauseChars: 4,
      onChunkDispatched: (_dispatch, seq) => emittedSeqs.push(seq)
    });
    session.pushDelta("<|ACT:nod|>第一句已经准备好。第二句正在生成");
    expect(emittedSeqs).toEqual([0]);
    expect(expr.grounding.stage("int_live_stream", 0)).toBe("generated_unpresented");

    const done = session.finish();
    expect(done.strippedMarkers).toEqual([{ tag: "ACT", value: "nod" }]);
    expect(done.cleanUtterance).toBe("第一句已经准备好。第二句正在生成");
    expect(done.dispatches).toHaveLength(2);
    expect(done.dispatches[1]?.status === "dispatched" && done.dispatches[1].envelope.is_final).toBe(true);
  });
});
