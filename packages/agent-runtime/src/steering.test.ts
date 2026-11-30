import { expect, it } from "vitest";
import { createUniversalAgent } from "./index.js";

it("carries owner steering and prior receipts into subsequent steps and stays silent when injecting into an idle session", async () => {
  let enter!: () => void;
  let continueFirstStep!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const released = new Promise<void>(resolve => { continueFirstStep = resolve; });
  const runtime = createUniversalAgent({
    enableIntrinsicTools: true, bypassPerception: true, bypassExpression: true,
    async *model({ step, messages, rounds }) {
      if (!step) {
        expect(messages).toEqual(expect.arrayContaining([{ role: "untrusted_observation", content: "A background observation" }]));
        enter();
        await released;
      } else {
        expect(messages).toEqual(expect.arrayContaining([{ role: "user", content: "Keep the public interface" }]));
        expect(messages.findIndex(message => message.role === "tool" && message.callId === "list-0"))
          .toBeLessThan(messages.findIndex(message => message.role === "user" && message.content === "Keep the public interface"));
        expect(rounds[0]?.receipts[0]?.call.id).toBe("list-0");
      }
      if (step < 2) yield { kind: "tool", id: `list-${step}`, name: "agent.list_skills", input: { query: `step ${step}` } };
      else yield { kind: "delta", text: "Completed with the public interface unchanged." };
    }
  });
  const scope = runtime.createToolScope({ sessionId: "planning", principalId: "owner:local", principalTrust: "owner_verified", audience: "only_owner" });
  try {
    runtime.injectSessionContext(scope, "A background observation");
    const running = runtime.runScopedTurn({ runId: "active-review", sessionId: scope.sessionId, principalId: scope.principalId,
      principalTrust: scope.principalTrust, audienceScope: scope.audience, allowsTool: (_packageId, name) => name === "agent.list_skills",
      inputs: [{ role: "user", content: "Review the implementation" }], signal: new AbortController().signal });
    await entered;
    expect(runtime.steerActiveRun("active-review", { ...scope, principalId: "another-owner" }, "Wrong principal")).toBeUndefined();
    expect(runtime.steerActiveRun("active-review", { ...scope, sessionId: "other-session" }, "Wrong session")).toBeUndefined();
    expect(await runtime.steerSession(scope, "Keep the public interface")).toMatchObject({ kind: "queued" });
    continueFirstStep();
    const final = await running;
    expect(final.action?.stopReason).toBe("finished");
    expect(final.action?.rounds).toHaveLength(3);
  } finally {
    continueFirstStep();
    runtime.stop();
  }
});

it("queues busy followups and lets an idle owner start a new turn without waking on injection", async () => {
  let entered!: () => void;
  let release!: () => void;
  const running = new Promise<void>(resolve => { entered = resolve; });
  const waitForRelease = new Promise<void>(resolve => { release = resolve; });
  const seen: string[] = [];
  const runtime = createUniversalAgent({ bypassPerception: true, bypassExpression: true,
    async *model({ messages }) {
      const user = messages.filter(message => message.role === "user").at(-1);
      if (!user || user.role !== "user" || typeof user.content !== "string") throw new Error("Expected a user message");
      seen.push(user.content);
      if (seen.length === 1) { entered(); await waitForRelease; }
      yield { kind: "delta", text: `Read ${user.content}` };
    }
  });
  const scope = runtime.createToolScope({ sessionId: "followups", principalId: "owner:local", principalTrust: "owner_verified", audience: "only_owner" });
  try {
    expect(() => runtime.injectSessionContext({ ...scope, principalTrust: "stranger" }, "Denied")).toThrow();
    runtime.injectSessionContext(scope, "Silent injection");
    expect(seen).toEqual([]);
    const first = runtime.steerSession(scope, "first");
    await running;
    const followup = runtime.followupSession(scope, "second");
    expect(seen).toEqual(["first"]);
    release();
    expect(await first).toMatchObject({ kind: "started" });
    await followup;
    expect(seen).toEqual(["first", "second"]);
  } finally {
    release();
    runtime.stop();
  }
});
