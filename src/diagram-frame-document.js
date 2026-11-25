"use strict";

const crypto = require("node:crypto");

// Only the gateway's own renderer is embedded here; cloud SVG arrives separately
// through postMessage and is sanitized inside the opaque-origin frame.
function diagramFrameDocument(template, stylesheet, renderer) {
  // HTML parsing normalizes line endings before CSP hashes are checked.
  const script = renderer.replace(/\r\n?/g, "\n").replace(/<\/script/gi, "<\\/script");
  const style = stylesheet.replace(/<\/style/gi, "<\\/style");
  const hash = crypto.createHash("sha256").update(script).digest("base64");
  const policy = `default-src 'none'; script-src 'sha256-${hash}'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'`;
  const html = template
    .replace(/<meta http-equiv="Content-Security-Policy" content="[^"]*">/, () => `<meta http-equiv="Content-Security-Policy" content="${policy}">`)
    .replace('<link rel="stylesheet" href="diagram-frame.css">', () => `<style>${style}</style>`)
    .replace('<script src="diagram-frame.js" defer></script>', '')
    // Inline scripts ignore defer. Move the renderer after #canvas, including
    // when serving an older build with the external script in its head.
    .replace('</body>', () => `<script>${script}</script></body>`);
  return { html, policy: `${policy}; frame-ancestors 'self'; sandbox allow-scripts` };
}

module.exports = { diagramFrameDocument };
