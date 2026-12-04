"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
process.env.ADMIN_PASSWORD = 'test-password';
process.env.SQLITE_PATH = ':memory:';
const { db, closeDatabase } = require('../src/database');
const registry = require('../src/registry');
const tasks = require('../src/scheduled-tasks');
const worker = require('../src/scheduled-worker');
const notifier = require('../src/notifier');
const { YunzhijiaClient, parseSendMsgUrl } = require('../src/yunzhijia');
const { fixedTarget } = require('../src/bot-target');
const { createServer } = require('../server');
const gateway = require('../src/gateway');
const alerts = require('../src/alert-store');
const duty = require('../src/architecture-duty-store');
const url = 'https://www.yunzhijia.com/robot/send?yzjtoken=scheduled-test-secret';
test.beforeEach(() => closeDatabase());
test.afterEach(() => closeDatabase());
function fixture(t, platform = 'yunzhijia') {
  const key = registry.saveWmaCredential({ name: 'WMA', secretId: 'AKID_scheduled', secretKey: 'scheduled-credential-secret' });
  const agent = registry.saveAgent({ name: 'Agent', agentId: 'agent', credentialConfigId: key.id });
  const bot = registry.saveBot({ name: 'Test Bot', platform, sendMsgUrl: url, botId: 'wecom-test', secret: 'bot-secret', agentConfigId: agent.id });
  const input = { name: '每日巡检', botConfigId: bot.id, prompt: '检查资源并总结', schedule: { kind: 'daily', time: '09:00' }, enabled: true };
  const task = tasks.save(input, undefined, Date.parse('2026-12-03T00:00:00Z'));
  const messages = [];
  const client = platform === 'yunzhijia' ? new YunzhijiaClient({ sendMsgUrl: url }, { fetch: async (_url, init) => {
    messages.push(JSON.parse(init.body)); return Response.json({ success: true });
  } }) : { isConnected: true, sendMessage: async (chatId, body) => { messages.push({ chatId, ...body }); } };
  if (platform === 'yunzhijia') { client.stopped = false; client.abort = new AbortController(); }
  notifier.register(bot.id, client); t.after(() => { notifier.unregister(bot.id); client.disconnect?.(); });
  let count = 0;
  const adapter = { createConversation: async () => ({ sessionId: `session-${++count}` }), sendMessage: async (_session, _prompt, delta) => { delta('## 结果\n\n**检查完成**'); return { stopReason: 'end_turn' }; } };
  return { bot, agent, task, input, client, messages, adapter };
}

test('calendar schedules use Beijing time, exact boundaries and weekly rollover', () => {
  const at = '2026-12-03T00:59:00Z';
  assert.equal(new Date(tasks.nextOccurrence({ kind: 'daily', time: '09:00' }, Date.parse(at))).toISOString(), '2026-12-03T01:00:00.000Z');
  assert.equal(new Date(tasks.nextOccurrence({ kind: 'daily', time: '09:00' }, Date.parse('2026-12-03T01:00:00Z'))).toISOString(), '2026-12-04T01:00:00.000Z');
  assert.equal(new Date(tasks.nextOccurrence({ kind: 'weekly', time: '09:00', days: [1] }, Date.parse(at))).toISOString(), '2026-12-07T01:00:00.000Z');
  assert.equal(tasks.nextOccurrence({ kind: 'interval', everyMinutes: 5 }, 1000), 301000);
  for (const invalid of [{ kind: 'weekly', time: '09:00', days: [] }, { kind: 'daily', time: '25:00' }, { kind: 'interval', everyMinutes: 0 }, { kind: 'interval', everyMinutes: 1.5 }]) assert.throws(() => tasks.validateSchedule(invalid), /Invalid/);
});

test('cloud alerts, duty and scheduled tasks use fixed targets immediately, including old unbound records', t => {
  const f = fixture(t);
  const credential = registry.saveTencentCredential({ name: 'Cloud', secretId: 'AKID_poll', secretKey: 'poll-secret' });
  const alert = alerts.saveIntegration({ name: 'RCA', botConfigId: f.bot.id, credentialId: credential.id, region: 'ap-guangzhou' });
  db().prepare('INSERT INTO architecture_watches(id,credential_id,arch_id,arch_name,created_at) VALUES(?,?,?,?,?)').run('watch', credential.id, 'arch', '架构', 0);
  const settings = duty.saveSettings('watch', { ...duty.DEFAULTS, enabled: true, botConfigId: f.bot.id, products: { cvm: { enabled: true, alarms: true } } }, { products: [{ id: 'cvm', product: 'CVM' }], resources: [] });
  assert.equal(alert.targetChatId, fixedTarget(f.bot).id); assert.equal(settings.targetChatId, f.task.targetChatId);
  assert.equal(db().prepare('SELECT target_chat_id FROM alert_integrations').get().target_chat_id, null);
  assert.equal(alerts.dueIntegrations().length, 1);
  assert.match(f.task.targetChatName, /个人会话/);
});

test('due slots coalesce, dedupe, skip overlaps and resume with a future schedule', t => {
  const f = fixture(t), now = Date.parse('2026-12-10T10:00:00Z');
  const [id] = tasks.enqueueDue(now);
  assert.ok(id); assert.deepEqual(tasks.enqueueDue(now), []);
  assert.throws(() => tasks.enqueue(f.task.id), /尚未完成/);
  const next = tasks.get(f.task.id).nextRunAt;
  assert.ok(next > now);
  assert.deepEqual(tasks.enqueueDue(next), []);
  tasks.setEnabled(f.task.id, false, now);
  assert.equal(tasks.run(id).status, 'cancelled'); assert.deepEqual(tasks.enqueueDue(now + 86400000), []);
  const resumed = tasks.setEnabled(f.task.id, true, now + 86400000);
  assert.ok(resumed.nextRunAt > now + 86400000);
  assert.throws(() => registry.deleteBot(f.bot.id), /scheduled tasks/);
});

test('each manual run uses an independent Agent conversation and pushes directly without any inbound message', async t => {
  const f = fixture(t); const sessions = [];
  f.adapter.sendMessage = async (session, prompt, delta, options) => {
    sessions.push(session.sessionId); assert.match(prompt, /不支持文件附件/); assert.equal(options.htmlAttachments, false);
    delta('## 结果\n\n**健康**'); return { stopReason: 'end_turn' };
  };
  for (let i = 0; i < 2; i++) { const run = tasks.enqueue(f.task.id); await worker.processPending({ adapter: f.adapter }); assert.equal(tasks.run(run.id).status, 'completed'); }
  assert.deepEqual(sessions, ['session-1', 'session-2']); assert.equal(f.messages.length, 2);
  for (const msg of f.messages) { assert.equal(msg.msgtype, 2); assert.equal(msg.notifyParams, undefined); assert.equal(msg.param, undefined); assert.doesNotMatch(msg.content, /\*\*|^##/m); }
  f.client.endpoint = parseSendMsgUrl(url + '-rotated');
  await assert.rejects(notifier.sendMessage(f.bot.id, f.task.targetChatId, 'old'), /旧任务/);
});

test('delivery retry resumes remaining parts without re-running the Agent', async t => {
  const f = fixture(t); let prompts = 0, calls = 0;
  const sent = [];
  f.adapter.sendMessage = async (_session, _prompt, delta) => { prompts++; delta('证据'.repeat(3500)); return { stopReason: 'end_turn' }; };
  const run = tasks.enqueue(f.task.id);
  const sendMessage = async (_bot, _target, content) => { if (++calls === 2) throw new Error('offline'); sent.push(content); };
  await worker.processPending({ adapter: f.adapter, sendMessage });
  assert.equal(tasks.run(run.id).status, 'delivery_pending'); assert.equal(tasks.run(run.id).parts_sent, 1);
  db().prepare('UPDATE scheduled_runs SET next_attempt_at=0').run();
  await worker.processPending({ adapter: f.adapter, sendMessage });
  assert.equal(prompts, 1); assert.equal(tasks.run(run.id).status, 'completed');
  assert.deepEqual(sent, JSON.parse(tasks.run(run.id).messages_json));
});

test('edits, pauses and deletion during execution suppress stale results; failure is redacted', async t => {
  const f = fixture(t);
  const run = tasks.enqueue(f.task.id);
  f.adapter.sendMessage = async (_session, _prompt, delta) => { delta('旧结果'); tasks.save({ ...f.input, prompt: '新任务' }, f.task.id); return { stopReason: 'end_turn' }; };
  await worker.processPending({ adapter: f.adapter });
  assert.equal(tasks.run(run.id).status, 'cancelled'); assert.equal(f.messages.length, 0);
  const next = tasks.enqueue(f.task.id);
  f.adapter.sendMessage = async () => { throw new Error('scheduled-credential-secret scheduled-test-secret'); };
  await worker.processPending({ adapter: f.adapter });
  assert.equal(tasks.run(next.id).status, 'failed'); assert.doesNotMatch(tasks.run(next.id).error, /scheduled-credential-secret|scheduled-test-secret/);
  tasks.remove(f.task.id); assert.equal(tasks.run(run.id), undefined);
});

test('WeCom requires group binding, validates Bot scope and delivers HTML after text', async t => {
  const f = fixture(t, 'wecom');
  assert.equal(f.task.targetChatId, ''); assert.throws(() => tasks.enqueue(f.task.id), /绑定/);
  assert.throws(() => tasks.bindChat(f.task.bindCode, 'wrong', 'group'), /不匹配/);
  const replies = [], frame = { body: { msgtype: 'text', chattype: 'group', chatid: 'group', from: { userid: 'user' }, text: { content: `/bind-task ${f.task.bindCode}` } } };
  await gateway.handleMessage(f.bot.id, { replyStream: async (_frame, _id, content) => replies.push(content) }, frame);
  assert.match(replies[0], /定时任务推送目标/);
  assert.equal(tasks.get(f.task.id).targetChatId, 'group');
  const run = tasks.enqueue(f.task.id), files = [];
  f.adapter.sendMessage = async (_session, _prompt, delta, options) => { assert.equal(options.htmlAttachments, true); delta('报告完成'); return { stopReason: 'end_turn', attachments: [{ filename: 'report.html', buffer: Buffer.from('<html>报告</html>') }] }; };
  await worker.processPending({ adapter: f.adapter, sendHtmlAttachment: async (_bot, target, file) => { assert.equal(target, 'group'); files.push(file); } });
  assert.equal(f.messages[0].msgtype, 'markdown'); assert.equal(files.length, 1); assert.equal(tasks.run(run.id).status, 'completed');
});

test('restart marks uncertain executions failed and leaves queued/delivery records recoverable', t => {
  const f = fixture(t), run = tasks.enqueue(f.task.id);
  db().prepare("UPDATE scheduled_runs SET status='running' WHERE id=?").run(run.id);
  tasks.recoverInterrupted(); assert.equal(tasks.run(run.id).status, 'failed');
  const next = tasks.enqueue(f.task.id); tasks.recoverInterrupted(); assert.equal(tasks.run(next.id).status, 'queued');
});

test('authenticated API supports task lifecycle and Bot tests without requiring cloud binding', async t => {
  const f = fixture(t); let scheduled = 0;
  const { server } = createServer({ scheduledWorker: { schedule() { scheduled++; } }, botManager: { statuses: () => ({}), sync: () => ({}) } });
  async function request(method, path, body = {}, authorized = true) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, url: path, headers: { host: 'localhost', ...(authorized ? { authorization: `Basic ${Buffer.from('admin:test-password').toString('base64')}` } : {}) } });
    let result;
    await server.listeners('request')[0](req, { writeHead(status) { result = { status }; }, end(value) { result.body = JSON.parse(value); } });
    return result;
  }
  assert.equal((await request('POST', `/api/admin/bots/${f.bot.id}/test`, {}, false)).status, 401);
  const tested = await request('POST', `/api/admin/bots/${f.bot.id}/test`);
  assert.equal(tested.body.mode, 'push'); assert.equal(f.messages.length, 1);
  const created = await request('POST', '/api/admin/scheduled-tasks', { ...f.input, name: 'API task' });
  assert.equal(created.status, 201); assert.ok(created.body.targetChatId);
  const base = `/api/admin/scheduled-tasks/${created.body.id}`;
  assert.equal((await request('POST', `${base}/run`)).status, 202); assert.equal(scheduled, 1);
  assert.equal((await request('POST', `${base}/run`)).status, 400);
  assert.equal((await request('GET', `${base}/runs`)).body.items.length, 1);
  assert.equal((await request('POST', `${base}/pause`)).body.enabled, false);
  assert.equal((await request('PUT', base, { ...f.input, schedule: { kind: 'weekly', time: '10:00', days: [] } })).status, 400);
  assert.equal((await request('DELETE', base)).status, 200);
});

test('the periodic service enqueues and executes a due task once, then stops cleanly', async t => {
  const now = Date.parse('2026-12-03T00:59:50Z');
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
  const f = fixture(t);
  const adapter = require('../src/worker').adapterFor(registry.getAgent(f.agent.id, { secrets: true }));
  adapter.createConversation = f.adapter.createConversation;
  adapter.sendMessage = f.adapter.sendMessage;
  t.after(() => worker.stop());
  worker.start(); await worker.drain();
  assert.equal(tasks.history(f.task.id).length, 0);
  t.mock.timers.tick(15000); await worker.drain();
  assert.equal(tasks.history(f.task.id).length, 1); assert.equal(f.messages.length, 1);
  assert.equal(tasks.history(f.task.id)[0].status, 'completed');
  worker.stop(); t.mock.timers.tick(2 * 86400000); await worker.drain();
  assert.equal(f.messages.length, 1);
});

test('report warnings remain a failed outcome even when text is delivered', async t => {
  const f = fixture(t, 'wecom');
  tasks.bindChat(f.task.bindCode, f.bot.id, 'group');
  f.adapter.sendMessage = async (_session, _prompt, delta) => { delta('部分结果'); return { stopReason: 'end_turn', warnings: ['报告未完整生成'] }; };
  const run = tasks.enqueue(f.task.id);
  await worker.processPending({ adapter: f.adapter });
  assert.equal(tasks.run(run.id).status, 'failed'); assert.equal(tasks.run(run.id).error, '报告未完整生成');
  assert.match(f.messages[0].markdown.content, /部分结果/);
});
