import { isBuiltin } from "node:module";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const DAEMON_TARGET = process.env.AI0_DAEMON_URL ?? "http://127.0.0.1:4174";
const CONSOLE_PORT = Number(process.env.AI0_PORT ?? 4173);
const workspaceModule = /\/(?:packages|node_modules\/@ai0)\/([^/]+)\/(?:src|dist)\/(.+)/u;

function modelProvidersBrowserBoundary(): Plugin {
  return {
    name: "ai0-model-providers-browser-boundary",
    apply: "build",
    generateBundle() {
      const metadata: string[] = [];
      for (const id of this.getModuleIds()) {
        const file = id.replaceAll("\\", "/");
        if (/\/node_modules\/(?:ai\/|@ai-sdk\/)/u.test(file)) {
          this.error(`Console bundle loaded a model SDK: ${id}`);
        }
        const [, packageName, modulePath] = workspaceModule.exec(file) ?? [];
        if (packageName === "model-providers") {
          if (modulePath?.startsWith("metadata/")) metadata.push(id);
          else this.error(`Console bundle loaded a model transport module: ${id}`);
        }
      }

      const visited = new Set<string>();
      while (metadata.length > 0) {
        const id = metadata.pop()!;
        if (visited.has(id)) continue;
        visited.add(id);
        if (isBuiltin(id) || id.includes("__vite-browser-external")) {
          this.error(`Model metadata uses a Node module in the Console bundle: ${id}`);
        }
        const dependency = workspaceModule.exec(id.replaceAll("\\", "/"))?.[1];
        if (dependency && dependency !== "model-providers") {
          this.error(`Model metadata loads another workspace package in the Console bundle: ${id}`);
        }
        const module = this.getModuleInfo(id);
        if (module) metadata.push(...module.importedIds, ...module.dynamicallyImportedIds);
      }
    }
  };
}

export default defineConfig({
  plugins: [react(), modelProvidersBrowserBoundary()],
  optimizeDeps: { include: ["@xterm/xterm"] },
  resolve: {
    conditions: ["development"]
  },
  server: {
    host: "127.0.0.1",
    port: CONSOLE_PORT,
    strictPort: false,
    proxy: {
      "/api": {
        target: DAEMON_TARGET,
        changeOrigin: true
      },
      "/protocol": {
        target: DAEMON_TARGET,
        changeOrigin: true,
        ws: true
      },
      "/healthz": {
        target: DAEMON_TARGET,
        changeOrigin: true
      }
    }
  },
  build: {
    outDir: "dist/client",
    emptyOutDir: true
  }
});
