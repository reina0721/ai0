import { expect, it } from "vitest";
import { htmlToMarkdown } from "./html-to-markdown.js";

it("selects the heading subtree and preserves code, tables and resolved links", () => {
  const out = htmlToMarkdown(
    '<nav>Menu</nav><h1>Main</h1><h2 id="api">Usage</h2><pre><code class="language-ts">const x = 2;\n  f(x)</code></pre><h3>Params</h3><table><tr><th>Key</th></tr><tr><td>a|b</td></tr></table><a href="../lib">Library</a><a href="../lib">again</a><footer>noise</footer><h2>Other</h2>tail',
    "https://docs.example/a/index",
    "api"
  );
  expect(out.sectionFound).toBe(true);
  expect(out.content).toContain("## Usage");
  expect(out.content).toContain("```ts\nconst x = 2;\n  f(x)\n```");
  expect(out.content).toContain("| Key |\n| --- |\n| a\\|b |");
  expect(out.links).toEqual([{ url: "https://docs.example/lib", text: "Library" }]);
  expect(out.content).not.toMatch(/Menu|noise|Other|tail/u);
  expect(htmlToMarkdown("<h1>Hello</h1>", undefined, "absent")).toEqual({
    content: "",
    links: [],
    sectionFound: false
  });
});

it("retains labels for overlong relative URLs and bounds repeated expansion and serialized links", () => {
  const origin = "https://docs.example/";
  const veryLongBase = origin + "a".repeat(3_000) + "/index";
  const rejected = htmlToMarkdown('<a href="#part">Keep label</a><a href="/quick">Quick start</a>', veryLongBase);
  expect(rejected).toMatchObject({
    content: "Keep label[Quick start](<https://docs.example/quick>)",
    links: [{ text: "Quick start", url: "https://docs.example/quick" }],
    truncated: true
  });
  const longBase = origin + "a".repeat(1_700) + "/index";
  const html = Array.from({ length: 100 }, (_, i) => `<a href="#${i}">label-${i}</a>`).join(" ");
  const rendered = htmlToMarkdown(html, longBase);
  const urls = rendered.content.match(/\(<[^>]+>\)/gu) ?? [];
  expect(urls.length).toBeGreaterThan(5);
  expect(urls.reduce((bytes, url) => bytes + Buffer.byteLength(url), 0)).toBeLessThanOrEqual(65_536);
  expect(rendered.links.length).toBeLessThan(urls.length);
  expect(Buffer.byteLength(JSON.stringify(rendered.links))).toBeLessThanOrEqual(16_384);
  expect(rendered.content).toContain("label-99");
  expect(rendered.truncated).toBe(true);
});
