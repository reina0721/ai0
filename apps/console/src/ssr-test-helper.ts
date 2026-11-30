import { readFileSync } from "node:fs";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { loadProductConfig } from "../../../scripts/product-config.mjs";
import { brandConsoleHtml } from "../../../scripts/product-html.mjs";

import { renderConsoleApp, type ConsoleAppOptions } from "./app-shell.js";

export function loadConsoleThemeCss(): string {
  return [
    "./design-system/tokens/console-theme.css",
    "./design-system/primitives/controls.css",
    "./design-system/domain-surfaces.css",
    "./console-layout.css",
    "./pages/workspaces.css"
  ].map((path) => readFileSync(new URL(path, import.meta.url), "utf8")).join("\n");
}

export function renderToHtml(element: ReactElement): string {
  return renderToStaticMarkup(element);
}

export function renderConsoleDocumentHtml(options: ConsoleAppOptions = {}): string {
  const productName = options.productName ?? loadProductConfig().name;
  const markup = renderToStaticMarkup(renderConsoleApp({ ...options, productName }));
  return brandConsoleHtml(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><meta name="application-name" content="" /><title>控制台</title><style id="kernelbrand-console-theme-css">${loadConsoleThemeCss()}</style></head><body><div id="root">${markup}</div></body></html>`, productName);
}
