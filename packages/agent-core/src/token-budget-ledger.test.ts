import { expect, it } from "vitest";
import { resumeKernelAgentTurn, runKernelAgentTurn, toolLoopDriver } from "./kernel/turn-runtime.js";
import { RunTokenLedger } from "./kernel/token-usage.js";

it("adds only measured usage, includes nested work exactly once and stops before dispatch on a breached step", async () => {
  const ledger = new RunTokenLedger(17);
  const child = ledger.fork();
  const usage = { inputTokens: 5, outputTokens: 2, totalTokens: 7, cachedInputTokens: 3, reasoningTokens: 1 };
  child.record({ stepId: "child/0", usage });
  child.record({ stepId: "child/0", usage });
  let executions = 0;
  const result = await runKernelAgentTurn({
    usageLedger: ledger,
    inputs: [{ role: "user", content: "do work" }],
    signal: new AbortController().signal,
    driver: toolLoopDriver,
    model: async function* (req) {
      yield { kind: "tool", id: "call" + req.step, name: "work", input: {} };
      yield { kind: "finish", usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6, cachedInputTokens: 1 } };
    },
    executeTool: async () => {
      executions++;
      return { status: "verified", value: true };
    }
  });
  expect(executions).toBe(1);
  expect(result.stopReason).toBe("budget_exceeded");
  expect(result.steps.map((s) => s.usage?.totalTokens)).toEqual([6, 6]);
  expect(result.usage).toEqual({
    inputTokens: 13,
    outputTokens: 6,
    totalTokens: 19,
    cachedInputTokens: 5,
    reasoningTokens: 1
  });
  expect(child.total()).toEqual(usage);
});
it("keeps the original budget and billed step when an approved run resumes", async () => {
  const usage = { inputTokens: 4, outputTokens: 2, totalTokens: 6 };
  const firstCall = { kind:"tool" as const, id:"a", name:"write", input:{} };
  let calls=0;
  const result=await resumeKernelAgentTurn({
    checkpointId:"cp", runId:"r", step:0, inputs:[{role:"user",content:"work"}],
    rounds:[], projectedRounds:[], partialStepText:"", completedReceiptsInStep:[],
    blockedCall:firstCall, remainingCallsInStep:[], reason:"approval", maxRunTokens:10, usageEntries:[{stepId:"r/0",usage}]
  }, {action:"approve"}, {
    maxRunTokens:50, signal:new AbortController().signal,driver:toolLoopDriver,
    model:async function*(){yield {kind:"tool",id:"b",name:"write",input:{}};yield {kind:"finish",usage};},
    executeTool:async()=>{calls++;return {status:"verified",value:"done"};}
  });
  expect(result.stopReason).toBe("budget_exceeded");
  expect(result.usage?.totalTokens).toBe(12);
  expect(calls).toBe(1);
});

it("stops metered runs when a provider omits usage without fabricating counters", async () => {
  const result = await runKernelAgentTurn({
    maxRunTokens: 100,
    inputs: [],
    signal: new AbortController().signal,
    model: async function* () {
      yield { kind: "finish" };
    }
  });
  expect(result).toMatchObject({ stopReason: "budget_exceeded", unmeteredSteps: 1 });
  expect(result.usage).toBeUndefined();
});
