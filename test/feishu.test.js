"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
process.env.ADMIN_PASSWORD = "test-password";
process.env.SQLITE_PATH = ":memory:";
const { FeishuClient, parseMessage } = require("../src/feishu");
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
const alerts = require("../src/alert-store");
const duty = require("../src/architecture-duty-store");
const scheduled = require("../src/scheduled-tasks");

const appId = "cli_1234567890abcdef", secret = "feishu-private-app-secret", botOpenId = "ou_bot";
function event(text = "你好", changes = {}, user = "ou_user") {
  return { sender: { sender_type: "user", sender_id: { open_id: user } }, message: {
    message_id: "om_inbound", chat_id: "oc_group", chat_type: "group", message_type: "text",
    content: JSON.stringify({ text: `@_user_1 ${text}` }),
    mentions: [{ key: "@_user_1", id: { open_id: botOpenId }, name: "飞书助手" }], ...changes,
  } };
}
const frame = (text, changes, user) => parseMessage(event(text, changes, user), appId, botOpenId);
function setup(input = {}) {
  const key = registry.saveWmaCredential({ name: "WMA", secretId: "AKID_test", secretKey: "test-secret" });
  const agent = registry.saveAgent({ name: "SRE", agentId: `agent-${key.id}`, credentialConfigId: key.id });
  const bot = registry.saveBot({ name: "飞书助手", platform: "feishu", botId: appId, secret, agentConfigId: agent.id, ...input });
  return { bot, agent };
}
function fixture(t, options = {}) {
  const calls = [], sockets = [], errors = [];
  const send = kind => async input => { calls.push({ kind, ...input }); return { code: 0, data: { message_id: `om_${calls.length}` } }; };
  const api = { request: async () => ({ code: 0, bot: { open_id: botOpenId } }), im: {
    message: { reply: send("reply"), create: send("create") },
    file: { create: async input => { calls.push({ kind: "upload", ...input }); return { file_key: "file_report" }; } },
  } };
  const wsFactory = config => {
    const socket = { config, state: "idle", closed: 0, dispatcher: null,
      async start({ eventDispatcher }) { this.dispatcher = eventDispatcher; this.state = "connected"; config.onReady(); },
      close() { this.closed++; this.state = "idle"; }, getConnectionStatus() { return { state: this.state }; } };
    sockets.push(socket); return socket;
  };
  const client = new FeishuClient({ botId: appId, secret }, { api, wsFactory, sendIntervalMs: 0, ...options });
  client.on("error", error => errors.push(error.message));
  t.after(() => client.disconnect());
  client.connect();
  return { client, api, calls, sockets, errors, wsFactory };
}
test.beforeEach(() => closeDatabase());
test.afterEach(async () => { await scheduler.drain(); closeDatabase(); });

test("Feishu credentials are validated, masked and preserved on edit; app changes require a new pairing", () => {
  const { bot, agent } = setup();
  assert.equal(bot.platform, "feishu"); assert.equal(bot.secretConfigured, true);
  assert.doesNotMatch(JSON.stringify(registry.listBots()), /feishu-private-app-secret/);
  registry.saveBot({ ...bot, name: "改名", secret: "", enabled: false }, bot.id);
  assert.equal(registry.getBot(bot.id, { secrets: true }).secret, secret);
  assert.equal(registry.getBot(bot.id).enabled, false);
  assert.throws(() => registry.saveBot({ ...bot, secret }), /已配对/);
  assert.throws(() => registry.saveBot({ ...bot, botId: "cli_abcdef1234567890", secret }, bot.id), /不可更换/);
  assert.throws(() => registry.saveBot({ ...bot, platform: "wecom" }, bot.id), /platform change/);
  for (const value of ["", "invalid", "https://open.feishu.cn/open-apis/bot/v2/hook/secret", "cli_short"]) {
    assert.throws(() => registry.saveBot({ name: "Bot", platform: "feishu", botId: value, secret, agentConfigId: agent.id }), /Invalid|Bot ID/);
  }
  assert.throws(() => registry.saveBot({ name: "Bot", platform: "feishu", botId: "cli_abcdef1234567890", agentConfigId: agent.id }), /App Secret/);
});

test("inbound messages preserve user mentions, strip the bot mention and reject unrelated group/bot/malformed events", () => {
  assert.equal(frame("/new").body.text.content, "/new");
  assert.deepEqual(parseMessage({ event: event() }, appId, botOpenId), frame("你好"));
  const source = event("联系 @_user_2", { mentions: [...event().message.mentions, { key: "@_user_2", id: { open_id: "ou_other" }, name: "同事" }] });
  assert.equal(parseMessage(source, appId, botOpenId).body.text.content, "联系 @同事");
  for (const changes of [{ mentions: [] }, { mentions: [null] }, { mentions: [{ id: { open_id: "other-bot" } }] }, { content: "not json" }, { chat_id: "" }, { message_id: "" }, { message_id: 123 }]) {
    assert.equal(parseMessage(event("x", changes), appId, botOpenId), null);
  }
  assert.equal(parseMessage({ ...event(), sender: { sender_type: "app", sender_id: { open_id: botOpenId } } }, appId, botOpenId), null);
  assert.equal(frame("", { message_type: "image", content: '{"image_key":"image"}' }).body.msgtype, "unsupported");
  const post = frame("", { message_type: "post", content: JSON.stringify({ title: "巡检", content: [[{ tag: "at", user_id: botOpenId }, { tag: "text", text: "请检查" }, { tag: "a", text: "日志", href: "https://example.com" }]] }) });
  assert.equal(post.body.text.content, "巡检\n请检查日志 https://example.com");
});

test("direct messages isolate users; groups support shared and per-user Agent sessions", () => {
  const a = frame("x"), b = frame("x", {}, "ou_other");
  assert.equal(buildConversationKey(a.body, "pair"), buildConversationKey(b.body, "pair"));
  assert.notEqual(buildConversationKey(a.body, "pair", "user"), buildConversationKey(b.body, "pair", "user"));
  const direct = frame("x", { chat_type: "p2p", mentions: [] }), other = frame("x", { chat_type: "p2p", mentions: [] }, "ou_other");
  assert.notEqual(buildConversationKey(direct.body, "pair"), buildConversationKey(other.body, "pair"));
});

test("official event dispatch acknowledges promptly and deduplicates commands by message_id", async t => {
  const f = fixture(t), received = [];
  await f.client.starting;
  f.client.on("message", value => received.push(value));
  const payload = { schema: "2.0", header: { event_type: "im.message.receive_v1", event_id: "event-1" }, event: event("/new") };
  await f.sockets[0].dispatcher.invoke(payload);
  await f.sockets[0].dispatcher.invoke({ ...payload, header: { ...payload.header, event_id: "event-2" } });
  assert.equal(received.length, 1); assert.equal(received[0].body.text.content, "/new");
  f.client.disconnect(); f.client.receive(event("late", { message_id: "late" }));
  assert.equal(received.length, 1);
});

test("connection status follows ready/reconnect/error and disconnect prevents late authentication", async t => {
  const f = fixture(t); await f.client.starting;
  assert.equal(f.client.isConnected, true);
  const states = []; f.client.on("reconnecting", () => states.push("reconnecting"));
  f.sockets[0].state = "reconnecting"; f.sockets[0].config.onReconnecting();
  assert.equal(f.client.isConnected, false); assert.deepEqual(states, ["reconnecting"]);
  f.sockets[0].config.onError(new Error(secret));
  assert.equal(f.client.isConnected, false); assert.match(f.errors[0], /飞书连接失败/); assert.doesNotMatch(f.errors[0], /feishu-private/);
  let ready = 0; f.client.on("authenticated", () => ready++);
  f.client.disconnect(); f.sockets[0].config.onReady(); assert.equal(ready, 0);
});

test("failed identity lookup retries without marking online or logging secrets", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t, { api: { request: async () => ({ code: 10003, msg: secret }) } });
  await f.client.starting; assert.equal(f.client.isConnected, false);
  assert.equal(f.sockets.length, 0); assert.match(f.errors[0], /10003/); assert.doesNotMatch(f.errors[0], /feishu-private/);
  f.client.api.request = async () => ({ code: 0, bot: { open_id: botOpenId } });
  t.mock.timers.tick(30000); await new Promise(setImmediate);
  assert.equal(f.client.isConnected, true);
});

test("restarting after a terminal SDK error ignores callbacks from the closed connection", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = fixture(t); await f.client.starting;
  const old = f.sockets[0]; old.config.onError(new Error("failed"));
  t.mock.timers.tick(30000); await new Promise(setImmediate);
  assert.equal(f.sockets.length, 2); assert.equal(f.client.isConnected, true);
  let ready = 0; f.client.on("authenticated", () => ready++);
  old.config.onReady(); old.config.onError(new Error("stale"));
  assert.equal(ready, 0); assert.equal(f.sockets[1].closed, 0); assert.equal(f.errors.length, 1);
});

test("reply streams are ordered, lossless and deduplicated; old application frames cannot be delivered", async t => {
  const f = fixture(t); await f.client.starting;
  const input = frame("问题"), text = "中文🙂".repeat(3000);
  await f.client.replyStream(input, "s", "部分", false); assert.equal(f.calls.length, 0);
  await f.client.replyStream(input, "s", text, true);
  assert.equal(f.calls.map(call => JSON.parse(call.data.content).text).join(""), text);
  assert.ok(f.calls.every(call => call.path.message_id === "om_inbound" && Buffer.byteLength(JSON.parse(call.data.content).text) <= 4000));
  const count = f.calls.length;
  await f.client.replyStream(input, "s", text, true); assert.equal(f.calls.length, count);
  assert.throws(() => f.client.replyStream({ ...input, headers: { feishu_app_id: "other-app" } }, "x", "secret", true), /旧任务/);
});

test("API errors and malformed successes are rejected without leaking credentials or message bodies", async t => {
  const f = fixture(t); await f.client.starting;
  for (const result of [{ code: 230006, msg: `${secret} private-message` }, { code: 0 }, null]) {
    f.api.im.message.reply = async () => result;
    await assert.rejects(f.client.replyProgress(frame(), "private-message"), error => error.httpStatus === 502 && !/private-message|feishu-private/.test(error.message));
  }
  f.api.im.message.reply = async () => { throw new Error(secret); };
  await assert.rejects(f.client.replyProgress(frame(), "private-message"), /飞书发送消息失败/);
});

test("stopping an in-flight reply aborts its request and discards unsent answer chunks", async t => {
  const f = fixture(t); await f.client.starting;
  let started;
  const gate = new Promise(resolve => { started = resolve; });
  f.api.im.message.reply = async input => {
    if (JSON.parse(input.data.content).text === "已停止") return { code: 0, data: { message_id: "om_stopped" } };
    const signal = f.client.requestContext.getStore(); started();
    await new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const controller = new AbortController();
  const sending = f.client.replyStream(frame(), "cancel", "未完成".repeat(5000), true, { signal: controller.signal });
  await gate; controller.abort(); await assert.rejects(sending, { name: "AbortError" });
  await f.client.replyStream(frame(), "cancel", "已停止", true);
});

test("notifier routes proactive messages and HTML attachments through Feishu APIs", async t => {
  const { bot } = setup(), f = fixture(t); await f.client.starting;
  notifier.register(bot.id, f.client); t.after(() => notifier.unregister(bot.id));
  await notifier.sendMessage(bot.id, "oc_group", "**结果**\n\n[报告](https://example.com/report)");
  assert.deepEqual(f.calls[0].params, { receive_id_type: "chat_id" });
  assert.match(JSON.parse(f.calls[0].data.content).text, /https:\/\/example.com\/report/);
  const attachment = { filename: "报告.html", buffer: Buffer.from("<html>report</html>") };
  await notifier.replyHtmlFile(bot.id, frame(), attachment);
  await notifier.sendHtmlAttachment(bot.id, "oc_group", attachment);
  assert.equal(f.calls.filter(call => call.kind === "upload").length, 2);
  assert.equal(f.calls[2].data.msg_type, "file"); assert.equal(f.calls[4].data.receive_id, "oc_group");
  await assert.rejects(notifier.sendMessage(bot.id, "yzj-fixed:invalid", "x"), /飞书推送群/);
});

test("BotManager selects Feishu, restarts on secret rotation, and stops disabled/deleted pairings", async t => {
  const { bot } = setup(); const clients = [];
  const manager = new BotManager({ createFeishuClient: () => { const f = fixture(t); clients.push(f.client); return f.client; } });
  t.after(() => manager.stop());
  manager.sync(); await clients[0].starting;
  assert.equal(manager.statuses()[bot.id].connected, true); assert.equal(notifier.clientFor(bot.id), clients[0]);
  manager.sync(); assert.equal(clients.length, 1);
  registry.saveBot({ ...bot, secret: "rotated" }, bot.id); manager.sync(); await clients[1].starting;
  assert.equal(clients[0].stopped, true); assert.equal(clients.length, 2);
  registry.saveBot({ ...bot, enabled: false }, bot.id); manager.sync(); assert.equal(clients[1].stopped, true);
  assert.equal(notifier.clientFor(bot.id), undefined);
});

test("gateway deduplicates tasks, supports /stop and keeps scheduling after an acknowledgement failure", async t => {
  const { bot } = setup(), f = fixture(t); await f.client.starting;
  const schedule = t.mock.method(scheduler, "schedule", () => {});
  t.mock.method(f.client, "replyProgress", async () => { throw new Error("temporary"); });
  await gateway.handleMessage(bot.id, f.client, frame("检查"));
  await gateway.handleMessage(bot.id, f.client, frame("检查"));
  assert.equal(schedule.mock.callCount(), 1); assert.equal(db().prepare("SELECT COUNT(*) AS n FROM wma_tasks").get().n, 1);
  await gateway.handleMessage(bot.id, f.client, frame("/stop", { message_id: "om_stop" }));
  assert.equal(db().prepare("SELECT status FROM wma_tasks").get().status, "cancelled");
  await gateway.handleMessage(bot.id, f.client, frame("/new", { message_id: "om_new" }));
  assert.equal(db().prepare("SELECT command FROM wma_tasks WHERE external_msg_id='om_new'").get().command, "new");
  const key = buildConversationKey(frame().body, registry.pairForBot(bot.id).pairKey);
  const control = taskControl.begin(key, "running");
  await gateway.handleMessage(bot.id, f.client, frame("/stop", { message_id: "om_stop_running" }));
  assert.equal(control.signal.aborted, true); taskControl.finish(key, "running");
});

test("Feishu group commands bind alerts, duty and scheduled tasks to the receiving bot only", async t => {
  const { bot } = setup(), f = fixture(t); await f.client.starting;
  const credential = registry.saveTencentCredential({ name: "Poll", secretId: "AKID_POLL", secretKey: "poll-secret" });
  const alert = alerts.saveIntegration({ name: "RCA", botConfigId: bot.id, credentialId: credential.id, region: "ap-guangzhou" });
  db().prepare("INSERT INTO architecture_watches(id,credential_id,arch_id,arch_name,created_at) VALUES(?,?,?,?,?)").run("watch", credential.id, "arch", "架构", 0);
  const watch = duty.saveSettings("watch", { ...duty.DEFAULTS, enabled: true, botConfigId: bot.id, products: { cvm: { enabled: true, alarms: true } } }, { products: [{ id: "cvm", product: "CVM" }], resources: [] });
  const task = scheduled.save({ name: "定时巡检", botConfigId: bot.id, prompt: "检查", schedule: { kind: "daily", time: "09:00" } });
  assert.throws(() => scheduled.enqueue(task.id), /飞书推送群/);
  for (const command of [`/bind-alert ${alert.bindCode}`, `/bind-watch ${watch.bindCode}`, `/bind-task ${task.bindCode}`]) {
    await gateway.handleMessage(bot.id, f.client, frame(command, { message_id: command, chat_type: "p2p" }));
    assert.match(JSON.parse(f.calls.at(-1).data.content).text, /飞书群/);
    await gateway.handleMessage(bot.id, f.client, frame(command, { message_id: command }));
  }
  assert.equal(alerts.getIntegration(alert.id).targetChatId, "oc_group");
  assert.equal(duty.getSettings("watch").targetChatId, "oc_group");
  assert.equal(scheduled.get(task.id).targetChatId, "oc_group");
  assert.throws(() => scheduled.bindChat(scheduled.get(task.id).bindCode, "wrong-bot", "oc_other"), /不匹配/);
  assert.equal(db().prepare("SELECT COUNT(*) AS n FROM wma_tasks").get().n, 0);
  notifier.register(bot.id, f.client); t.after(() => notifier.unregister(bot.id));
  const run = scheduled.enqueue(task.id);
  await require("../src/scheduled-worker").processPending({ adapter: {
    createConversation: async () => ({ sessionId: "scheduled-feishu" }),
    sendMessage: async (_session, _prompt, delta, options) => {
      assert.equal(options.htmlAttachments, true); delta("**巡检完成**");
      return { stopReason: "end_turn", attachments: [{ filename: "巡检.html", buffer: Buffer.from("<html>ok</html>") }] };
    },
  } });
  assert.equal(scheduled.run(run.id).status, "completed");
  assert.equal(f.calls.at(-1).data.receive_id, "oc_group"); assert.equal(f.calls.at(-1).data.msg_type, "file");
});

for (const showThinking of [true, false]) {
test(`Feishu worker preserves long answers and HTML attachments with progress ${showThinking ? "on" : "off"}`, async t => {
  const { bot, agent } = setup({ showThinking }), f = fixture(t); await f.client.starting;
  notifier.register(bot.id, f.client); t.after(() => notifier.unregister(bot.id));
  const adapter = adapterFor(registry.getAgent(agent.id, { secrets: true }));
  adapter.createConversation = async () => ({ sessionId: "feishu-session" });
  const answer = "详细证据🙂".repeat(2000);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  adapter.sendMessage = async (_session, _prompt, delta, options) => {
    assert.equal(options.htmlAttachments, true); assert.equal(options.messagePrefix, "");
    delta("**正在检查**\n\n"); await gate; delta(answer);
    return { stopReason: "end_turn", attachments: [{ filename: "结果.html", buffer: Buffer.from("<html>ok</html>") }] };
  };
  const { task } = store.enqueueTask({ botConfigId: bot.id, agentConfigId: agent.id, conversationKey: "worker-test", externalMsgId: "worker-test", frame: frame(), command: "message", content: "检查" });
  const running = handleTask(task);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.calls.some(call => call.data.msg_type === "text" && JSON.parse(call.data.content).text.includes("正在检查")), showThinking);
  release(); await running;
  const delivered = f.calls.filter(call => call.data.msg_type === "text").map(call => JSON.parse(call.data.content).text).join("");
  assert.ok(delivered.includes(answer)); assert.equal(delivered.split("正在检查").length, 2);
  assert.equal(db().prepare("SELECT status FROM wma_tasks").get().status, "completed");
});
}

test("admin API creates, edits, tests and deletes Feishu pairings without disclosing App Secret", async t => {
  const { bot } = setup(), f = fixture(t); await f.client.starting;
  registry.deleteBot(bot.id); let syncs = 0;
  const { server } = createServer({ config: { adminUsername: "admin", adminPassword: "test-password", bodyLimitBytes: 10000 }, botManager: { statuses: () => ({}), sync() { syncs++; } } });
  async function request(method, path, body = {}) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, url: path, headers: { host: "test", authorization: `Basic ${Buffer.from("admin:test-password").toString("base64")}` } });
    let result;
    await server.listeners("request")[0](req, { writeHead(status) { result = { status }; }, end(value) { result.body = JSON.parse(value); } });
    return result;
  }
  const created = await request("POST", "/api/admin/bots", { ...bot, secret }); assert.equal(created.status, 201);
  notifier.register(created.body.id, f.client); t.after(() => notifier.unregister(created.body.id));
  const path = `/api/admin/bots/${created.body.id}`;
  assert.equal((await request("PUT", path, { ...created.body, secret: "", name: "Updated" })).status, 200);
  assert.deepEqual(await request("POST", `${path}/test`), { status: 200, body: { ok: true, mode: "connection" } });
  const state = await request("GET", "/api/admin/state"); assert.doesNotMatch(JSON.stringify([created, state]), /feishu-private/);
  assert.equal((await request("DELETE", path)).status, 200); assert.equal(syncs, 3);
});

test("real SDK request formatting handles tokens, message envelopes and unwrapped file uploads", async t => {
  const lark = require("@larksuiteoapi/node-sdk"), requests = [];
  t.mock.method(lark.defaultHttpInstance, "request", async request => {
    requests.push(request);
    if (request.url.includes("tenant_access_token")) return { code: 0, tenant_access_token: "test-token", expire: 7200 };
    if (request.url.endsWith("/bot/v3/info")) return { code: 0, bot: { open_id: botOpenId } };
    if (request.url.endsWith("/im/v1/files")) return { code: 0, data: { file_key: "file_sdk" } };
    return { code: 0, data: { message_id: "om_sdk" } };
  });
  const f = fixture(t, { api: undefined }); await f.client.starting;
  assert.equal(f.client.isConnected, true); assert.deepEqual(f.errors, []);
  await f.client.replyProgress(frame(), "你好");
  assert.equal((await f.client.uploadMedia(Buffer.from("<html>ok</html>"), { filename: "r.html" })).media_id, "file_sdk");
  const reply = requests.find(request => request.url.endsWith("/reply"));
  assert.equal(reply.headers.Authorization, "Bearer test-token"); assert.equal(reply.timeout, 30000); assert.equal(reply.maxRedirects, 0);
  assert.equal(reply.signal.aborted, false); assert.equal(JSON.parse(reply.data.content).text, "你好");
  f.client.disconnect(); assert.equal(reply.signal.aborted, true);
});
