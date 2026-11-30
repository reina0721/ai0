import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Three independently discovered packages, built outside the application tree.
export function createCompositionFixtures(scratch) {
  const root = join(scratch, "plugins");
  function install(id, widget, source) {
    const dir = join(root, id);
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "kernelbrand.extension.json"), JSON.stringify({
      manifest_version: "2.0.0", extension_id: id, display_name: id, version: "1.0.0", author: "test",
      carrier_kind: "native_code_plugin", facets: [widget === "page" ? "console.surface" : "console.ui_slot"],
      permissions: { read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false }, console_contributions: widget === "page"
        ? { pages: [{ path: "/community/conversation", navigation: true, title: "社区会话", entry_module: "./dist/index.mjs" }] }
        : { modules: ["./dist/index.mjs"] }
    }));
    writeFileSync(join(dir, "dist/index.mjs"), source);
  }
  const contracts = `
    const nodes = (owner, name) => ({ owner, name, version: 1, parse(node) {
      if (!(node instanceof HTMLElement)) throw new TypeError("HTMLElement required");
      return node;
    } });
    const composer = nodes("community.page", "composer");
    const menu = nodes("community.button", "menu");
    const append = parent => child => { parent.appendChild(child); return () => child.remove(); };
  `;
  install("community.page", "page", contracts + `
    export function mountPage(container, host) {
      if (host.channel || "authToken" in host.getState()) throw new Error("Unexpected channel grant on a generic page");
      const form = document.createElement("form");
      form.append(document.createElement("input"));
      container.append(form);
      const dispose = host.contributions.define(composer, append(form));
      return () => { dispose(); form.remove(); };
    }
  `);
  install("community.button", "contribution_module", contracts + `
    export function activate(scope) {
      scope.contribute({ owner: "kernelbrand.console", name: "navigation", version: 1 }, {
        id: "community.page.open", label: "社区会话", path: "/community/conversation"
      });
      const container = document.createElement("div");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = "附件操作";
      const list = document.createElement("div");
      list.hidden = true;
      container.append(button, list);
      scope.contribute(composer, container, child => {
        child.define(menu, append(list));
        child.effect(() => {
          const toggle = () => { list.hidden = !list.hidden; };
          button.addEventListener("click", toggle);
          return () => button.removeEventListener("click", toggle);
        });
      });
    }
  `);
  install("community.item", "contribution_module", contracts + `
    export function activate(scope) {
      const item = document.createElement("button");
      item.type = "button";
      item.textContent = "选择附件";
      scope.contribute(menu, item);
    }
  `);
  install("community.webchat-tools", "contribution_module", `
    export function activate(scope) {
      const point = { owner: "builtin.webchat", name: "composer.actions", version: 1 };
      scope.contribute(point, { label: "扩展工具", run() { document.dispatchEvent(new Event("webchat-tools:open")); } }, child => {
        child.effect(() => {
          const panel = document.createElement("div");
          panel.setAttribute("role", "status");
          const open = () => { panel.textContent = "工具已打开"; document.body.append(panel); };
          document.addEventListener("webchat-tools:open", open);
          return () => { document.removeEventListener("webchat-tools:open", open); panel.remove(); };
        });
      });
    }
  `);
  installMailboxModel(root);
  installChannelFixtures(root);
  return root;
}

function installChannelFixtures(root) {
  const sdk = new URL("../../../packages/sdk/src/index.ts", import.meta.url).href;
  for (const channel of [{ id: "fixture.channel-provider", implemented: true }, { id: "fixture.channel-declaration", implemented: false }]) {
    const manifest = {
      manifest_version: "2.0.0", extension_id: channel.id, display_name: channel.id, version: "1.0.0",
      author: "test", carrier_kind: "native_code_plugin", default_enabled: false, facets: ["channel.bridge"],
      permissions: { read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false },
      ...(channel.implemented ? { entry: "./dist/bridge.mjs" } : {})
    };
    const directory = join(root, channel.id);
    mkdirSync(join(directory, "dist"), { recursive: true });
    writeFileSync(join(directory, "kernelbrand.extension.json"), JSON.stringify(manifest));
    if (channel.implemented) writeFileSync(join(directory, "dist", "bridge.mjs"), `
      import { channelBridgeFacet } from ${JSON.stringify(sdk)};
      export default {
        manifest: ${JSON.stringify(manifest)},
        activate(scope) {
          scope.contributeFacet(channelBridgeFacet, { channel_id: "fixture.registered-channel" });
        }
      };
    `);
  }
}

function installMailboxModel(root) {
  const manifest = {
    manifest_version: "2.0.0", extension_id: "fixture.console-mailbox", display_name: "Mailbox test model",
    version: "1.0.0", author: "test", carrier_kind: "native_code_plugin", default_enabled: true,
    entry: "./dist/index.mjs", facets: ["agent.model_adapter"],
    permissions: { read_blackboard_domains: [], propose_mutation_domains: [], max_audience_scope: "only_owner", network_access: false }
  };
  const directory = join(root, manifest.extension_id);
  mkdirSync(join(directory, "dist"), { recursive: true });
  writeFileSync(join(directory, "kernelbrand.extension.json"), JSON.stringify(manifest));
  const core = new URL("../../../packages/agent-core/src/index.ts", import.meta.url).href;
  writeFileSync(join(directory, "dist", "index.mjs"), `
    import { agentModelAdapterFacet } from ${JSON.stringify(core)};
    export default {
      manifest: ${JSON.stringify(manifest)},
      activate(scope) {
        const held = new Map();
        scope.onDispose(() => { for (const release of held.values()) release(); });
        scope.contributeFacet(agentModelAdapterFacet, {
          capabilities: { tools: true, structuredOutput: false },
          async *model({ step, prompt }) {
            const [body] = prompt.users;
            if (!body) return;
            const { operation, fixture, subagentId } = JSON.parse(body);
            if (operation === "child") {
              if (step === 0) {
                await new Promise(resolve => held.set(fixture, resolve));
                held.delete(fixture);
                yield { kind: "tool", name: "fixture.next_step", id: "advance", input: {} };
              } else yield { kind: "delta", text: prompt.users.slice(1).join(" / ") };
            } else if (step === 0 && operation === "start") {
              yield { kind: "tool", name: "agent.spawn_background_subagent", id: "spawn",
                input: { task: JSON.stringify({ operation: "child", fixture }) } };
            } else if (step === 0 && operation === "send") {
              yield { kind: "tool", name: "agent.send_subagent_message", id: "send-first", input: { subagentId, message: "第一封" } };
              yield { kind: "tool", name: "agent.send_subagent_message", id: "send-next", input: { subagentId, message: "第二封" } };
            } else if (operation === "release") held.get(fixture)?.();
            yield { kind: "finish" };
          }
        });
      }
    };
  `);
}
