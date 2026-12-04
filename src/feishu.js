"use strict";

const { EventEmitter } = require("node:events");
const { AsyncLocalStorage } = require("node:async_hooks");
const { setTimeout: delay } = require("node:timers/promises");
const lark = require("@larksuiteoapi/node-sdk");
const { IncrementalTextReply, markdownToText, splitText } = require("./yunzhijia-text");

function validateAppId(value) {
  if (!/^cli_[0-9a-fA-F]{16}$/.test(value)) throw new Error("Invalid 飞书 App ID，请填写企业自建应用的 App ID");
  return value;
}

function parseMessage(event, appId, botOpenId) {
  const data = event?.event || event, message = data?.message, sender = data?.sender;
  if (sender?.sender_type !== "user" || ![sender.sender_id?.open_id, message?.message_id, message?.chat_id]
    .every(value => typeof value === "string" && value.trim()) || !["p2p", "group"].includes(message.chat_type)) return null;
  const mentions = Array.isArray(message.mentions) ? message.mentions : [];
  // Even if an administrator grants all group messages, only respond to @this bot.
  if (message.chat_type === "group" && !mentions.some(item => botOpenId && item?.id?.open_id === botOpenId)) return null;
  let content;
  try { content = JSON.parse(message.content); } catch { return null; }
  let text = "";
  if (message.message_type === "text" && typeof content?.text === "string") text = content.text;
  if (message.message_type === "post") {
    const post = content?.content ? content : content?.zh_cn || content?.en_us;
    if (Array.isArray(post?.content)) {
      text = [post.title || "", ...post.content.filter(Array.isArray).map(line => line.filter(item => item && typeof item === "object").map(item => {
        if (item.tag === "text" || item.tag === "md") return item.text || "";
        if (item.tag === "a") return `${item.text || ""} ${item.href || ""}`;
        if (item.tag === "at") return item.user_id === botOpenId ? "" : `@${item.user_name || item.user_id}`;
        return "";
      }).join(""))].filter(Boolean).join("\n");
    }
  }
  for (const mention of mentions) {
    if (typeof mention?.key !== "string" || !mention.key) continue;
    text = text.split(mention.key).join(mention.id?.open_id === botOpenId ? "" : `@${mention.name || mention.id?.open_id || "用户"}`);
  }
  return {
    headers: { req_id: message.message_id, feishu_app_id: appId },
    body: { aibotid: appId, msgid: message.message_id, chatid: message.chat_id,
      chattype: message.chat_type === "group" ? "group" : "single",
      from: { userid: sender.sender_id.open_id }, msgtype: text.trim() ? "text" : "unsupported",
      text: { content: text.trim() } },
  };
}

// SDK errors/logs can contain Authorization headers, App Secret and message bodies.
// Only expose a numeric business code with an actionable local description.
function apiError(error, action) {
  const code = error?.response?.data?.code ?? error?.code;
  const suffix = /^\d+$/.test(String(code)) ? `（业务码 ${code}）` : "";
  const result = new Error(`飞书${action}失败${suffix}，请检查应用凭据、权限、发布状态及网络`);
  result.httpStatus = 502;
  return result;
}

class FeishuClient extends EventEmitter {
  constructor(bot, options = {}) {
    super();
    this.appId = validateAppId(bot.botId);
    this.secret = bot.secret;
    this.options = options;
    this.stopped = true;
    this.seen = new Map();
    this.replies = new Map();
    this.sendChain = Promise.resolve();
    this.nextSendAt = 0;
    this.requestContext = new AsyncLocalStorage();
  }

  get isConnected() { return !this.stopped && this.ws?.getConnectionStatus().state === "connected"; }
  get canSendMessages() { return !this.stopped && Boolean(this.botOpenId); }

  connect() {
    if (!this.stopped) return;
    this.stopped = false;
    this.botOpenId = undefined;
    this.abort = new AbortController();
    // Keep SDK logging silent; sanitized failures are surfaced through BotManager.
    const logger = Object.fromEntries(["trace", "debug", "info", "warn", "error"].map(key => [key, () => {}]));
    const request = config => lark.defaultHttpInstance.request({ ...config, timeout: 30000, maxRedirects: 0,
      signal: this.requestContext.getStore() || this.abort.signal });
    const httpInstance = { request, get: (url, config) => request({ ...config, url, method: "GET" }),
      post: (url, data, config) => request({ ...config, url, data, method: "POST" }) };
    const config = { appId: this.appId, appSecret: this.secret, domain: lark.Domain.Feishu, logger, httpInstance };
    this.api = this.options.api || new lark.Client(config);
    const generation = this.abort;
    const current = () => !this.stopped && this.abort === generation;
    let attempt = 0;
    const open = async () => {
      if (!current()) return;
      const opening = ++attempt;
      const active = () => current() && opening === attempt;
      const failed = error => {
        if (!active()) return;
        this.ws?.close({ force: true });
        this.emit("error", apiError(error, "连接"));
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => { if (current()) { this.emit("reconnecting", 1); void open(); } }, 30000);
        this.retryTimer.unref?.();
      };
      try {
        const identity = await this.api.request({ method: "GET", url: "/open-apis/bot/v3/info" });
        if (!active()) return;
        if (identity?.code !== 0 || !identity.bot?.open_id) throw identity;
        this.botOpenId = identity.bot.open_id;
        const ready = () => { if (active()) this.emit("authenticated"); };
        const wsConfig = { ...config, autoReconnect: true, handshakeTimeoutMs: 15000,
          wsConfig: { pingTimeout: 30 }, onReady: ready, onReconnected: ready, onError: failed,
          onReconnecting: () => { if (active()) this.emit("reconnecting", 1); } };
        this.ws = this.options.wsFactory ? this.options.wsFactory(wsConfig) : new lark.WSClient(wsConfig);
        const eventDispatcher = new lark.EventDispatcher({ logger }).register({
          // Return immediately so Feishu's three-second acknowledgement deadline
          // does not include the Agent's work or outbound HTTP calls.
          "im.message.receive_v1": data => { if (active()) this.receive(data); },
        });
        await this.ws.start({ eventDispatcher });
      } catch (error) { failed(error); }
    };
    this.starting = open();
  }

  receive(data) {
    if (this.stopped) return;
    const frame = parseMessage(data, this.appId, this.botOpenId);
    if (!frame) return;
    const now = Date.now();
    for (const [id, time] of this.seen) { if (now - time < 86400000) break; this.seen.delete(id); }
    if (this.seen.has(frame.body.msgid)) return;
    this.seen.set(frame.body.msgid, now);
    if (this.seen.size > 10000) this.seen.delete(this.seen.keys().next().value);
    this.emit("message", frame);
  }

  disconnect() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    this.abort?.abort();
    this.ws?.close({ force: true });
    this.replies.clear();
    this.emit("disconnected", "飞书连接已关闭");
  }

  async call(action, operation, signal) {
    signal?.throwIfAborted();
    if (this.stopped) throw new Error("飞书 Bot 尚未连接");
    const combined = signal ? AbortSignal.any([signal, this.abort.signal]) : this.abort.signal;
    try { return await this.requestContext.run(combined, operation); }
    catch (error) { combined.throwIfAborted(); throw apiError(error, action); }
  }

  async send(operation, signal) {
    const queued = this.sendChain.then(() => this.call("发送消息", async () => {
      const activeSignal = this.requestContext.getStore();
      await delay(Math.max(0, this.nextSendAt - Date.now()), undefined, { signal: activeSignal });
      this.nextSendAt = Date.now() + (this.options.sendIntervalMs ?? 300);
      const result = await operation();
      if (result?.code !== 0 || !result.data?.message_id) throw result;
      return result;
    }, signal));
    this.sendChain = queued.catch(() => {});
    return queued;
  }

  replyTarget(frame) {
    if (frame?.headers?.feishu_app_id !== this.appId || !frame.body?.msgid) {
      throw new Error("飞书回复目标无效或应用已变更，旧任务无法发送到新的机器人");
    }
    return frame.body.msgid;
  }

  async replyProgress(frame, content, { signal } = {}) {
    const messageId = this.replyTarget(frame);
    for (const chunk of splitText(markdownToText(content))) {
      await this.send(() => this.api.im.message.reply({ path: { message_id: messageId },
        data: { msg_type: "text", content: JSON.stringify({ text: chunk }) } }), signal);
    }
  }

  replyStream(frame, streamId, content, finish, options = {}) {
    const key = `${this.replyTarget(frame)}:${streamId}`, now = Date.now();
    for (const [id, reply] of this.replies) if (now - reply.touchedAt > 3600000) this.replies.delete(id);
    if (!this.replies.has(key)) {
      if (this.replies.size >= 1000) this.replies.delete(this.replies.keys().next().value);
      this.replies.set(key, new IncrementalTextReply());
    }
    const reply = this.replies.get(key);
    reply.touchedAt = now;
    return reply.update(content, finish, chunk => {
      const messageId = this.replyTarget(frame);
      return this.send(() => this.api.im.message.reply({ path: { message_id: messageId },
        data: { msg_type: "text", content: JSON.stringify({ text: chunk }) } }), options.signal);
    });
  }

  async sendMessage(chatId, message) {
    if (!/^oc_[\w-]+$/.test(chatId)) throw new Error("Invalid 飞书推送群无效，请重新绑定");
    const content = message.msgtype === "text" ? message.text?.content : markdownToText(message.markdown?.content || "");
    for (const text of splitText(content)) {
      await this.send(() => this.api.im.message.create({ params: { receive_id_type: "chat_id" },
        data: { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }) } }));
    }
  }

  async uploadMedia(buffer, { filename }) {
    const file = await this.call("上传文件", () => this.api.im.file.create({
      data: { file_type: "stream", file_name: filename, file: buffer },
    }));
    // Unlike message APIs, the SDK unwraps file.create's response.data.
    if (!file?.file_key) throw apiError(file, "上传文件");
    return { media_id: file.file_key };
  }

  replyMedia(frame, _type, fileKey) {
    const messageId = this.replyTarget(frame);
    return this.send(() => this.api.im.message.reply({ path: { message_id: messageId },
      data: { msg_type: "file", content: JSON.stringify({ file_key: fileKey }) } }));
  }

  sendMediaMessage(chatId, _type, fileKey) {
    if (!/^oc_[\w-]+$/.test(chatId)) throw new Error("Invalid 飞书推送群无效，请重新绑定");
    return this.send(() => this.api.im.message.create({ params: { receive_id_type: "chat_id" },
      data: { receive_id: chatId, msg_type: "file", content: JSON.stringify({ file_key: fileKey }) } }));
  }
}

module.exports = { FeishuClient, parseMessage, validateAppId };
