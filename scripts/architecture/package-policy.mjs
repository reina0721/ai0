export const HEADLESS_CORES = ["agent-core", "agent-runtime", "perception-core", "expression-core", "cognition-core", "extension-core"];
const CORE_PACKAGE_DEPENDENCIES = {
  protocol: [],
  "extension-core": ["protocol"],
  "agent-core": ["protocol", "extension-core"],
  "perception-core": ["protocol", "extension-core"],
  "expression-core": ["protocol", "extension-core"],
  storage: ["protocol", "character-card"],
  sdk: ["protocol", "extension-core", "character-card"],
  "cognition-core": ["protocol", "extension-core", "agent-core"],
  "agent-runtime": ["protocol", "extension-core", "agent-core", "perception-core", "cognition-core", "expression-core"],
  gateway: ["protocol", "extension-core", "perception-core", "cognition-core", "expression-core", "storage"]
};
export const SHARED_LIBRARY_DEPENDENCIES = {
  "character-card": ["protocol"],
  "model-providers": []
};
export const INTERNAL_ALLOWLIST = { ...CORE_PACKAGE_DEPENDENCIES, ...SHARED_LIBRARY_DEPENDENCIES };
export const PLUGIN_ALLOWED_INTERNAL_DEPENDENCIES = new Set(["@kernelbrand/protocol", "@kernelbrand/sdk"]);
export const AGENT_DOMAIN_TERMS = /D2_HOMEOSTASIS_AFFECT|SoulArchive|Lorebook|blush_level|user_eyes|local-persona-synthesizer/u;
export const HOST_CONSOLE_FORBIDDEN_PLUGIN_DEPS = [
  "@assistant-ui/react",
  "streamdown",
  "@streamdown/",
  "eventsource-parser",
];
export const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
];
export const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
export const WALK_IGNORED_DIRECTORIES = new Set([
  ".git",
  ".pnpm-store",
  ".turbo",
  ".vite",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "out",
]);
export const DESIGN_SYSTEM_DIRECTORIES = [
  "tokens",
  "primitives",
  "shell",
  "domain-visualizers",
  "composites",
];

// Headless core code must stay independent of UI runtimes, browser/desktop renderers,
// chat-platform SDKs, and Live2D/rendering SDKs. Prefix entries ending in "/"
// intentionally cover their entire package namespace.
export const HEADLESS_FORBIDDEN_DEPENDENCIES = [
  "react",
  "react-dom",
  "next",
  "preact",
  "solid-js",
  "vue",
  "nuxt",
  "svelte",
  "sveltekit",
  "electron",
  "discord.js",
  "pixi.js",
  "three",
  "@angular/",
  "@discordjs/",
  "@live2d/",
  "@pixi/",
  "@sveltejs/",
  "live2d",
];
