"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { markdownToText, IncrementalTextReply } = require("../src/yunzhijia-text");

test("renders headings, emphasis, quotes, links, nested lists and tables without Markdown scaffolding", () => {
  const text = markdownToText('# 查询与诊断\n\n**只读**，*说明* 与 ~~旧值~~\n\n> 请确认\n\n- 云资源\n  - 数据库\n- [x] 已检查\n\n[控制台](https://example.com/a_b?q=1)\n\n| 服务 | 状态 |\n| --- | --- |\n| **Redis** | 正常 |');
  assert.match(text, /【查询与诊断】/);
  assert.match(text, /只读，说明 与 旧值/);
  assert.match(text, /│ 请确认/);
  assert.match(text, /• 云资源\n\s+• 数据库/);
  assert.match(text, /☑ 已检查/);
  assert.match(text, /控制台（https:\/\/example.com\/a_b\?q=1）/);
  assert.match(text, /服务：Redis；状态：正常/);
  assert.doesNotMatch(text, /\*\*|~~|\| ---/);
});

test("preserves operators, identifiers, escaped literals and Markdown-looking code", () => {
  const source = '运行 `a_b ** 2`，保留 \\*字面符号\\*\n\n```python\na_b = 2 ** 3\nprint("**raw**")\n```';
  assert.equal(markdownToText(source), '运行 a_b ** 2，保留 *字面符号*\n\n代码（python）：\na_b = 2 ** 3\nprint("**raw**")');
  assert.equal(markdownToText('**查询与诊断（只读） **'), '查询与诊断（只读）');
});

test("delivers complete blocks before finish, holds unfinished fences and links, and never replays snapshots", async () => {
  const reply = new IncrementalTextReply(), messages = [], send = async text => messages.push(text);
  await reply.update('**正在查询**\n\n', false, send);
  assert.deepEqual(messages, ['正在查询']);
  await reply.update('**正在查询**\n\n[结果](https://exa', false, send);
  assert.equal(messages.length, 1);
  const linked = '**正在查询**\n\n[结果](https://example.com)\n\n';
  await reply.update(linked + '```js\nconst a = "**raw**";\n\n', false, send);
  assert.deepEqual(messages, ['正在查询', '结果（https://example.com）']);
  const full = linked + '```js\nconst a = "**raw**";\n\n```\n\n';
  await reply.update(full, false, send);
  await reply.update(full, false, send);
  await reply.update(full + '最终结论。', true, send);
  await reply.update(full + '最终结论。', true, send);
  assert.equal(messages.length, 4);
  assert.match(messages[2], /const a = "\*\*raw\*\*";/);
  assert.equal(messages[3], '最终结论。');
});

test("resumes failed delivery at the unsent chunk and serializes competing snapshots", async () => {
  const reply = new IncrementalTextReply(), messages = [];
  const content = '内容🙂'.repeat(2500);
  let fail = true;
  const send = async text => {
    if (messages.length === 1 && fail) { fail = false; throw new Error('offline'); }
    messages.push(text);
  };
  await assert.rejects(reply.update(content, true, send), /offline/);
  await reply.update(content, true, send);
  assert.equal(messages.join(''), content);
  const second = new IncrementalTextReply(), ordered = [];
  await Promise.all([second.update('第一段\n\n', false, async text => ordered.push(text)),
    second.update('第一段\n\n第二段', true, async text => ordered.push(text))]);
  assert.deepEqual(ordered, ['第一段', '第二段']);
});

test("cancellation replaces buffered content and an already streamed final gets a completion marker", async () => {
  const reply = new IncrementalTextReply(), messages = [], send = async text => messages.push(text);
  await reply.update('公开进度\n\n尚未完成的尾段', false, send);
  await reply.update('⏹️ 当前任务已停止。', true, send);
  assert.deepEqual(messages, ['公开进度', '⏹️ 当前任务已停止。']);
  const second = new IncrementalTextReply();
  await second.update('回答\n\n', false, send);
  await second.update('回答\n\n', true, send);
  assert.equal(messages.at(-1), '✅ 本次回复完成。');
});
