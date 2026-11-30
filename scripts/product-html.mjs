export function escapeHtml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export function brandConsoleHtml(html, name) {
  const escaped = escapeHtml(name);
  return html
    .replace(/<meta name="application-name" content="[^"]*"\s*\/?>/u,
      () => `<meta name="application-name" content="${escaped}" />`)
    .replace(/<title>[^<]*<\/title>/u, () => `<title>${escaped} · 控制台</title>`);
}
