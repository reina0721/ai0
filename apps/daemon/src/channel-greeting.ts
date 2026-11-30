import { createHash } from "node:crypto";
import { readConsoleStudioConfig } from "@kernelbrand/storage";
import type { ChannelGreetingOptions } from "@kernelbrand/protocol";

export function readChannelGreetings(instanceDir: string): ChannelGreetingOptions | undefined {
  const card = readConsoleStudioConfig(instanceDir).agentStudio.currentCharacterCard;
  if (!card) return;
  const options = [card.data.first_mes, ...card.data.alternate_greetings]
    .map((text, index) => ({ index, text: text.trim() }))
    .filter(option => Boolean(option.text));
  if (!options.length) return;
  return {
    revision: createHash("sha256").update(JSON.stringify(options)).digest("hex"),
    options
  };
}
