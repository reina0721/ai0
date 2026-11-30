import { AgentUserQuestionsSchema, type AgentToolDefinition } from "@kernelbrand/protocol";

export const askUserTool: AgentToolDefinition = {
  name: "agent.ask_user",
  description: "Pause while the owner answers one to three questions or reviews a plan. Use stable IDs for questions and options. For a plan review provide the plan in detail and reference one offered option with approveOptionId.",
  capabilityRisk: "read_only_safe",
  concurrencySafe: false,
  inputSchema: {
    jsonSchema: {
      type: "object", required: ["questions"], additionalProperties: false,
      properties: {
        questions: {
          type: "array", minItems: 1, maxItems: 3, items: {
            type: "object", required: ["id", "question"], additionalProperties: false,
            properties: {
              id: { type: "string" }, question: { type: "string" }, header: { type: "string" },
              detail: { type: "string" }, multiSelect: { type: "boolean" },
              options: { type: "array", items: {
                type: "object", required: ["label"], additionalProperties: false,
                properties: { id: { type: "string" }, label: { type: "string" }, description: { type: "string" } }
              } },
              intent: { type: "object", required: ["kind"], additionalProperties: false,
                properties: { kind: { const: "plan_review" }, approveOptionId: { type: "string" }, approveOptionLabel: { type: "string" } },
                anyOf: [{ required: ["approveOptionId"] }, { required: ["approveOptionLabel"] }] }
            }
          }
        }
      }
    },
    parse(input) {
      if (typeof input !== "object" || input === null || !("questions" in input)) throw new TypeError("Questions are required");
      return { questions: AgentUserQuestionsSchema.parse(input.questions) };
    }
  },
  resultSchema: { jsonSchema: { type: "object" }, parse: value => value },
  execute: () => ({ status: "failed", error: "USER_QUESTION_REQUIRES_INTERACTIVE_TURN" }),
  project: value => value
};
