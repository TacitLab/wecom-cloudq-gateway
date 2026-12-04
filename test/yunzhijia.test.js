"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Readable } = require("node:stream");
process.env.ADMIN_PASSWORD = "test-password";
process.env.SQLITE_PATH = ":memory:";
const { YunzhijiaClient, notificationTarget, parseSendMsgUrl, parseMessage, splitText } = require("../src/yunzhijia");
const { db, closeDatabase } = require("../src/database");
const registry = require("../src/registry");
const { BotManager } = require("../src/bot-manager");
const { createServer } = require("../server");
const gateway = require("../src/gateway");
const scheduler = require("../src/scheduler");
const { adapterFor, handleTask } = require("../src/worker");
const notifier = require("../src/notifier");
const { buildConversationKey } = require("../src/conversation");
const taskControl = require("../src/task-control");
const store = require("../src/store");
const { IncrementalTextReply, markdownToText } = require("../src/yunzhijia-text");

const url = "https://www.yunzhijia.com/gateway/robot/webhook/send?yzjtype=12&yzjtoken=secret-token-for-test";
const message = { type: 2, robotId: "robot-1", robotName: "云助手", operatorOpenid: "user-1", operatorName: "同事", time: 1000, msgId: "msg-1", content: "你好", groupType: 3 };
function setup(input = {}) {
  const key = registry.saveWmaCredential({ name: "WMA", secretId: "AKID_test", secretKey: "test-secret" });
  const agent = registry.saveAgent({ name: "SRE", agentId: `agent-${key.id}`, credentialConfigId: key.id });
  const bot = registry.saveBot({ name: "云之家助手", platform: "yunzhijia", sendMsgUrl: url, agentConfigId: agent.id, ...input });
  return { bot, agent };
}
test.beforeEach(() => closeDatabase());
test.afterEach(async () => { await scheduler.drain(); closeDatabase(); });

class Socket extends EventTarget {
  constructor() { super(); this.readyState = 0; this.sent = []; this.closed = 0; }
  open() { this.readyState = 1; this.dispatchEvent(new Event("open")); }
  receive(payload) { this.dispatchEvent(new MessageEvent("message", { data: typeof payload === "string" ? payload : JSON.stringify(payload) })); }
  send(data) { assert.equal(this.readyState, 1); this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; this.closed++; this.dispatchEvent(new Event("close")); }
}
function clientFixture(t, options = {}) {
  const sockets = [], requests = [];
  const client = new YunzhijiaClient({ sendMsgUrl: url, yunzhijiaBotType: "personal", ...options.bot }, {
    socketFactory(address) { assert.equal(address, "wss://www.yunzhijia.com/xuntong/websocket?yzjtoken=secret-token-for-test"); const socket = new Socket(); sockets.push(socket); return socket; },
    fetch: options.fetch || (async (address, init) => { requests.push({ address, ...init, payload: JSON.parse(init.body) }); return Response.json({ success: true }); }),
  });
  t.after(() => client.disconnect());
  client.connect(); sockets[0].open();
  return { client, sockets, requests };
}

test("validates cloud endpoints, derives WebSocket URLs and never echoes invalid credentials", () => {
  const endpoint = parseSendMsgUrl(url);
  assert.equal(endpoint.origin, "https://www.yunzhijia.com");
  assert.equal(endpoint.botId, parseSendMsgUrl(url.replace("www.", "").replace("yzjtype=12&", "")).botId);
  assert.notEqual(endpoint.botId, parseSendMsgUrl(url + "-rotated").botId);
  for (const invalid of ["bad-secret", "http://www.yunzhijia.com/robot/send?yzjtoken=bad-secret", "https://www.yunzhijia.com.evil.test/robot/send?yzjtoken=bad-secret",
    "https://localhost/robot/send?yzjtoken=bad-secret", "https://www.yunzhijia.com/robot/send", url + "&yzjtoken=bad-secret",
    url.replace("https://", "https://bad-secret@"), url.replace("/gateway/robot/webhook/send", "/redirect")]) {
    assert.throws(() => parseSendMsgUrl(invalid), error => /Invalid/.test(error.message) && !error.message.includes("bad-secret"));
  }
});

test("persists Yunzhijia bindings with secret-preserving edits and protects identity and Agent references", () => {
  const { bot, agent } = setup({ showThinking: true });
  assert.equal(bot.platform, "yunzhijia");
  assert.equal(bot.showThinking, true);
  db().prepare("UPDATE wecom_bots SET show_thinking=0 WHERE id=?").run(bot.id);
  assert.equal(registry.getBot(bot.id).showThinking, true, "old cloud pairings also enable progress");
  assert.equal(bot.sendUrlConfigured, true);
  assert.doesNotMatch(JSON.stringify(registry.listBots()), /secret-token-for-test|yzjtoken/);
  assert.equal(registry.getBot(bot.id, { secrets: true }).sendMsgUrl, url);
  const updated = registry.saveBot({ ...bot, name: "改名", sendMsgUrl: "", enabled: false }, bot.id);
  assert.equal(updated.name, "改名"); assert.equal(updated.enabled, false);
  assert.equal(registry.getBot(bot.id, { secrets: true }).sendMsgUrl, url);
  assert.throws(() => registry.saveBot({ ...bot, sendMsgUrl: url }), /已配对/);
  assert.throws(() => registry.saveBot({ ...bot, platform: "wecom" }, bot.id), /platform change/);
  assert.throws(() => registry.saveBot({ ...bot, platform: "unknown" }), /platform/);
  assert.throws(() => registry.saveBot({ ...bot, sendMsgUrl: url, yunzhijiaBotType: "invalid" }), /机器人类型/);
  assert.throws(() => registry.deleteAgent(agent.id), /still paired/);
  const nextAgent = registry.saveAgent({ name: "Next", agentId: "next", credentialConfigId: agent.credentialConfigId });
  registry.saveBot({ ...updated, agentConfigId: nextAgent.id, sendMsgUrl: url + "-rotated" }, bot.id);
  assert.equal(registry.pairForBot(bot.id).agent.id, nextAgent.id);
  assert.notEqual(registry.getBot(bot.id).botId, bot.botId);
  registry.deleteAgent(agent.id);
  registry.deleteBot(bot.id);
  assert.equal(registry.getBot(bot.id), undefined);
});

test("normalizes direct and enveloped messages, and separates personal users and group scopes", () => {
  assert.deepEqual(parseMessage(message), parseMessage({ type: "robotMessage", msg: message }));
  assert.equal(parseMessage({ ...message, msgId: "" }), null);
  assert.equal(parseMessage({ type: "pong" }), null);
  assert.equal(parseMessage({ ...message, type: 7 }).body.msgtype, "unsupported");
  const personal = parseMessage(message).body, other = parseMessage({ ...message, operatorOpenid: "user-2" }).body;
  assert.notEqual(buildConversationKey(personal, "pair"), buildConversationKey(other, "pair"));
  const group = parseMessage(message, "group").body, groupOther = parseMessage({ ...message, operatorOpenid: "user-2" }, "group").body;
  assert.equal(buildConversationKey(group, "pair", "chat"), buildConversationKey(groupOther, "pair", "chat"));
  assert.notEqual(buildConversationKey(group, "pair", "user"), buildConversationKey(groupOther, "pair", "user"));
  assert.notEqual(buildConversationKey(group, "pair"), buildConversationKey({ ...group, chatid: "robot-2" }, "pair"));
});

test("WebSocket dispatches business messages once, acknowledges pushes, and keeps control frames out of the Agent", t => {
  const { client, sockets } = clientFixture(t), received = [];
  client.on("message", frame => received.push(frame));
  sockets[0].receive({ cmd: "directPush", seq: 5, needAck: true });
  sockets[0].receive({ cmd: "pong" });
  sockets[0].receive({ cmd: "presence" });
  sockets[0].receive("ping");
  sockets[0].receive({ type: "robotMessage", msg: message, seq: 6, needAck: true });
  sockets[0].receive(message);
  assert.equal(received.length, 1);
  assert.equal(received[0].body.text.content, "你好");
  assert.deepEqual(sockets[0].sent, [{ cmd: "ack", seq: 5 }, { cmd: "pong" }, { cmd: "ack", seq: 6 }]);
});

test("heartbeat expiry and socket errors reconnect once, ignore stale events, and stop cleanly", t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"] });
  const { client, sockets } = clientFixture(t);
  t.mock.timers.tick(15000); assert.deepEqual(sockets[0].sent, [{ cmd: "ping" }]);
  t.mock.timers.tick(30000); assert.equal(client.isConnected, false); assert.equal(sockets[0].closed, 1);
  t.mock.timers.tick(1000); assert.equal(sockets.length, 2);
  sockets[1].open();
  sockets[0].dispatchEvent(new Event("error"));
  assert.equal(client.isConnected, true);
  sockets[1].dispatchEvent(new Event("error"));
  sockets[1].dispatchEvent(new Event("close"));
  t.mock.timers.tick(2000); assert.equal(sockets.length, 3);
  client.disconnect();
  sockets[2].open();
  t.mock.timers.tick(120000);
  assert.equal(client.isConnected, false); assert.equal(sockets.length, 3);
});

test("authentication failures and malformed frames cannot leave a connection marked online", t => {
  const { client, sockets } = clientFixture(t);
  const statuses = [];
  client.on("disconnected", value => statuses.push(value));
  sockets[0].receive({ cmd: "auth", success: false, message: url });
  assert.equal(client.isConnected, false);
  assert.doesNotMatch(statuses.join(), /yzjtoken|secret-token/);
  const second = clientFixture(t);
  for (let i = 0; i < 3; i++) second.sockets[0].receive("invalid");
  assert.equal(second.client.isConnected, false);
});

test("buffers unfinished text and sends correctly routed, lossless UTF-8 chunks", async t => {
  const { client, requests } = clientFixture(t);
  const frame = parseMessage({ ...message, groupType: 1 });
  await client.replyStream(frame, "stream", "处理中", false);
  assert.equal(requests.length, 0);
  const text = "测试🙂".repeat(3500);
  await client.replyStream(frame, "stream", text, true);
  assert.equal(requests.map(request => request.payload.content).join(""), text);
  for (const request of requests) {
    assert.equal(request.address, url); assert.equal(request.redirect, "error");
    assert.ok(Buffer.byteLength(request.payload.content) <= 4000);
    assert.deepEqual(request.payload.notifyParams, [{ type: "openIds", values: ["user-1"] }]);
    assert.equal(request.payload.param.replyMsgId, "msg-1");
    assert.equal(request.payload.paramType, 3);
  }
  await client.replyStream(parseMessage(message), "other", "单聊", true);
  assert.deepEqual(requests.at(-1).payload.notifyParams, []);
  assert.deepEqual(splitText(""), []);
});

test("HTTP success is not business success, redirects/timeouts fail without leaking tokens", async t => {
  for (const fetch of [async () => Response.json({ success: false, error: url }), async () => Response.json({ success: true }, { status: 500 }), async () => { throw new Error(url); }]) {
    const { client } = clientFixture(t, { fetch });
    await assert.rejects(client.replyStream(parseMessage(message), "s", "reply", true), error => /云之家回复失败/.test(error.message) && !error.message.includes("secret-token"));
  }
});

test("cloud send errors preserve business codes and reasons but redact credentials and message echoes", async t => {
  const privateText = "private message body";
  const encodedToken = "secret%2Dtoken%2Dfor%2Dtest";
  const { client } = clientFixture(t, { fetch: async () => Response.json({ success: false, errorCode: 1002,
    error: `机器人已停用: ${url} secret-token-for-test ${encodeURIComponent(url)} ${privateText} user-1`,
    data: { secret: encodedToken },
  }) });
  await assert.rejects(client.sendText(parseMessage({ ...message, groupType: 1 }), privateText), error => {
    assert.equal(error.httpStatus, 502);
    assert.match(error.message, /HTTP 200.*业务码 1002.*机器人已停用/);
    assert.doesNotMatch(error.message, /secret|yzjtoken|https|private message|user-1/);
    return true;
  });
});

test("unknown or malformed cloud responses are never treated as successful sends", async t => {
  for (const fetch of [async () => Response.json({ code: 0 }), async () => Response.json(null),
    async () => Response.json([{ success: true }]), async () => new Response('<html>error</html>', { status: 502 })]) {
    const { client } = clientFixture(t, { fetch });
    await assert.rejects(client.sendText(parseMessage(message), "reply"), error => error.httpStatus === 502 && /未确认消息发送成功/.test(error.message));
  }
});

test("Bot push test returns sanitized upstream business errors to the admin UI", async t => {
  const { bot } = setup({ yunzhijiaBotType: "group" });
  const { client, requests } = clientFixture(t, { bot: { yunzhijiaBotType: "group" } });
  notifier.register(bot.id, client); t.after(() => notifier.unregister(bot.id));
  const { server } = createServer({ config: { adminUsername: "admin", adminPassword: "test-password", bodyLimitBytes: 1024 },
    botManager: { statuses: () => ({}), sync() {} } });
  async function testPush() {
    const req = Readable.from([Buffer.from("{}")]);
    Object.assign(req, { method: "POST", url: `/api/admin/bots/${bot.id}/test`, headers: { host: "test",
      authorization: `Basic ${Buffer.from("admin:test-password").toString("base64")}` } });
    let result;
    await server.listeners("request")[0](req, { writeHead(status) { result = { status }; }, end(value) { result.body = JSON.parse(value); } });
    return result;
  }
  assert.deepEqual(await testPush(), { status: 200, body: { ok: true, mode: "push" } });
  assert.deepEqual(Object.keys(requests[0].payload).sort(), ["content", "msgtype"]);
  client.fetch = async () => Response.json({ success: false, errorCode: 500, error: `机器人已停用 ${url}` });
  const failure = await testPush();
  assert.equal(failure.status, 502);
  assert.match(failure.body.error, /业务码 500.*机器人已停用/);
  assert.doesNotMatch(failure.body.error, /Internal server error|secret-token|yzjtoken/);
});

test("rotating a Webhook cannot deliver an old task into the newly paired robot", async t => {
  const { client, sockets, requests } = clientFixture(t);
  let received;
  client.on("message", frame => { received = frame; });
  sockets[0].receive(message);
  client.endpoint = parseSendMsgUrl(url + "-rotated");
  await assert.rejects(client.replyStream(received, "s", "旧任务", true), /旧任务无法发送/);
  assert.equal(requests.length, 0);
});

test("BotManager starts cloud clients, retains them for Agent-only changes, and closes rotated or disabled clients", t => {
  const { bot, agent } = setup(), clients = [];
  const manager = new BotManager({ createYunzhijiaClient(config) {
    assert.ok(config.sendMsgUrl); const client = new EventEmitter();
    client.connect = () => { client.isConnected = true; client.emit("authenticated"); };
    client.disconnect = () => { client.isConnected = false; client.stopped = true; };
    clients.push(client); return client;
  } });
  t.after(() => manager.stop());
  assert.equal(manager.sync()[bot.id].status, "authenticated");
  assert.equal(notifier.clientFor(bot.id), clients[0]);
  const next = registry.saveAgent({ name: "Next", agentId: "next", credentialConfigId: agent.credentialConfigId });
  registry.saveBot({ ...bot, agentConfigId: next.id }, bot.id); manager.sync();
  assert.equal(clients.length, 1);
  registry.saveBot({ ...bot, sendMsgUrl: url + "-new" }, bot.id); manager.sync();
  assert.equal(clients[0].stopped, true); assert.equal(clients.length, 2);
  registry.saveBot({ ...bot, enabled: false }, bot.id);
  assert.deepEqual(manager.sync(), {}); assert.equal(notifier.clientFor(bot.id), undefined);
  assert.equal(clients[1].stopped, true);
});

test("incoming cloud text runs the paired WMA Agent, reuses context, dedupes, resets and stops", async t => {
  const { bot, agent } = setup();
  const { client, requests } = clientFixture(t);
  notifier.register(bot.id, client); t.after(() => notifier.unregister(bot.id));
  const adapter = adapterFor(registry.getAgent(agent.id, { secrets: true }));
  let sessions = 0, prompts = 0;
  adapter.createConversation = async () => ({ sessionId: `session-${++sessions}` });
  adapter.sendMessage = async (_conversation, text, onDelta, options) => {
    prompts++; assert.equal(options.showThinking, true); assert.equal(options.htmlAttachments, false);
    assert.match(text, /此渠道不支持文件附件/);
    onDelta(`回答：${text.split("\n\n")[0]}`); return { stopReason: "end_turn" };
  };
  async function send(content, msgId) { await gateway.handleMessage(bot.id, client, parseMessage({ ...message, content, msgId })); await scheduler.drain(); }
  await send("问题一", "one"); await send("问题二", "two");
  assert.equal(sessions, 1); assert.equal(prompts, 2);
  assert.deepEqual(requests.map(r => r.payload.content), ["思考中", "回答：问题一", "思考中", "回答：问题二"]);
  await send("问题一", "one"); assert.equal(prompts, 2); assert.equal(requests.length, 4);
  await send("/new", "new"); await send("新问题", "three"); assert.equal(sessions, 2);
  const pair = registry.pairForBot(bot.id), key = buildConversationKey(parseMessage(message).body, pair.pairKey);
  const control = taskControl.begin(key, "active");
  const queued = store.enqueueTask({ botConfigId: bot.id, agentConfigId: agent.id, conversationKey: key, externalMsgId: "queued", frame: parseMessage({ ...message, msgId: "queued" }), command: "message", content: "排队" });
  await send("/stop", "stop");
  assert.equal(control.signal.aborted, true);
  assert.equal(db().prepare("SELECT status FROM wma_tasks WHERE id=?").get(queued.task.id).status, "cancelled");
  taskControl.finish(key, "active");
  assert.equal(sessions, 2);
  await send("/bind-alert CODE", "bind"); assert.equal(prompts, 3);
  assert.match(requests.at(-1).payload.content, /无需绑定/);
  const tasks = db().prepare("SELECT content,frame_json FROM wma_tasks").all();
  assert.ok(tasks.every(row => row.content === "" && row.frame_json === "{}"));
});

test("admin API creates, edits and deletes cloud pairings without exposing Webhook credentials", async () => {
  const { bot, agent } = setup(); registry.deleteBot(bot.id);
  let syncs = 0;
  const { server } = createServer({ config: { adminUsername: "admin", adminPassword: "test-password", bodyLimitBytes: 1024 * 1024 }, botManager: { statuses: () => ({}), sync() { syncs++; } } });
  async function request(method, path, body, authorized = true) {
    const req = Readable.from([Buffer.from(JSON.stringify(body || {}))]);
    Object.assign(req, { method, url: path, headers: { host: "test", ...(authorized ? { authorization: `Basic ${Buffer.from("admin:test-password").toString("base64")}` } : {}) } });
    let result;
    await server.listeners("request")[0](req, { writeHead(status) { result = { status }; }, end(value) { result.body = JSON.parse(value); } });
    return result;
  }
  const input = { name: "云助手", platform: "yunzhijia", sendMsgUrl: url, agentConfigId: agent.id };
  assert.equal((await request("POST", "/api/admin/bots", input, false)).status, 401);
  const created = await request("POST", "/api/admin/bots", input);
  assert.equal(created.status, 201);
  const path = `/api/admin/bots/${created.body.id}`;
  assert.equal((await request("PUT", path, { ...created.body, name: "Edited", sendMsgUrl: "" })).status, 200);
  const state = await request("GET", "/api/admin/state");
  assert.equal(state.body.bots[0].name, "Edited");
  assert.doesNotMatch(JSON.stringify([state, created]), /secret-token|yzjtoken|sendMsgUrl/);
  const invalid = await request("PUT", path, { ...input, sendMsgUrl: "invalid-token-secret" });
  assert.equal(invalid.status, 400); assert.doesNotMatch(JSON.stringify(invalid), /invalid-token-secret/);
  assert.equal((await request("DELETE", path)).status, 200);
  assert.equal(syncs, 3);
});


test("cloud worker streams before completion without repeated waiting notices and stops its timer", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"] });
  const { bot, agent } = setup(), { client, requests } = clientFixture(t);
  notifier.register(bot.id, client); t.after(() => notifier.unregister(bot.id));
  const adapter = adapterFor(registry.getAgent(agent.id, { secrets: true }));
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  adapter.client = {
    createConversation: async () => ({ sessionId: "stream-test" }),
    session: async () => ({ connect: async () => {}, disconnect: async () => {}, async prompt(_input, options) {
      options.onChunk({ update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "PRIVATE_THOUGHT" } } });
      options.onChunk({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "**正在查询资源**\n\n" } } });
      options.onChunk({ update: { sessionUpdate: "tool_call", title: "PRIVATE_TOOL_INPUT" } });
      await gate;
      options.onChunk({ update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "# 最终结论\n\n正常。" } } });
      return { stopReason: "end_turn" };
    } }),
  };
  const { task } = store.enqueueTask({ botConfigId: bot.id, agentConfigId: agent.id, conversationKey: "stream-test",
    externalMsgId: "stream-test", frame: parseMessage(message), command: "message", content: "检查资源" });
  const running = handleTask(task);
  await new Promise(setImmediate);
  assert.ok(requests.some(r => r.payload.content.includes("正在查询资源")), "must send before prompt resolves");
  const beforeWait = requests.length;
  t.mock.timers.tick(21000); await new Promise(setImmediate);
  assert.equal(requests.length, beforeWait, "long waits must not add status chatter");
  release(); await running;
  assert.match(requests.at(-1).payload.content, /【最终结论】\n\n正常/);
  assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_THOUGHT|PRIVATE_TOOL_INPUT/);
  assert.equal(requests.filter(r => r.payload.content.includes("正在查询资源")).length, 1);
  const count = requests.length;
  t.mock.timers.tick(21000); await new Promise(setImmediate);
  assert.equal(requests.length, count);
});

test("cloud cancellation aborts in-flight sends and discards the remaining unsent answer", async t => {
  const controller = new AbortController(), sent = [];
  let started;
  const start = new Promise(resolve => { started = resolve; });
  const { client } = clientFixture(t, { fetch: async (_url, init) => {
    const text = JSON.parse(init.body).content;
    if (text.includes("停止")) { sent.push(text); return Response.json({ success: true }); }
    started();
    await new Promise((resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
  } });
  const frame = parseMessage(message);
  const sending = client.replyStream(frame, "cancel", "未完成的答案".repeat(2000), true, { signal: controller.signal });
  await start; controller.abort();
  await assert.rejects(sending, { name: "AbortError" });
  await client.replyStream(frame, "cancel", "当前任务已停止。", true);
  assert.deepEqual(sent, ["当前任务已停止。"]);
});

const alerts = require('../src/alert-store');
const alertWorker = require('../src/alert-worker');
const duty = require('../src/architecture-duty-store');
const dutyWorker = require('../src/architecture-duty-worker');

function pushFixture(t, botType = 'personal') {
  const { bot, agent } = setup({ yunzhijiaBotType: botType });
  const f = clientFixture(t, { bot: { yunzhijiaBotType: botType } });
  notifier.register(bot.id, f.client); t.after(() => notifier.unregister(bot.id));
  const credential = registry.saveTencentCredential({ name: 'Poll', secretId: 'AKID_POLL', secretKey: 'poll-secret' });
  const integration = alerts.saveIntegration({ name: '云之家诊断', botConfigId: bot.id, credentialId: credential.id, region: 'ap-guangzhou' });
  const detail = { products: [{ id: 'cvm', product: 'CVM' }], resources: [] };
  db().prepare('INSERT INTO architecture_watches(id,credential_id,arch_id,arch_name,created_at) VALUES(?,?,?,?,?)')
    .run('cloud-watch', credential.id, 'arch-cloud', '生产架构', Date.now());
  const settings = duty.saveSettings('cloud-watch', { ...duty.DEFAULTS, botConfigId: bot.id, enabled: true,
    rcaEnabled: true, products: { cvm: { enabled: true, alarms: true } } }, detail);
  const frame = content => {
    const value = parseMessage({ ...message, content, groupType: botType === 'group' ? 3 : 1, msgId: content }, botType);
    value.headers.yunzhijia_binding = bot.botId;
    return value;
  };
  const bind = content => gateway.handleMessage(bot.id, f.client, frame(content));
  return { ...f, bot, agent, credential, integration, settings, detail, frame, bind };
}

for (const botType of ['personal', 'group']) {
  test(`cloud ${botType} fixed targets send alert, duty and recovery messages without inbound binding`, async t => {
    const f = pushFixture(t, botType);
    const integration = alerts.getIntegration(f.integration.id), settings = duty.getSettings('cloud-watch');
    assert.match(integration.targetChatName, botType === 'group' ? /云之家固定群聊/ : /云之家个人会话/);
    assert.equal(settings.targetChatId, integration.targetChatId);
    assert.equal(db().prepare('SELECT COUNT(*) AS n FROM wma_tasks').get().n, 0);
    assert.doesNotMatch(settings.targetChatId, /secret-token|yzjtoken/);
    assert.throws(() => duty.bindChat(settings.bindCode, 'wrong-bot', settings.targetChatId), /不匹配/);
    f.requests.length = 0;
    await notifier.sendMessage(f.bot.id, settings.targetChatId, '**测试推送**\n\n[查看详情](https://example.com/report)');
    duty.enqueue('cloud-watch', settings, { key: 'alarm', type: 'alarm', title: 'CPU 告警', product: 'CVM', resourceId: 'ins-1', region: 'ap-guangzhou', payload: {} });
    duty.enqueue('cloud-watch', settings, { key: 'recovery', type: 'recovery', title: 'CPU 恢复', product: 'CVM', resourceId: 'ins-1', region: 'ap-guangzhou', payload: {} });
    await dutyWorker.deliverNotifications();
    assert.equal(f.requests.length, 3);
    assert.match(f.requests[0].payload.content, /https:\/\/example.com\/report/);
    assert.ok(f.requests.some(r => /值守恢复/.test(r.payload.content)));
    for (const { payload } of f.requests) {
      assert.equal(payload.msgtype, 2); assert.equal(payload.param, undefined);
      assert.doesNotMatch(payload.content, /\*\*|^###/m);
      assert.equal(payload.notifyParams, undefined);
    }
    f.client.endpoint = parseSendMsgUrl(url + '-rotated');
    await assert.rejects(notifier.sendMessage(f.bot.id, settings.targetChatId, '旧订阅'), /旧任务/);
    assert.equal(f.requests.length, 3);
  });
}

test('cloud alert RCA delivers a complete readable report and retries delivery without requesting HTML', async t => {
  const f = pushFixture(t);
  await f.bind(`/bind-alert ${f.integration.bindCode}`);
  const { id } = alerts.enqueueHistory(f.integration.id, { AlarmId: 'alarm-cloud', Content: '延迟异常' });
  const adapter = adapterFor(registry.getAgent(f.agent.id, { secrets: true }));
  let analyses = 0;
  const answer = '## 根因分析\n\n**数据库连接不足**\n\n' + '证据与处置建议。'.repeat(700) + '\n\n```python\nx = 2 ** 3\n```\n\n完整报告结束';
  adapter.createConversation = async () => ({ sessionId: 'alert-cloud-session' });
  adapter.sendMessage = async (_session, prompt, delta, options) => {
    analyses++; assert.equal(options.htmlAttachments, false); assert.equal(options.showThinking, false);
    assert.match(prompt, /完整诊断报告/); assert.match(prompt, /此渠道不支持文件附件/);
    delta(answer); return { stopReason: 'end_turn' };
  };
  f.requests.length = 0;
  const fetch = f.client.fetch;
  f.client.fetch = async () => Response.json({ success: false });
  await alertWorker.processPending();
  assert.equal(alerts.listJobs()[0].status, 'delivery_pending');
  assert.equal(alerts.retryJob(id).status, 'delivery_pending', 'text reports are not treated as missing HTML');
  f.client.fetch = fetch;
  await alertWorker.processPending();
  assert.equal(analyses, 1);
  assert.equal(alerts.listJobs()[0].status, 'delivered');
  const sent = f.requests.map(r => r.payload.content.replace(/\n\n（\d+\/\d+）$/, '')).join('');
  assert.equal(sent, markdownToText(answer));
  assert.match(sent, /x = 2 \*\* 3/);
  assert.ok(f.requests.length > 1);
  assert.ok(f.requests.every(r => Buffer.byteLength(r.payload.content) <= 4000));
  assert.equal(alerts.pendingJobAttachments(id).length, 0);
});

test('cloud duty RCA keeps full evidence, resumes unsent parts and never requires an HTML attachment', async t => {
  const f = pushFixture(t, 'group');
  await f.bind(`/bind-watch ${f.settings.bindCode}`);
  duty.enqueue('cloud-watch', duty.getSettings('cloud-watch'), { key: 'analysis', type: 'alarm', title: '延迟异常', product: 'CVM', resourceId: 'ins-1', region: 'ap-guangzhou', payload: {} });
  await dutyWorker.deliverNotifications(); f.requests.length = 0;
  let analyses = 0;
  const answer = '## 关键证据\n\n' + '详细证据和时间线。'.repeat(900) + '\n\n最终建议';
  const adapter = { createConversation: async () => ({ sessionId: 'duty-cloud-session' }),
    sendMessage: async (_session, prompt, delta, options) => {
      analyses++; assert.equal(options.htmlAttachments, false); assert.equal(options.showThinking, false);
      assert.match(prompt, /完整诊断报告/); assert.doesNotMatch(prompt, /交付两部分|300 字以内/);
      delta(answer); return { stopReason: 'end_turn' };
    } };
  const fetch = f.client.fetch;
  let calls = 0;
  f.client.fetch = async (...args) => ++calls === 2 ? Response.json({ success: false }) : fetch(...args);
  await dutyWorker.processAnalyses({ adapter });
  const pending = db().prepare('SELECT * FROM architecture_watch_events').get();
  assert.equal(pending.analysis_parts_sent, 1); assert.equal(pending.analysis_status, 'ready');
  assert.equal(pending.analysis, answer); assert.equal(pending.analysis_attachment_error, '');
  f.client.fetch = fetch;
  db().prepare('UPDATE architecture_watch_events SET next_attempt_at=0').run();
  await dutyWorker.processAnalyses({ adapter });
  assert.equal(analyses, 1);
  const row = db().prepare('SELECT * FROM architecture_watch_events').get();
  assert.equal(row.analysis_status, 'completed');
  assert.deepEqual(f.requests.map(r => r.payload.content), JSON.parse(row.analysis_messages_json));
  assert.ok(f.requests.map(r => r.payload.content).join('').endsWith(markdownToText(answer)));
  assert.doesNotMatch(f.requests.map(r => r.payload.content).join(''), /HTML/);
});

test('switching platforms clears old destinations and cloud type changes require a new binding', async t => {
  const f = pushFixture(t);
  await f.bind(`/bind-alert ${f.integration.bindCode}`); await f.bind(`/bind-watch ${f.settings.bindCode}`);
  const target = notificationTarget(f.bot, f.frame('binding'));
  const other = registry.saveBot({ name: '企微', botId: 'wecom-other', secret: 'secret', agentConfigId: f.agent.id });
  const integration = alerts.saveIntegration({ ...alerts.getIntegration(f.integration.id), botConfigId: other.id }, f.integration.id);
  const settings = duty.saveSettings('cloud-watch', { ...duty.getSettings('cloud-watch'), botConfigId: other.id }, f.detail);
  assert.equal(integration.targetChatId, ''); assert.equal(settings.targetChatId, '');
  assert.notEqual(integration.bindCode, f.integration.bindCode); assert.notEqual(settings.bindCode, f.settings.bindCode);
  f.client.botType = 'group';
  await assert.rejects(notifier.sendMessage(f.bot.id, target.id, '旧订阅'), /重新绑定/);
  await assert.rejects(notifier.sendMessage(f.bot.id, 'wecom-group', '错误目标'), /会话无效/);
});
