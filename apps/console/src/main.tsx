import "./design-system/tokens/console-theme.css";
import "./design-system/primitives/controls.css";
import "./design-system/domain-surfaces.css";
import "./console-layout.css";
import "./pages/workspaces.css";

import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter } from "react-router";
import { RouterProvider } from "react-router/dom";

import { ConsoleApp } from "./app-shell.js";
import { ConsoleProvider } from "./context/ConsoleContext.js";

function ConnectedConsole() {
  const [name, setName] = useState(() => document.querySelector<HTMLMetaElement>('meta[name="application-name"]')?.content);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/public/v1/brand", { signal: controller.signal, cache: "no-store" })
      .then(async response => {
        if (!response.ok) return;
        const brand = await response.json() as { name?: unknown };
        if (!controller.signal.aborted && typeof brand.name === "string" && brand.name.trim()) {
          setName(brand.name);
          document.title = `${brand.name} · 控制台`;
        }
      })
      .catch(() => { /* The initial HTML already contains the build's public name. */ });
    return () => controller.abort();
  }, []);
  return <ConsoleProvider><ConsoleApp productName={name} /></ConsoleProvider>;
}

const rootEl = document.getElementById("root");
if (rootEl) {
  const router = createBrowserRouter([{
    path: "*",
    element: <ConnectedConsole />
  }]);
  createRoot(rootEl).render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>
  );
}
