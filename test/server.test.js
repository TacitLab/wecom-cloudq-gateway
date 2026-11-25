"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { authenticated, createServer, secureEqual } = require("../server");

test("constant-time credential comparison handles different lengths", () => {
  assert.equal(secureEqual("same", "same"), true);
  assert.equal(secureEqual("short", "longer"), false);
});

test("admin endpoint accepts only configured Basic credentials", () => {
  const config = { adminUsername: "admin", adminPassword: "correct horse" };
  const valid = Buffer.from("admin:correct horse").toString("base64");
  const invalid = Buffer.from("admin:wrong").toString("base64");
  assert.equal(authenticated({ headers: { authorization: `Basic ${valid}` } }, config), true);
  assert.equal(authenticated({ headers: { authorization: `Basic ${invalid}` } }, config), false);
  assert.equal(authenticated({ headers: {} }, config), false);
});

function frameServer(t) {
  const webDist = fs.mkdtempSync(path.join(os.tmpdir(), "sre-one-frame-test-"));
  t.after(() => fs.rmSync(webDist, { recursive: true, force: true }));
  fs.writeFileSync(path.join(webDist, "index.html"), "<!doctype html><title>Admin</title>");
  for (const file of ["diagram-frame.html", "diagram-frame.css", "diagram-frame.js"]) {
    fs.copyFileSync(path.join(__dirname, "../web/public", file), path.join(webDist, file));
  }
  return createServer({ webDist, config: { adminUsername: "admin", adminPassword: "test-password" },
    botManager: { statuses: () => [] } }).server;
}

async function adminGet(server, url, password = "test-password") {
  const headers = { host: "gateway.test" };
  if (password !== null) headers.authorization = `Basic ${Buffer.from(`admin:${password}`).toString("base64")}`;
  let response;
  await server.listeners("request")[0]({ url, method: "GET", headers }, {
    writeHead(status, responseHeaders) { response = { status, headers: responseHeaders }; },
    end(body) { response.body = String(body); },
  });
  return response;
}

test("authenticated diagram frame includes its renderer without further credentialed requests", async t => {
  const server = frameServer(t);
  const frame = await adminGet(server, "/admin/diagram-frame.html");
  assert.equal(frame.status, 200);
  assert.equal(frame.headers["Content-Type"], "text/html; charset=utf-8");
  assert.equal(frame.headers["Cache-Control"], "no-store");
  assert.equal(frame.headers["X-Frame-Options"], "SAMEORIGIN");
  assert.doesNotMatch(frame.body, /<script\b[^>]*\bsrc=|<link\b[^>]*\brel="stylesheet"/i);
  assert.doesNotMatch(frame.body, /test-password|Authorization:|SecretKey/);
  assert.match(frame.body, /<style>[^]*#canvas/);
  assert.ok(frame.body.indexOf('id="canvas"') < frame.body.indexOf('<script>'));
  const scripts = [...frame.body.matchAll(/<script>([^]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  const hash = crypto.createHash("sha256").update(scripts[0][1]).digest("base64");
  const policy = frame.headers["Content-Security-Policy"];
  assert.equal(policy.match(/script-src ([^;]+)/)[1], `'sha256-${hash}'`);
  for (const directive of ["default-src 'none'", "connect-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'", "sandbox allow-scripts"]) {
    assert.ok(policy.split('; ').includes(directive), directive);
  }
  assert.doesNotMatch(policy, /allow-same-origin/);
  const metaPolicy = frame.body.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)[1];
  assert.equal(policy, `${metaPolicy}; frame-ancestors 'self'; sandbox allow-scripts`);
  const admin = await adminGet(server, "/admin/");
  assert.equal(admin.status, 200);
  assert.equal(admin.headers["X-Frame-Options"], "DENY");
  assert.match(admin.headers["Content-Security-Policy"], /script-src 'self';/);
});

test("diagram documents, assets and admin APIs still require valid Basic credentials", async t => {
  const server = frameServer(t);
  for (const url of ["/admin/", "/admin/diagram-frame.html", "/admin/diagram-frame.css", "/admin/diagram-frame.js", "/api/admin/state"]) {
    for (const password of [null, "wrong-password"]) {
      const response = await adminGet(server, url, password);
      assert.equal(response.status, 401, url);
      assert.match(response.headers["WWW-Authenticate"], /^Basic /);
      assert.deepEqual(JSON.parse(response.body), { error: "Authentication required" });
    }
  }
});
