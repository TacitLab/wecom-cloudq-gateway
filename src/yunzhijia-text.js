"use strict";

const { marked } = require("marked");

// The robot webhook documented by kingdee/openclaw-yzj sends msgtype=2 text.
// Render Markdown tokens directly to text, never to HTML or executable markup.
function inline(tokens = []) {
  return tokens.map(token => {
    switch (token.type) {
      case "strong": case "em": case "del": return inline(token.tokens);
      case "link": {
        const label = inline(token.tokens), href = token.href || "";
        return label === href ? href : `${label}（${href}）`;
      }
      case "image": return `图片：${token.text || "图片"}（${token.href}）`;
      case "br": return "\n";
      case "html": return /^<br\s*\/?\s*>$/i.test(token.raw) ? "\n" : token.raw;
      case "text": return token.tokens ? inline(token.tokens) : token.text.replace(/^(\s*)\*\*([^*\n]*\S)[ \t]+\*\*([ \t]*)$/gm, "$1$2$3");
      default: return token.tokens ? inline(token.tokens) : token.text ?? token.raw ?? "";
    }
  }).join("");
}

function blocks(tokens) {
  return tokens.map(token => {
    switch (token.type) {
      case "space": case "checkbox": return "";
      case "heading": return `【${inline(token.tokens)}】`;
      case "paragraph": case "text": return inline(token.tokens || [token]);
      case "code": return `代码${token.lang ? `（${token.lang}）` : ""}：\n${token.text}`;
      case "blockquote": return blocks(token.tokens).split("\n").map(line => line ? `│ ${line}` : "│").join("\n");
      case "list": return token.items.map((item, index) => {
        const marker = item.task ? (item.checked ? "☑" : "☐") : token.ordered ? `${Number(token.start) + index}.` : "•";
        return `${marker} ${blocks(item.tokens).replace(/\n/g, "\n  ")}`;
      }).join("\n");
      case "table": {
        const headers = token.header.map(cell => inline(cell.tokens));
        return token.rows.map(row => row.map((cell, index) => `${headers[index] || `列 ${index + 1}`}：${inline(cell.tokens)}`).join("；")).join("\n") || headers.join(" / ");
      }
      case "hr": return "────────";
      default: return token.text ?? token.raw ?? "";
    }
  }).filter(Boolean).join("\n\n");
}

function markdownToText(source) {
  return blocks(marked.lexer(String(source), { gfm: true }));
}

function splitText(content, maxBytes = 4000) {
  const chunks = [];
  let current = "", size = 0;
  for (const char of String(content)) {
    const bytes = Buffer.byteLength(char);
    if (size + bytes > maxBytes && current) { chunks.push(current); current = ""; size = 0; }
    current += char; size += bytes;
  }
  if (current) chunks.push(current);
  return chunks;
}

// Hold the unfinished last Markdown block so partial **, links, tables and
// fenced code are not sent as broken syntax. Completed blocks leave immediately.
function completePrefix(source, finish) {
  if (finish) return source.length;
  const tokens = marked.lexer(source, { gfm: true });
  let end = 0, last;
  for (const token of tokens) {
    if (token.type !== "space") last = { token, start: end };
    end += token.raw.length;
  }
  if (!last) return source.length;
  const { token, start } = last;
  const closedFence = token.type === "code" && /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*\n {0,3}\1\s*$/.test(token.raw);
  const closedBlock = /\n[ \t]*\n$/.test(source) && !["code", "html"].includes(token.type);
  return closedFence || closedBlock ? source.length : start;
}

class IncrementalTextReply {
  constructor() { this.source = ""; this.offset = 0; this.pending = null; this.finished = false; this.streamed = false; this.chain = Promise.resolve(); }

  update(content, finish, send) {
    // Serialize snapshots and final/cancellation messages for the same task.
    const operation = this.chain.then(() => this.flush(String(content).replace(/\r\n?/g, "\n"), finish, send));
    this.chain = operation.catch(() => {});
    return operation;
  }

  async flush(source, finish, send) {
    if (this.finished) return false;
    // A failure or /stop replaces the answer with a status message. Discard
    // unsent content from the earlier snapshot before sending that status.
    if (!source.startsWith(this.source.slice(0, this.offset)) || (this.pending && !source.startsWith(this.source))) {
      this.offset = 0; this.pending = null;
    }
    this.source = source;
    let sent = false;
    while (true) {
      if (!this.pending) {
        const remaining = source.slice(this.offset), length = completePrefix(remaining, finish);
        if (!length) break;
        this.pending = { end: this.offset + length, chunks: splitText(markdownToText(remaining.slice(0, length))), index: 0 };
      }
      while (this.pending.index < this.pending.chunks.length) {
        await send(this.pending.chunks[this.pending.index]);
        this.pending.index++; sent = true;
      }
      this.offset = this.pending.end; this.pending = null;
      if (this.offset >= source.length) break;
    }
    if (finish) {
      if (!sent && this.streamed) await send("✅ 本次回复完成。");
      this.finished = true;
      // Retain only the completion marker for deduplication, not conversation text.
      this.source = ""; this.offset = 0; this.pending = null;
    } else if (sent) this.streamed = true;
    return sent;
  }
}

module.exports = { IncrementalTextReply, markdownToText, splitText };
