"use strict";

const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const { IncrementalTextReply, markdownToText, splitText } = require("./yunzhijia-text");
const { fixedTarget } = require("./bot-target");

// Protocol reference: kingdee/openclaw-yzj (ws-url, websocket-client-helpers,
// inbound-dispatcher). The URL is a credential; never log it or return it in state.
function parseSendMsgUrl(value) {
  let url;
  try { url = new URL(String(value || "").trim()); } catch {
    throw new Error("Invalid 云之家 Webhook 地址，请粘贴机器人提供的完整地址");
  }
  const domains = ["yunzhijia.com", "yunzhijia.cn", "kdweibo.com", "kdweibo.cn"];
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash
    || !domains.some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`))
    || !["/gateway/robot/webhook/send", "/robot/send"].includes(url.pathname)) {
    throw new Error("Invalid 云之家 Webhook 地址，请使用云之家官方 HTTPS 机器人发送地址");
  }
  const tokens = url.searchParams.getAll("yzjtoken");
  const token = tokens[0]?.trim();
  if (tokens.length !== 1 || !token || token.length > 2000 || /\s/.test(token)) {
    throw new Error("Invalid 云之家 Webhook 地址，必须包含有效的 yzjtoken");
  }
  url.searchParams.set("yzjtoken", token);
  // Normalize aliases of the same endpoint so it cannot be paired twice.
  const identity = `${url.hostname.replace(/^www\./, "")}:${token}`;
  const botId = `yzj:${crypto.createHash("sha256").update(identity).digest("hex")}`;
  return { sendMsgUrl: url.href, origin: url.origin, botId,
    wsUrl: `wss://${url.host}/xuntong/websocket?yzjtoken=${encodeURIComponent(token)}` };
}

function parseMessage(payload, botType = "personal") {
  const msg = payload?.type?.toLowerCase?.() === "robotmessage" ? payload.msg : payload;
  if (!msg || typeof msg !== "object" || typeof msg.type !== "number"
    || !["robotId", "operatorOpenid", "msgId"].every(key => typeof msg[key] === "string" && msg[key].trim())
    || typeof msg.content !== "string") return null;
  return {
    headers: { req_id: msg.msgId },
    body: {
      aibotid: msg.robotId, msgid: msg.msgId,
      chattype: botType === "group" ? "group" : "single", chatid: msg.robotId,
      from: { userid: msg.operatorOpenid },
      msgtype: msg.type === 2 ? "text" : "unsupported",
      text: { content: msg.type === 2 ? msg.content : "" },
      yunzhijia: { groupType: msg.groupType, operatorName: String(msg.operatorName || "").slice(0, 100) },
    },
  };
}

// Persist routing from the binding command, never from the last message seen.
// The endpoint fingerprint prevents a credential rotation from redirecting an
// existing subscription to a different robot. No Webhook secret is stored here.
function notificationTarget(bot, frame) {
  const message = frame.body;
  if (!message?.aibotid || !message.from?.userid || !message.yunzhijia
    || (frame.headers?.yunzhijia_binding && frame.headers.yunzhijia_binding !== bot.botId)) {
    throw new Error("云之家绑定消息无效，请重新发送绑定指令");
  }
  const target = { binding: bot.botId, botType: bot.yunzhijiaBotType || "personal", robotId: message.aibotid,
    // Follow the official reply routing: groupType 3 needs no recipient override.
    openId: message.yunzhijia.groupType === 3 ? "" : message.from.userid };
  return {
    id: `yzj-target:${Buffer.from(JSON.stringify(target)).toString("base64url")}`,
    name: target.botType === "group" ? `云之家群聊 · ${bot.name}` : `云之家个人会话 · ${message.yunzhijia.operatorName || bot.name}`,
  };
}

function sendError(message) {
  const error = new Error(message);
  // Expose a useful, sanitized upstream error to the admin UI rather than 500.
  error.httpStatus = 502;
  return error;
}

function responseError(result, endpoint, payload) {
  // Only inspect business error fields. Never serialize the response: it may
  // contain credentials, recipient IDs or an echo of the message being sent.
  const code = result?.errorCode ?? result?.errcode ?? result?.code;
  const safeCode = /^-?\d{1,12}$/.test(String(code)) ? String(code) : "";
  const detail = [result?.error, result?.errorMessage, result?.errmsg, result?.message, result?.msg]
    .find(value => typeof value === "string" && value.trim());
  if (!detail) return `${safeCode ? `业务码 ${safeCode}；` : ""}${result?.success === false ? "云之家拒绝发送消息" : "云之家返回格式无法识别，未确认消息发送成功"}`;
  let safeDetail = detail;
  const url = new URL(endpoint.sendMsgUrl);
  const secrets = [endpoint.sendMsgUrl, ...[...url.searchParams].filter(([key]) => /token|secret|key/i.test(key)).map(([, value]) => value), payload.content, payload.param?.replySummary,
    ...(payload.notifyParams || []).flatMap(item => item.values || [])].filter(value => typeof value === "string" && value.length);
  for (const secret of secrets.sort((a, b) => b.length - a.length)) {
    for (const value of new Set([secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)])) {
      safeDetail = safeDetail.split(value).join("[已隐藏]");
    }
  }
  safeDetail = safeDetail.replace(/(?:https?|wss?):\/\/[^\s<>"']+/gi, "[地址已隐藏]")
    .replace(/(?:yzjtoken|token|secret|authorization)\s*[=:]\s*[^\s,;，；]+/gi, "[凭据已隐藏]")
    .replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 240);
  return `${safeCode ? `业务码 ${safeCode}；` : ""}${safeDetail}`;
}

class YunzhijiaClient extends EventEmitter {
  get canSendMessages() { return !this.stopped; }
  constructor(bot, options = {}) {
    super();
    this.endpoint = parseSendMsgUrl(bot.sendMsgUrl);
    this.botType = bot.yunzhijiaBotType || "personal";
    this.socketFactory = options.socketFactory || (url => new WebSocket(url));
    this.fetch = options.fetch || globalThis.fetch;
    this.socket = null;
    this.stopped = true;
    this.isConnected = false;
    this.attempt = 0;
    this.seen = new Map();
    this.replies = new Map();
  }

  connect() {
    if (!this.stopped) return;
    this.stopped = false;
    this.abort = new AbortController();
    this.openSocket();
  }

  openSocket() {
    if (this.stopped) return;
    let socket;
    try { socket = this.socketFactory(this.endpoint.wsUrl); } catch {
      this.reconnect("云之家连接失败，请检查网络与 Webhook 地址"); return;
    }
    this.socket = socket;
    const current = () => !this.stopped && this.socket === socket;
    this.connectTimer = setTimeout(() => {
      if (current()) this.reconnect("云之家连接超时");
    }, 15000);
    this.connectTimer.unref?.();
    socket.addEventListener("open", () => {
      if (!current()) return;
      clearTimeout(this.connectTimer);
      this.isConnected = true;
      this.lastActivity = Date.now();
      this.invalidFrames = 0;
      // Authentication is supplied in the WebSocket handshake URL, as in the
      // official plugin. A rejected/closed connection immediately becomes offline.
      this.emit("authenticated");
      this.heartbeat = setInterval(() => {
        if (!current()) return;
        if (Date.now() - this.lastActivity >= 45000) { this.reconnect("云之家心跳超时"); return; }
        try { socket.send(JSON.stringify({ cmd: "ping" })); } catch { this.reconnect("云之家心跳发送失败"); }
      }, 15000);
      this.heartbeat.unref?.();
    });
    socket.addEventListener("message", event => {
      if (!current()) return;
      try { this.receive(event.data); } catch { this.reconnect("云之家消息连接异常"); }
    });
    socket.addEventListener("error", () => { if (current()) this.reconnect("云之家连接异常，请检查网络与 Webhook 地址"); });
    socket.addEventListener("close", () => { if (current()) this.reconnect("云之家连接已断开，请确认机器人仍有效"); });
  }

  receive(data) {
    if (typeof data !== "string" || Buffer.byteLength(data) > 1024 * 1024) return;
    let payload;
    try { payload = JSON.parse(data); } catch { payload = data.trim().toLowerCase(); }
    const control = typeof payload === "string" ? payload
      : String(payload?.cmd || (typeof payload?.type === "string" ? payload.type : "") || payload?.event || "").toLowerCase();
    // Do not send an acknowledgement before recognizing a valid protocol frame.
    const frame = parseMessage(payload, this.botType);
    const isControl = typeof payload === "string" ? ["ping", "pong"].includes(control) : Boolean(control && control !== "robotmessage");
    if (!frame && !isControl) {
      if (++this.invalidFrames >= 3) this.reconnect("云之家消息格式无法识别，请确认使用对话机器人");
      return;
    }
    if (control === "close" || (control === "auth" && (payload.success === false || (payload.code != null && Number(payload.code) !== 0)))) {
      this.reconnect("云之家认证失败，请更新 Webhook 地址"); return;
    }
    this.lastActivity = Date.now();
    this.attempt = 0;
    this.invalidFrames = 0;
    if (payload?.needAck === true && Number.isSafeInteger(payload.seq)) this.socket.send(JSON.stringify({ cmd: "ack", seq: payload.seq }));
    if (control === "ping") this.socket.send(JSON.stringify({ cmd: "pong" }));
    if (!frame) return;
    frame.headers.yunzhijia_binding = this.endpoint.botId;
    const key = frame.body.msgid;
    const now = Date.now();
    // Also dedupe commands, which do not enter the persistent task queue.
    for (const [id, time] of this.seen) { if (now - time < 86400000) break; this.seen.delete(id); }
    if (this.seen.has(key)) return;
    this.seen.set(key, now);
    if (this.seen.size > 10000) this.seen.delete(this.seen.keys().next().value);
    this.emit("message", frame);
  }

  reconnect(reason) {
    if (this.stopped || this.reconnectTimer) return;
    this.closeSocket();
    const delay = [1000, 2000, 5000, 10000, 30000, 60000][Math.min(this.attempt++, 5)];
    this.emit("disconnected", reason);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) { this.emit("reconnecting", this.attempt); this.openSocket(); }
    }, delay);
    this.reconnectTimer.unref?.();
  }

  closeSocket() {
    clearTimeout(this.connectTimer);
    clearInterval(this.heartbeat);
    const socket = this.socket;
    this.socket = null;
    this.isConnected = false;
    try { socket?.close(); } catch { /* The socket may still be connecting. */ }
  }

  disconnect() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.abort?.abort();
    this.replies.clear();
    this.closeSocket();
  }

  async replyStream(frame, streamId, content, finish, options = {}) {
    if (!content) return false;
    const key = `${frame.body?.msgid}:${streamId}`;
    const now = Date.now();
    for (const [id, reply] of this.replies) if (now - reply.touchedAt > 3600000) this.replies.delete(id);
    if (!this.replies.has(key)) {
      if (this.replies.size >= 1000) this.replies.delete(this.replies.keys().next().value);
      this.replies.set(key, new IncrementalTextReply());
    }
    const reply = this.replies.get(key);
    reply.touchedAt = now;
    return reply.update(content, finish, chunk => this.sendText(frame, chunk, options));
  }

  async replyProgress(frame, content, options = {}) {
    for (const chunk of splitText(markdownToText(content))) await this.sendText(frame, chunk, options);
  }

  async sendText(frame, content, { signal } = {}) {
    signal?.throwIfAborted();
    if (this.stopped || !this.isConnected) throw new Error("云之家 Bot 尚未连接");
    if (frame.headers?.yunzhijia_binding && frame.headers.yunzhijia_binding !== this.endpoint.botId) {
      throw new Error("云之家机器人凭据已变更，旧任务无法发送到新的机器人");
    }
    const message = frame.body;
    if (!message?.from?.userid || !message.msgid) throw new Error("Invalid 云之家回复目标");
    const payload = {
      msgtype: 2, content,
      // Preserve the official plugin's routing semantics without treating
      // groupType as a reliable indicator of the configured conversation scope.
      notifyParams: message.yunzhijia?.groupType === 3 ? [] : [{ type: "openIds", values: [message.from.userid] }],
      paramType: 3,
      param: { replyMsgId: message.msgid, replyTitle: "", isReference: true,
        replySummary: String(message.text?.content || "").slice(0, 500), replyPersonName: message.yunzhijia?.operatorName || "" },
    };
    return this.postMessage(payload, signal);
  }

  async sendMessage(chatId, message) {
    let target;
    const fixed = fixedTarget({ platform: "yunzhijia", botId: this.endpoint.botId, yunzhijiaBotType: this.botType });
    if (chatId.startsWith("yzj-fixed:")) {
      if (chatId !== fixed.id) throw new Error("云之家机器人配置已变更，旧任务已停止推送，请重新执行");
      target = { binding: this.endpoint.botId, botType: this.botType, openId: "" };
    } else {
    try {
      if (!chatId.startsWith("yzj-target:")) throw new Error();
      target = JSON.parse(Buffer.from(chatId.slice(11), "base64url").toString("utf8"));
      if (!target.robotId || typeof target.openId !== "string") throw new Error();
    } catch { throw new Error("云之家推送会话无效，请重新绑定"); }
    }
    if (target.binding !== this.endpoint.botId || target.botType !== this.botType) {
      throw new Error("云之家机器人配置已变更，请解除旧会话绑定并重新绑定");
    }
    const content = message.msgtype === "text" ? message.text?.content : markdownToText(message.markdown?.content || "");
    for (const chunk of splitText(content)) {
      // A fixed Webhook already selects the recipient. Match the official
      // outbound payload: only supply notifyParams for an explicit override.
      const payload = { msgtype: 2, content: chunk };
      if (target.openId) payload.notifyParams = [{ type: "openIds", values: [target.openId] }];
      await this.postMessage(payload);
    }
  }

  async postMessage(payload, signal) {
    signal?.throwIfAborted();
    if (this.stopped) throw new Error("云之家 Bot 已停用");
    let response, result;
    try {
      response = await this.fetch(this.endpoint.sendMsgUrl, { method: "POST", redirect: "error",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
        signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(10000), ...(signal ? [signal] : [])]) });
    } catch {
      signal?.throwIfAborted();
      throw sendError("云之家回复失败，请检查网络与机器人配置");
    }
    try {
      result = await response.json();
    } catch {
      signal?.throwIfAborted();
      throw sendError(`云之家回复失败（HTTP ${response.status}）：返回内容不是有效 JSON，未确认消息发送成功`);
    }
    if (!response.ok || result?.success !== true) {
      throw sendError(`云之家回复失败（HTTP ${response.status}）：${responseError(result, this.endpoint, payload)}`);
    }
  }
}

module.exports = { YunzhijiaClient, notificationTarget, parseMessage, parseSendMsgUrl, splitText };
