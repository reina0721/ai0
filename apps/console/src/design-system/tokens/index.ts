export * from "./icons.js";

export const CONSOLE_ACCENT_THEMES = [
  "sakura-pink",
  "astral-blue",
  "cyber-emerald"
] as const;

export type ConsoleAccentTheme = (typeof CONSOLE_ACCENT_THEMES)[number];

export const SOUVEREIGNTY_LOCKED_COLORS = Object.freeze({
  liveEmerald: "#10B981",
  sandboxAmber: "#F59E0B",
  sandboxViolet: "#8B5CF6"
} as const);
