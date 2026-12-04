"use strict";

const { db } = require('./database');
const tasks = require('./scheduled-tasks');
const registry = require('./registry');
const notifier = require('./notifier');
const { adapterFor } = require('./worker');
const { finalizeAgentText } = require('./agent');
const { splitUtf8 } = require('./alert-worker');
const { markdownToText } = require('./yunzhijia-text');
const { credentialRedactor } = require('./alert-credentials');

let active, timer;
function redactor(pair) {
  const runtime = pair.agent.runtimeCredentialId ? registry.getTencentCredential(pair.agent.runtimeCredentialId, { secrets: true }) : null;
  return credentialRedactor(pair.agent, runtime, { secretKey: pair.bot.secret }, { secretKey: pair.bot.sendMsgUrl },
    { secretKey: pair.bot.sendMsgUrl ? new URL(pair.bot.sendMsgUrl).searchParams.get('yzjtoken') : null });
}
async function processPending(options = {}) {
  while (true) {
    let row = db().prepare("SELECT * FROM scheduled_runs WHERE status IN ('queued','delivery_pending') AND next_attempt_at<=? ORDER BY created_at,rowid LIMIT 1").get(Date.now());
    if (!row) return;
    const context = tasks.current(row);
    if (!context) continue;
    const { task, pair, target } = context, cloud = pair.bot.platform === 'yunzhijia', redact = redactor(pair);
    try {
      if (row.status === 'queued') {
        const claimed = db().prepare("UPDATE scheduled_runs SET status='running',started_at=? WHERE id=? AND status='queued'").run(Date.now(), row.id);
        if (!claimed.changes) continue;
        const adapter = options.adapter || adapterFor(pair.agent);
        const conversation = await adapter.createConversation(`scheduled:${task.id}:${row.id}`);
        let answer = '';
        const prompt = task.prompt + (cloud ? '\n\n[交付渠道：云之家文本消息。请在回复正文中提供完整结果，以清晰段落和列表呈现。此渠道不支持文件附件，不输出 HTML 源码或仅返回文件路径，不要声称已发送附件。]' : '');
        const result = await adapter.sendMessage(conversation, prompt, delta => { answer += delta; }, { showThinking: false, htmlAttachments: !cloud });
        if (result?.stopReason && result.stopReason !== 'end_turn') throw new Error(`Agent 未正常完成：${result.stopReason}`);
        if (!tasks.current(row)) continue;
        const warnings = result?.warnings || [];
        answer = redact(finalizeAgentText([answer || 'Agent 未返回文本结果。', ...warnings].join('\n\n')));
        const message = `### 定时任务 · ${task.name}\n\n${answer}`;
        const parts = splitUtf8(cloud ? markdownToText(message) : message);
        const attachments = !cloud && result?.stopReason === 'end_turn' ? result.attachments || [] : [];
        db().exec('BEGIN IMMEDIATE');
        try {
          attachments.forEach((file, index) => db().prepare('INSERT INTO scheduled_run_attachments(run_id,ordinal,filename,content) VALUES(?,?,?,?)')
            .run(row.id, index, redact(file.filename), Buffer.from(redact(file.buffer.toString('utf8')))));
          db().prepare("UPDATE scheduled_runs SET status='delivery_pending',answer=?,session_id=?,messages_json=?,result_error=?,error=NULL WHERE id=?")
            .run(answer, conversation.sessionId, JSON.stringify(parts), redact(warnings.join('\n')), row.id);
          db().exec('COMMIT');
        } catch (error) { db().exec('ROLLBACK'); throw error; }
        row = tasks.run(row.id);
      }
      const parts = JSON.parse(row.messages_json);
      for (let i = row.parts_sent; i < parts.length; i++) {
        if (!tasks.current(row)) break;
        await (options.sendMessage || notifier.sendMessage)(target.botConfigId, target.chatId, parts[i], { plainText: cloud });
        db().prepare('UPDATE scheduled_runs SET parts_sent=? WHERE id=?').run(i + 1, row.id);
      }
      if (!tasks.current(row)) continue;
      const files = db().prepare('SELECT * FROM scheduled_run_attachments WHERE run_id=? AND sent_at IS NULL ORDER BY ordinal').all(row.id);
      for (const file of files) {
        if (!tasks.current(row)) break;
        await (options.sendHtmlAttachment || notifier.sendHtmlAttachment)(target.botConfigId, target.chatId, { filename: file.filename, buffer: Buffer.from(file.content) });
        db().prepare('UPDATE scheduled_run_attachments SET sent_at=? WHERE run_id=? AND ordinal=?').run(Date.now(), row.id, file.ordinal);
      }
      if (tasks.current(row)) db().prepare("UPDATE scheduled_runs SET status=?,completed_at=?,error=? WHERE id=?")
        .run(row.result_error ? 'failed' : 'completed', Date.now(), row.result_error || null, row.id);
    } catch (error) {
      if (!tasks.current(row)) continue;
      const attempts = row.attempts + 1, retry = row.status === 'delivery_pending' && attempts < 5;
      db().prepare('UPDATE scheduled_runs SET status=?,attempts=?,next_attempt_at=?,completed_at=?,error=? WHERE id=?')
        .run(retry ? 'delivery_pending' : 'failed', attempts, retry ? Date.now() + Math.min(600000, 15000 * 2 ** (attempts - 1)) : 0,
          retry ? null : Date.now(), redact(error.message || error).slice(0, 1500), row.id);
    }
  }
}
function schedule() {
  if (!active) active = processPending().catch(error => console.error('scheduled_worker_failed', { message: error.message }))
    .finally(() => { active = undefined; });
  return active;
}
function tick() {
  try { tasks.enqueueDue(); schedule(); } catch (error) { console.error('scheduled_tick_failed', { message: error.message }); }
}
function start() { if (timer) return; tick(); timer = setInterval(tick, 15000); timer.unref?.(); }
function stop() { clearInterval(timer); timer = undefined; }
async function drain() { if (active) await active; }
module.exports = { processPending, schedule, start, stop, drain };
