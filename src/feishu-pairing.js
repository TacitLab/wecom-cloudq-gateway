"use strict";

const crypto = require("node:crypto");
const { AsyncLocalStorage } = require("node:async_hooks");
const { registerApp, defaultHttpInstance } = require("@larksuiteoapi/node-sdk");
const { validateAppId } = require("./feishu");

const READY_TIMEOUT_MS = 15000;
const SAVE_TTL_MS = 10 * 60 * 1000;
const SCOPES = ["im:message.p2p_msg:readonly", "im:message.group_at_msg:readonly", "im:message:send_as_bot", "im:resource"];
const registrationContext = new AsyncLocalStorage();
// registerApp has no per-request transport option. Scope timeout/cancellation to
// this registration call and its polling timers, leaving other SDK traffic alone.
defaultHttpInstance.interceptors.request.use(config => {
  const signal = registrationContext.getStore();
  return signal ? { ...config, signal, timeout: READY_TIMEOUT_MS, maxRedirects: 0 } : config;
});

function failure(message, httpStatus = 400) {
  return Object.assign(new Error(message), { httpStatus });
}

function createPairingService({ registerAppImpl = registerApp, now = Date.now } = {}) {
  const sessions = new Map();

  function remove(id) {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    clearTimeout(session.timer);
    session.credentials = undefined;
    session.controller.abort();
    session.rejectReady(failure("飞书扫码会话已取消或过期，请重新生成二维码", 410));
  }

  function armExpiry(id, session, ttl) {
    clearTimeout(session.timer);
    session.expiresAt = now() + ttl;
    session.timer = setTimeout(() => remove(id), ttl);
    session.timer.unref?.();
  }

  function lookup(id) {
    const session = sessions.get(id);
    if (session && session.expiresAt <= now()) { remove(id); return undefined; }
    return session;
  }

  async function createSession(input = {}) {
    for (const id of sessions.keys()) lookup(id);
    if (sessions.size >= 50) throw failure("扫码会话过多，请稍后重试", 429);
    const name = String(input.name || "SRE One 飞书助手").trim();
    if (!name || name.length > 100) throw failure("Invalid Bot 名称需为 1–100 个字符");
    const id = crypto.randomUUID();
    let resolveReady, rejectReady;
    const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    const session = { status: "pending", controller: new AbortController(), rejectReady, name };
    sessions.set(id, session);
    armExpiry(id, session, READY_TIMEOUT_MS);
    const active = () => lookup(id) === session && session.status === "pending";
    const fail = (status, message) => {
      if (!active()) return;
      session.status = status;
      session.message = message;
      session.credentials = undefined;
      session.controller.abort();
      rejectReady(failure(message, 502));
    };

    // The SDK owns device-code polling and slow_down handling. Only the QR URL
    // and non-sensitive status cross the admin API; credentials remain in memory.
    Promise.resolve().then(() => registrationContext.run(session.controller.signal, () => registerAppImpl({
      domain: "accounts.feishu.cn", source: "sre-one", createOnly: true,
      appPreset: { name, desc: "通过 SRE One 连接团队运维智能体" },
      addons: { preset: false, scopes: { tenant: [...SCOPES] }, events: { items: { tenant: ["im.message.receive_v1"] } } },
      signal: session.controller.signal,
      onQRCodeReady(info) {
        if (!active()) return;
        try {
          const url = new URL(info.url);
          if (url.protocol !== "https:" || url.username || url.password || url.port
            || !(url.hostname === "feishu.cn" || url.hostname.endsWith(".feishu.cn"))) throw new Error();
          const seconds = Number(info.expireIn);
          if (!Number.isFinite(seconds) || seconds <= 0) throw new Error();
          armExpiry(id, session, Math.min(seconds * 1000, 3600000));
          session.qrReady = true;
          resolveReady({ pairingId: id, authUrl: url.href, expiresAt: session.expiresAt });
        } catch { fail("failed", "飞书返回的扫码信息无效，请重新生成二维码"); }
      },
      onStatusChange(info) {
        if (!active()) return;
        if (info.status === "domain_switched") fail("failed", "当前仅支持中国版飞书，请使用飞书账号扫码");
      },
    }))).then(result => {
      if (!active()) return;
      if (result?.user_info?.tenant_brand === "lark") {
        fail("failed", "当前仅支持中国版飞书，请使用飞书账号扫码"); return;
      }
      try {
        if (!session.qrReady) throw new Error();
        validateAppId(result?.client_id);
        if (typeof result.client_secret !== "string" || !result.client_secret.trim() || result.client_secret.length > 2000) throw new Error();
      } catch { fail("failed", "飞书未返回有效的应用凭据，请重新扫码"); return; }
      session.credentials = { botId: result.client_id, secret: result.client_secret };
      session.status = "paired";
      // Give the user time to select an Agent after approving on their phone.
      armExpiry(id, session, SAVE_TTL_MS);
    }).catch(error => {
      // SDK exceptions may contain device codes, credentials or request bodies.
      // Return only locally defined messages; never log the upstream error.
      if (error?.code === "expired_token") fail("expired", "二维码已过期，请重新生成");
      else if (error?.code === "access_denied") fail("denied", "已取消飞书授权，可重新生成二维码再试");
      else fail("failed", "飞书扫码创建失败，请检查网络或重新生成二维码");
    });
    return ready;
  }

  function getSessionStatus(id) {
    const session = lookup(id);
    if (!session) return { status: "expired" };
    return { status: session.status, expiresAt: session.expiresAt,
      ...(session.credentials ? { botId: session.credentials.botId } : {}),
      ...(session.message ? { message: session.message } : {}),
      ...(session.result ? { botConfigId: session.result.id } : {}) };
  }

  function completeSession(id, save) {
    const session = lookup(id);
    if (!session) throw failure("飞书扫码会话已过期，请重新生成二维码", 410);
    if (session.status === "completed") return session.result;
    if (session.status !== "paired") throw failure("请先使用飞书扫码并确认创建机器人", 409);
    // Validation/storage failures retain the credentials for a corrected retry.
    // This callback is synchronous, making save + consumption atomic in-process.
    const result = save({ ...session.credentials, botName: session.name });
    session.result = result;
    session.credentials = undefined;
    session.status = "completed";
    armExpiry(id, session, SAVE_TTL_MS);
    return result;
  }

  return { createSession, getSessionStatus, completeSession, cancelSession: remove,
    stop() { for (const id of sessions.keys()) remove(id); } };
}

module.exports = { ...createPairingService(), createPairingService, SCOPES };
