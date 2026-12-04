"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { Readable } = require("node:stream");
const { gunzipSync } = require("node:zlib");
process.env.ADMIN_PASSWORD = "test-password";
process.env.SQLITE_PATH = ":memory:";
const { createPairingService, SCOPES } = require("../src/feishu-pairing");
const { closeDatabase } = require("../src/database");
const registry = require("../src/registry");
const { createServer } = require("../server");
const credentials = { client_id: "cli_1234567890abcdef", client_secret: "private-app-secret", user_info: { tenant_brand: "feishu", open_id: "private-user" } };
const qr = { url: "https://accounts.feishu.cn/confirm?ticket=test-ticket", expireIn: 600 };
const flush = () => new Promise(setImmediate);

function fixture(t, options = {}) {
  const calls = [];
  const service = createPairingService({ registerAppImpl: input => new Promise((resolve, reject) => {
    calls.push({ input, resolve, reject }); input.onQRCodeReady(qr);
  }), ...options });
  t.after(() => service.stop());
  return { service, calls };
}
test.afterEach(() => closeDatabase());

test("QR sessions request only bot messaging scopes and never expose device codes or credentials", async t => {
  const { service, calls } = fixture(t);
  const session = await service.createSession({ name: "巡检助手" });
  assert.ok(session.pairingId); assert.equal(session.authUrl, qr.url);
  assert.equal(calls[0].input.createOnly, true);
  assert.deepEqual(calls[0].input.addons, { preset: false, scopes: { tenant: SCOPES }, events: { items: { tenant: ["im.message.receive_v1"] } } });
  assert.equal(calls[0].input.appPreset.name, "巡检助手");
  calls[0].resolve(credentials); await flush();
  const status = service.getSessionStatus(session.pairingId);
  assert.equal(status.status, "paired"); assert.equal(status.botId, credentials.client_id);
  assert.doesNotMatch(JSON.stringify([session, status]), /client_secret|private-app-secret|private-user|device_code/);
});

test("failed saves retain credentials, successful completion consumes them and repeated completion is idempotent", async t => {
  const { service, calls } = fixture(t), session = await service.createSession();
  assert.throws(() => service.completeSession(session.pairingId, () => {}), error => error.httpStatus === 409);
  calls[0].resolve(credentials); await flush();
  assert.throws(() => service.completeSession(session.pairingId, () => { throw new Error("Invalid Agent"); }), /Invalid Agent/);
  assert.equal(service.getSessionStatus(session.pairingId).status, "paired");
  let saves = 0;
  const save = data => { saves++; assert.equal(data.secret, credentials.client_secret); return { id: "saved", name: "巡检" }; };
  assert.deepEqual(service.completeSession(session.pairingId, save), { id: "saved", name: "巡检" });
  assert.deepEqual(service.completeSession(session.pairingId, save), { id: "saved", name: "巡检" });
  assert.equal(saves, 1); assert.equal(service.getSessionStatus(session.pairingId).botConfigId, "saved");
  assert.equal(service.getSessionStatus(session.pairingId).botId, undefined);
});

test("cancellation stops polling and ignores credentials arriving after the form was closed", async t => {
  const { service, calls } = fixture(t), session = await service.createSession();
  service.cancelSession(session.pairingId); service.cancelSession(session.pairingId);
  assert.equal(calls[0].input.signal.aborted, true);
  calls[0].resolve(credentials); await flush();
  assert.deepEqual(service.getSessionStatus(session.pairingId), { status: "expired" });
  assert.throws(() => service.completeSession(session.pairingId, () => {}), error => error.httpStatus === 410);
});

test("QR expiry and credential retention deadlines apply even without client polling", async t => {
  let now = Date.now();
  const { service, calls } = fixture(t, { now: () => now });
  const expired = await service.createSession(); now += 601000;
  assert.equal(service.getSessionStatus(expired.pairingId).status, "expired"); assert.equal(calls[0].input.signal.aborted, true);
  const paired = await service.createSession(); calls[1].resolve(credentials); await flush();
  now += 601000;
  assert.throws(() => service.completeSession(paired.pairingId, () => assert.fail("must not save expired credentials")), error => error.httpStatus === 410);
});

test("denied, expired and network failures return useful messages without upstream secrets", async t => {
  for (const [code, expected] of [["access_denied", "denied"], ["expired_token", "expired"], ["network", "failed"]]) {
    const { service, calls } = fixture(t), session = await service.createSession();
    calls[0].reject({ code, description: "private-app-secret device-code" }); await flush();
    const status = service.getSessionStatus(session.pairingId);
    assert.equal(status.status, expected); assert.ok(status.message); assert.doesNotMatch(JSON.stringify(status), /private|device-code/);
    assert.equal(calls[0].input.signal.aborted, true);
  }
});

test("malformed QR URLs, Lark accounts and incomplete credentials cannot become valid pairings", async t => {
  const bad = fixture(t, { registerAppImpl: async input => { input.onQRCodeReady({ ...qr, url: "https://accounts.feishu.cn.evil.test/secret" }); return credentials; } });
  await assert.rejects(bad.service.createSession(), /扫码信息无效/);
  for (const result of [{ ...credentials, client_secret: "" }, { ...credentials, client_id: "bad" }, { ...credentials, user_info: { tenant_brand: "lark" } }]) {
    const { service, calls } = fixture(t), session = await service.createSession();
    calls[0].resolve(result); await flush(); assert.equal(service.getSessionStatus(session.pairingId).status, "failed");
  }
  const { service, calls } = fixture(t), session = await service.createSession();
  calls[0].input.onStatusChange({ status: "domain_switched" }); calls[0].resolve(credentials); await flush();
  assert.equal(service.getSessionStatus(session.pairingId).status, "failed"); assert.equal(calls[0].input.signal.aborted, true);
});

test("QR generation timeout aborts the SDK and late results cannot revive the session", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let input;
  const { service } = fixture(t, { registerAppImpl: options => { input = options; return new Promise(() => {}); } });
  const creating = service.createSession();
  const rejected = assert.rejects(creating, error => error.httpStatus === 410);
  await flush(); t.mock.timers.tick(15000); await rejected;
  assert.equal(input.signal.aborted, true); input.onQRCodeReady(qr);
});

test("admin scan APIs require authentication and save real Agent references without returning secrets", async t => {
  const { service, calls } = fixture(t); let syncs = 0;
  const agent = registry.saveAgent({ name: "SRE", agentId: "remote-agent", credentialConfigId: registry.saveWmaCredential({ name: "WMA", secretId: "AKID_test", secretKey: "test-secret" }).id });
  const { server } = createServer({ config: { adminUsername: "admin", adminPassword: "test-password", bodyLimitBytes: 10000 }, feishuPairing: service, botManager: { statuses: () => ({}), sync() { syncs++; } } });
  async function request(method, url, body = {}, authenticated = true) {
    const req = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, url, headers: { host: "test", ...(authenticated ? { authorization: `Basic ${Buffer.from("admin:test-password").toString("base64")}` } : {}) } });
    let result;
    await server.listeners("request")[0](req, { writeHead(status) { result = { status }; }, end(value) { result.body = JSON.parse(value); } });
    return result;
  }
  assert.equal((await request("POST", "/api/admin/feishu-pairing", {}, false)).status, 401); assert.equal(calls.length, 0);
  const created = await request("POST", "/api/admin/feishu-pairing", { name: "扫码助手" }); assert.equal(created.status, 201);
  const path = `/api/admin/feishu-pairing/${created.body.pairingId}`;
  assert.equal((await request("POST", `${path}/complete`)).status, 409);
  calls[0].resolve(credentials); await flush();
  assert.equal((await request("GET", path)).body.status, "paired");
  assert.equal((await request("POST", `${path}/complete`, { agentConfigId: "missing", name: "扫码助手" })).status, 404);
  const input = { name: "扫码助手", agentConfigId: agent.id, groupSessionScope: "user", showThinking: false };
  const saved = await request("POST", `${path}/complete`, input); assert.equal(saved.status, 201);
  assert.equal(saved.body.platform, "feishu"); assert.equal(saved.body.agentConfigId, agent.id); assert.equal(saved.body.groupSessionScope, "user");
  assert.equal(registry.getBot(saved.body.id, { secrets: true }).secret, credentials.client_secret);
  assert.equal((await request("POST", `${path}/complete`, input)).body.id, saved.body.id);
  assert.equal(registry.listBots().length, 1); assert.equal(syncs, 2);
  assert.doesNotMatch(JSON.stringify([created, saved, await request("GET", path)]), /private-app-secret|client_secret|private-user/);
  assert.equal((await request("DELETE", path)).status, 200); assert.equal((await request("GET", path)).body.status, "expired");
});

test("official SDK builds a QR creation URL and exchanges the device code server-side", async t => {
  const sdk = require("@larksuiteoapi/node-sdk"), requests = [];
  t.mock.method(sdk.defaultHttpInstance, "post", async (url, body) => {
    requests.push({ url, body });
    const params = new URLSearchParams(body);
    return params.get("action") === "begin" ? { device_code: "private-device-code", verification_uri_complete: qr.url, expires_in: 600, interval: 5 } : credentials;
  });
  const service = createPairingService(); t.after(() => service.stop());
  const session = await service.createSession({ name: "SRE" }); await flush();
  const url = new URL(session.authUrl), addons = JSON.parse(gunzipSync(Buffer.from(url.searchParams.get("addons"), "base64url")).toString());
  assert.equal(url.searchParams.get("createOnly"), "true"); assert.equal(url.searchParams.get("name"), "SRE");
  assert.deepEqual(addons.scopes.tenant, SCOPES); assert.equal(addons.preset, false);
  assert.equal(requests.length, 2); assert.equal(new URLSearchParams(requests[1].body).get("device_code"), "private-device-code");
  assert.equal(service.getSessionStatus(session.pairingId).status, "paired");
  assert.doesNotMatch(JSON.stringify(session), /private-device-code|private-app-secret/);
});
