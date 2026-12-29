import assert from "node:assert/strict";
import test from "node:test";

import {
  computeSignedNonce,
  decryptData,
  encryptData,
} from "../src/crypto.js";
import { createWorker } from "../src/index.js";
import {
  LOGIN_SESSION_KEY,
  VERIFIED_KEY,
  getAuthStatus,
  TOKEN_KEY,
} from "../src/xiaomi.js";

const AUTH_TOKEN = "test-mcp-bearer";
const SSECURITY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=";

class MemoryKv {
  constructor(initial = {}) {
    this.values = new Map(Object.entries(initial));
  }

  async get(key) {
    return this.values.get(key) ?? null;
  }

  async put(key, value) {
    this.values.set(key, value);
  }

  async delete(key) {
    this.values.delete(key);
  }
}

function tokenRecord(overrides = {}) {
  return {
    user_id: "account-user",
    c_user_id: "c-user-secret",
    service_token: "service-token-secret",
    ssecurity: SSECURITY,
    pass_token: "pass-token-secret",
    device_id: "an_test",
    auth_state: "valid",
    updated_at: "2026-08-24T08:00:00.000Z",
    last_checked_at: null,
    last_error: null,
    ...overrides,
  };
}

function envWithKv(kv = new MemoryKv()) {
  return { AUTH_TOKEN, MI_HEALTH_KV: kv };
}

function mcpRequest(body, bearer = AUTH_TOKEN) {
  const headers = { "Content-Type": "application/json" };
  if (bearer !== null) headers.Authorization = `Bearer ${bearer}`;
  return new Request("https://worker.example/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function callMcp(worker, env, body, bearer = AUTH_TOKEN) {
  const response = await worker.fetch(mcpRequest(body, bearer), env);
  const json = response.status === 202 ? null : await response.json();
  return { response, json };
}

function encryptedApiMock(routes) {
  const calls = [];
  const fetchImpl = async (input, options = {}) => {
    const url = new URL(input);
    calls.push({ url, options });
    const route = routes[url.pathname];
    if (!route) throw new Error(`unexpected network request: ${url}`);
    const payload = typeof route === "function" ? await route(url, options) : route;
    if (payload instanceof Response) return payload;

    const form =
      options.method === "POST"
        ? new URLSearchParams(options.body)
        : url.searchParams;
    const nonce = form.get("_nonce");
    assert.ok(nonce, "encrypted Xiaomi request includes _nonce");
    const signedNonce = await computeSignedNonce(SSECURITY, nonce);
    const ciphertext = await encryptData(
      signedNonce,
      JSON.stringify(payload),
    );
    return new Response(ciphertext, { status: 200 });
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}

test("MCP endpoint rejects missing and invalid Bearer tokens", async () => {
  const worker = createWorker({ fetchImpl: async () => assert.fail("no network") });
  const env = envWithKv();

  const missing = await worker.fetch(mcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, null), env);
  assert.equal(missing.status, 401);

  const invalid = await worker.fetch(mcpRequest({ jsonrpc: "2.0", id: 1, method: "initialize" }, "wrong"), env);
  assert.equal(invalid.status, 401);
});

test("initialize, tools/list, and initialized notification follow JSON-RPC", async () => {
  const worker = createWorker({ fetchImpl: async () => assert.fail("no network") });
  const env = envWithKv();

  const initialized = await callMcp(worker, env, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2024-11-05" },
  });
  assert.equal(initialized.response.status, 200);
  assert.equal(initialized.json.result.serverInfo.name, "mi-health-mcp");
  assert.deepEqual(initialized.json.result.capabilities, {
    tools: { listChanged: false },
  });

  const listed = await callMcp(worker, env, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
  });
  assert.deepEqual(
    listed.json.result.tools.map((tool) => tool.name),
    [
      "health_latest",
      "health_sleep",
      "health_heart",
      "health_steps",
      "health_metric",
      "health_auth_status",
      "health_login_start",
      "health_login_poll",
    ],
  );

  const notification = await callMcp(worker, env, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notification.response.status, 202);
  assert.equal(notification.json, null);
});

test("health_auth_status reports metadata without exposing credentials", async () => {
  const kv = new MemoryKv({
    [TOKEN_KEY]: JSON.stringify(tokenRecord()),
  });
  const worker = createWorker({ fetchImpl: async () => assert.fail("no network") });
  const result = await callMcp(worker, envWithKv(kv), {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "health_auth_status", arguments: {} },
  });

  const status = JSON.parse(result.json.result.content[0].text);
  assert.deepEqual(status, {
    token_present: true,
    status: "valid",
    credential_fields: { pass_token: true, device_id: true, user_id: true, c_user_id: true },
    updated_at: "2026-08-24T08:00:00.000Z",
    last_checked_at: null,
    expiry_source: null,
    message: "本地凭证完整，本次未联网验证",
  });
  assert.doesNotMatch(JSON.stringify(result.json), /service-token-secret|pass-token-secret|c-user-secret/);
});

test("health_latest reads only the signed-in account and returns only available metrics", async () => {
  const kv = new MemoryKv({
    [TOKEN_KEY]: JSON.stringify(tokenRecord()),
  });
  const fetchImpl = encryptedApiMock({
    "/app/v1/data/get_aggregated_fitness_data_by_time": async url => {
      const nonce = url.searchParams.get("_nonce");
      const signed = await computeSignedNonce(SSECURITY, nonce);
      const params = JSON.parse(await decryptData(signed, url.searchParams.get("data")));
      assert.equal("relative_uid" in params, false);
      const rows = {
        steps: [],
        sleep: [{ time: 1787500800, value: '{"total_duration":455}' }],
        heart_rate: [{ time: 1787558300, value: '{"bpm":72}' }],
      };
      return { code: 0, result: { data_list: rows[params.key] } };
    },
  });
  const worker = createWorker({ fetchImpl });
  const result = await callMcp(worker, envWithKv(kv), {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "health_latest", arguments: {} },
  });
  const value = JSON.parse(result.json.result.content[0].text);

  assert.equal(value.relative_uid, "account-user");
  assert.equal(value.data.sleep.total_duration, 455);
  assert.equal(value.data.heart_rate.bpm, 72);
  assert.equal("steps" in value.data, false);
  assert.equal("weight" in value.data, false);
  assert.equal(fetchImpl.calls.length, 3);
  assert.doesNotMatch(JSON.stringify(result.json), /service-token-secret/);
});

test("daily series defaults to seven days, accepts empty data, and rejects over 30", async () => {
  const kv = new MemoryKv({
    [TOKEN_KEY]: JSON.stringify(tokenRecord()),
  });
  const fetchImpl = encryptedApiMock({
    "/app/v1/data/get_aggregated_fitness_data_by_time": {
      code: 0,
      result: { data_list: [] },
    },
  });
  const worker = createWorker({ fetchImpl });
  const valid = await callMcp(worker, envWithKv(kv), {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "health_sleep", arguments: {} },
  });
  const value = JSON.parse(valid.json.result.content[0].text);
  assert.equal(value.days, 7);
  assert.deepEqual(value.data, []);
  assert.match(value.message, /暂无数据/);

  const invalid = await callMcp(worker, envWithKv(kv), {
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "health_steps", arguments: { days: 31 } },
  });
  assert.equal(invalid.json.result.isError, true);
  assert.match(invalid.json.result.content[0].text, /1 到 30/);
});

test("malformed self data must not be reported as an empty series", async () => {
  const kv = new MemoryKv({
    [TOKEN_KEY]: JSON.stringify(tokenRecord()),
  });
  const fetchImpl = encryptedApiMock({
    "/app/v1/data/get_aggregated_fitness_data_by_time": {
      code: 0,
      result: {},
    },
  });
  const worker = createWorker({ fetchImpl });
  const result = await callMcp(worker, envWithKv(kv), {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "health_latest", arguments: {} },
  });

  assert.equal(result.json.result.isError, true);
  assert.match(result.json.result.content[0].text, /本人健康数据格式异常/);
});

test("a Xiaomi 401 marks the stored credential expired", async () => {
  const kv = new MemoryKv({
    [TOKEN_KEY]: JSON.stringify(tokenRecord()),
  });
  const fetchImpl = async () => new Response("unauthorized", { status: 401 });
  const worker = createWorker({ fetchImpl });
  const result = await callMcp(worker, envWithKv(kv), {
    jsonrpc: "2.0",
    id: 8,
    method: "tools/call",
    params: { name: "health_latest", arguments: {} },
  });

  const stored = JSON.parse(await kv.get(TOKEN_KEY));
  assert.deepEqual(stored, tokenRecord());
  assert.equal((await getAuthStatus(envWithKv(kv))).status, "expired");
  assert.equal(result.json.result.isError, true);
  assert.match(result.json.result.content[0].text, /重新扫码登录/);
});

test("QR start and poll store refreshed credentials without returning them", async () => {
  const kv = new MemoryKv();
  const calls = [];
  const fetchImpl = async (input) => {
    const url = new URL(input);
    calls.push(url.toString());

    if (url.pathname === "/longPolling/loginUrl") {
      return new Response(
        `&&&START&&&${JSON.stringify({
          qr: "https://account.xiaomi.com/qr-image",
          loginUrl: "https://account.xiaomi.com/qr-login",
          lp: "https://account.xiaomi.com/long-poll-result",
          timeout: 300,
        })}`,
        {
          status: 200,
          headers: { "Set-Cookie": "sdkVersion=accountsdk-1; Path=/" },
        },
      );
    }
    if (url.pathname === "/long-poll-result") {
      return new Response(
        `&&&START&&&${JSON.stringify({
          ssecurity: SSECURITY,
          userId: "new-user",
          cUserId: "new-c-user-secret",
          passToken: "new-pass-secret",
          location: "https://sts.api.io.mi.com/login-complete?sid=miothealth",
        })}`,
        { status: 200 },
      );
    }
    if (url.pathname === "/login-complete") {
      return new Response(null, {
        status: 302,
        headers: {
          Location: "https://sts.api.io.mi.com/done",
          "Set-Cookie": "serviceToken=new-service-secret; Path=/; HttpOnly",
        },
      });
    }
    if (url.pathname === "/app/v1/data/get_aggregated_fitness_data_by_time") {
      const signed = await computeSignedNonce(SSECURITY, url.searchParams.get("_nonce"));
      const { key } = JSON.parse(await decryptData(signed, url.searchParams.get("data")));
      const value = key === "steps" ? { steps: 123 } : { total_duration: 430 };
      const rows = [{ time: 1787500800, value: JSON.stringify(value) }];
      return new Response(await encryptData(signed, JSON.stringify({code: 0, result: {data_list: rows}})));
    }
    if (url.pathname === "/healthapp/sts") {
      return new Response("ok", { status: 200 });
    }
    throw new Error(`unexpected network request: ${url}`);
  };
  const worker = createWorker({ fetchImpl });
  const env = envWithKv(kv);

  const started = await callMcp(worker, env, {
    jsonrpc: "2.0",
    id: 9,
    method: "tools/call",
    params: { name: "health_login_start", arguments: {} },
  });
  const startValue = JSON.parse(started.json.result.content[0].text);
  assert.equal(startValue.status, "pending");
  assert.equal(startValue.loginUrl, "https://account.xiaomi.com/qr-login");
  assert.ok(await kv.get(LOGIN_SESSION_KEY));

  const polled = await callMcp(worker, env, {
    jsonrpc: "2.0",
    id: 10,
    method: "tools/call",
    params: { name: "health_login_poll", arguments: {} },
  });
  const pollValue = JSON.parse(polled.json.result.content[0].text);
  assert.equal(pollValue.status, "success");
  assert.equal(pollValue.steps_records, 1);
  assert.equal(pollValue.user_id, undefined);
  const again = await callMcp(worker, env, {
    jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "health_login_poll" },
  });
  assert.equal(JSON.parse(again.json.result.content[0].text).status, "closed");
  assert.equal(calls.length, 5);
  for (const [metric, field, expected] of [["steps", "steps", 123], ["sleep", "total_duration", 430]]) {
    const out = await callMcp(worker, env, {
      jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "health_" + metric },
    });
    assert.equal(JSON.parse(out.json.result.content[0].text).data[0][field], expected);
  }
  const stored = JSON.parse(await kv.get(VERIFIED_KEY));
  assert.equal(stored.service_token, "new-service-secret");
  assert.equal(stored.pass_token, "new-pass-secret");
  assert.equal(stored.auth_state, "valid");
  assert.doesNotMatch(
    JSON.stringify({ started: started.json, polled: polled.json }),
    /new-service-secret|new-pass-secret|new-c-user-secret/,
  );
  assert.equal(calls.some((url) => url.includes("/healthapp/sts")), true);
});

const session = () => ({
  id: "test-session", device_id: "test-device", cookies: {},
  login_url: "https://account.xiaomi.com/test-start",
  long_polling_url: "https://account.xiaomi.com/test-poll",
  expires_at: new Date(Date.now() + 120000).toISOString(),
});
const authorized = {
  code: 0, ssecurity: SSECURITY, userId: "account-user",
  location: "https://sts-hlth.io.mi.com/complete",
};
function harness(fetchImpl, initial = session()) {
  const kv = new MemoryKv({
    [LOGIN_SESSION_KEY]: JSON.stringify(initial),
    [TOKEN_KEY]: JSON.stringify(tokenRecord()),
  });
  const calls = [];
  const worker = createWorker({fetchImpl: async (url, options) => {
    calls.push({url, options});
    return fetchImpl(calls.length, kv, url);
  }});
  const run = async (name = "login_poll", args = {}) => {
    const {json} = await callMcp(worker, envWithKv(kv), {
      jsonrpc: "2.0", id: 13, method: "tools/call",
      params: {name: "health_" + name, arguments: args},
    });
    assert.doesNotMatch(JSON.stringify(json), /PRIVATE_MARKER|service-token-secret|pass-token-secret/);
    return JSON.parse(json.result.content[0].text);
  };
  const unchanged = async () => {
    assert.equal(await kv.get(VERIFIED_KEY), null);
    assert.equal(await kv.get(TOKEN_KEY), JSON.stringify(tokenRecord()));
  };
  return {kv, calls, run, unchanged};
}

for (const [label, data, outcome] of [
  ["nonzero despite complete fields", {...authorized, code: 9}, "upstream_error"],
  ["explicit scan rejection", {code: 70086}, "upstream_error"],
  ["empty code", {...authorized, code: ""}, "invalid_code"],
  ["blank code", {...authorized, code: "  "}, "invalid_code"],
  ["null code", {...authorized, code: null}, "invalid_code"],
  ["boolean code", {...authorized, code: false}, "invalid_code"],
  ["missing fields", {code: 0}, "incomplete"],
  ["different account", {...authorized, userId: "other"}, "account_mismatch"],
]) {
  test(label + " stops the session without committing", async () => {
    const h = harness(() => Response.json(data));
    const r = await h.run();
    assert.equal(r.status, "failed");
    assert.equal(r.diagnostics.outcome, outcome);
    assert.equal((await h.run()).status, "closed");
    assert.equal(h.calls.length, 1);
    await h.unchanged();
  });
}

for (const [stage, position] of [["poll",1],["callback",2],["sts",3],["verify_steps",4]]) {
  test(stage + " failure never commits even if a token is attached", async () => {
    const h = harness(i => {
      if (i === position) return new Response("PRIVATE_MARKER", {
        status: i === 4 ? 401 : 500, headers: {"Set-Cookie":"serviceToken=PRIVATE_MARKER"},
      });
      if (i === 1) return Response.json(authorized);
      return new Response(null, {status: 302, headers: {"Set-Cookie":"serviceToken=PRIVATE_MARKER"}});
    });
    const r = await h.run();
    assert.equal(r.status, "failed");
    assert.equal(r.diagnostics.stage, stage);
    assert.equal(h.calls.length, position);
    await h.unchanged();
    assert.equal((await h.run("auth_status")).status, "valid");
  });
}

test("expired QR does not send a request", async () => {
  const h = harness(() => null, {...session(), expires_at: new Date(0).toISOString()});
  assert.equal((await h.run()).status, "expired");
  assert.equal(h.calls.length, 0);
  await h.unchanged();
});
test("explicit pending and timeout are distinct, one fetch per invocation", async t => {
  const waits = [];
  t.mock.method(AbortSignal, "timeout", ms => { waits.push(ms); return new AbortController().signal; });
  const h = harness(i => {
    if (i === 1) return Response.json({status: "pending"});
    throw new DOMException("PRIVATE_MARKER", "TimeoutError");
  });
  assert.equal((await h.run()).status, "pending");
  assert.equal((await h.run("login_poll", {continuous:true})).status, "timeout");
  assert.equal(waits[0], 25000);
  assert.ok(waits[1] > 25000 && waits[1] <= 120000);
  assert.equal(h.calls.length, 2);
  await h.unchanged();
});
test("invalid options rejected before any request", async () => {
  const h = harness(() => null);
  for (const [name,args] of [["login_start",{force:1}],["login_poll",{continuous:"true"}],["login_poll",{x:1}]]) {
    assert.equal((await h.run(name,args)).ok, false);
  }
  assert.equal(h.calls.length, 0);
});
test("active QR reused by default, only explicit force replaces it", async () => {
  const h = harness(() => Response.json({loginUrl: session().login_url, lp: session().long_polling_url}));
  assert.equal((await h.run("login_start")).reused, true);
  assert.equal(h.calls.length, 0);
  assert.equal((await h.run("login_start", {force:true})).reused, false);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].url.searchParams.get("qs"), "%3Fsid%3Dmiothealth%26_json%3Dtrue");
});
test("closed QR never returned again", async () => {
  const h = harness(i => Response.json(i === 1 ? {code:70086} : {loginUrl: session().login_url, lp: session().long_polling_url}));
  await h.run();
  assert.equal((await h.run("login_start")).reused, false);
  assert.equal(h.calls.length, 2);
});
test("late poll cannot replace the next session", async () => {
  const h = harness(async (i,kv) => {
    await kv.put(LOGIN_SESSION_KEY, JSON.stringify({...session(),id:"next"}));
    return Response.json(authorized);
  });
  assert.equal((await h.run()).status, "superseded");
  assert.equal(h.calls.length, 1);
  assert.equal(JSON.parse(await h.kv.get(LOGIN_SESSION_KEY)).id,"next");
  await h.unchanged();
});
test("transport exceptions are redacted and not retried", async () => {
  for (const name of ["login_poll","login_start","steps","sleep"]) {
    const h = harness(() => { throw new Error("PRIVATE_MARKER"); });
    const r = await h.run(name, name === "login_start" ? {force:true} : {});
    assert.ok(r.status === "failed" || r.ok === false);
    assert.equal(h.calls.length, 1);
    await h.unchanged();
  }
});

test("delayed 401 marks only the generation that made the request", async () => {
  const next = tokenRecord({generation:"replacement",updated_at:"2026-12-25T01:00:00Z"});
  const h = harness(async (i,kv) => {
    await kv.put(VERIFIED_KEY, JSON.stringify(next));
    return new Response(null,{status:401});
  });
  await h.run("steps");
  assert.equal(h.calls.length,1);
  assert.equal((await h.run("auth_status")).status,"valid");
  assert.equal(await h.kv.get(VERIFIED_KEY), JSON.stringify(next));
  assert.equal(await h.kv.get(TOKEN_KEY), JSON.stringify(tokenRecord()));
});
test("no account identifier in status, even for a numeric ID", async () => {
  const h = harness(() => null);
  await h.kv.put(TOKEN_KEY, JSON.stringify(tokenRecord({user_id:123456789})));
  const r = await h.run("auth_status");
  assert.equal(r.credential_fields.user_id, true);
  assert.doesNotMatch(JSON.stringify(r),/123456789/);
  assert.equal(h.calls.length, 0);
});
test("QR creation refuses a nonzero code even when a link was supplied", async () => {
  const h = harness(() => Response.json({code:9,loginUrl:session().login_url,lp:session().long_polling_url}));
  const r = await h.run("login_start",{force:true});
  assert.equal(r.status,"failed");
  assert.equal(r.loginUrl, undefined);
  assert.equal(JSON.parse(await h.kv.get(LOGIN_SESSION_KEY)).id, "test-session");
  await h.unchanged();
});

const SERIES = "/app/v1/data/get_aggregated_fitness_data_by_time";
const rpc = (name, extra = {}) => ({
  jsonrpc: "2.0", id: 101, method: "tools/call", params: {name, ...extra},
});

for (const [label, reply, expected] of [
  ["HTTP 403", () => new Response("PRIVATE_MARKER", {status:403}), "access_denied"],
  ["API 403", () => ({ code:403, message:"authentication forbidden PRIVATE_MARKER" }), "access_denied"],
  ["login system unavailable", () => ({ code:503, msg:"登录服务暂时不可用 PRIVATE_MARKER" }), "upstream_error"],
  ["rate limit", () => ({ code:429, message:"token bucket empty PRIVATE_MARKER" }), "rate_limited"],
  ["unrelated expired cursor", () => ({ code:400, message:"cursor expired PRIVATE_MARKER" }), "upstream_error"],
  ["network 503", () => new Response("PRIVATE_MARKER",{status:503}), "upstream_error"],
  ["unknown status", () => ({ code:null, message:"认证服务异常 PRIVATE_MARKER" }), "upstream_error"],
]) {
  test(label + " stops this read without expiring the whole session", async () => {
    const original = JSON.stringify(tokenRecord({generation:"previous"}));
    const kv = new MemoryKv({[VERIFIED_KEY]:original});
    const fetchImpl = encryptedApiMock({[SERIES]:reply});
    const worker = createWorker({fetchImpl});
    const env = envWithKv(kv);
    const {json} = await callMcp(worker, env, rpc("health_steps"));
    assert.equal(json.result.isError,true);
    assert.equal(fetchImpl.calls.length,1);
    assert.equal((await getAuthStatus(env)).status,"valid");
    assert.deepEqual([...kv.values],[[VERIFIED_KEY,original]]);
    assert.doesNotMatch(JSON.stringify(json),/PRIVATE_MARKER|pass-token-secret|service-token-secret/);
    assert.equal(JSON.parse(json.result.content[0].text).reason,expected);
  });
}

for (const name of ["health_login_start","health_login_poll"]) {
  for (const value of [false, 0, "", null]) {
    test(name + " rejects explicit " + JSON.stringify(value) + " before any I/O", async () => {
      let calls = 0;
      const worker = createWorker({fetchImpl:async () => {calls++; throw new Error("unexpected");}});
      const kv = new MemoryKv(name.endsWith("poll") ? {[LOGIN_SESSION_KEY]:JSON.stringify(session())} : {});
      const before = [...kv.values];
      const {json} = await callMcp(worker, envWithKv(kv), rpc(name,{arguments:value}));
      assert.equal(calls,0);
      assert.deepEqual([...kv.values],before);
      assert.equal(json.result.isError,true);
      assert.match(json.result.content[0].text,/arguments/);
    });
  }
  test(name + " accepts omitted arguments", async () => {
    const kv = new MemoryKv({[LOGIN_SESSION_KEY]: JSON.stringify(session())});
    let calls = 0;
    const worker = createWorker({fetchImpl: async () => {
      calls++;
      return Response.json({status:"pending"});
    }});
    const {json} = await callMcp(worker, envWithKv(kv), rpc(name));
    assert.equal(JSON.parse(json.result.content[0].text).status,"pending");
    assert.equal(calls, name.endsWith("poll") ? 1 : 0);
    assert.equal(await kv.get(VERIFIED_KEY), null);
  });
}

for (const source of ["local_marker","stored_state"]) {
  test("status reports " + source + " without reviving or rewriting an expired session", async () => {
    const original = tokenRecord({
      auth_state: source === "stored_state" ? "expired" : "valid",
      generation: "PRIVATE_MARKER",
    });
    const kv = new MemoryKv({[TOKEN_KEY]: JSON.stringify(original)});
    if (source === "local_marker") await kv.put(TOKEN_KEY + ":expired:PRIVATE_MARKER","1");
    const before = [...kv.values];
    let calls = 0;
    const worker = createWorker({fetchImpl: async () => {calls++; throw new Error("unexpected");}});
    const env = envWithKv(kv);
    const {json} = await callMcp(worker,env,rpc("health_auth_status"));
    const result = JSON.parse(json.result.content[0].text);
    assert.equal(result.expiry_source,source);
    assert.equal(result.status,"expired");
    assert.doesNotMatch(JSON.stringify(json),/PRIVATE_MARKER|pass-token-secret|account-user/);
    for (const name of ["health_steps","health_sleep"]) {
      assert.equal((await callMcp(worker,env,rpc(name))).json.result.isError,true);
    }
    assert.equal(calls,0);
    assert.deepEqual([...kv.values],before);
  });
}

for (const code of [401, 70001, 70002, 70014]) {
  test("existing rejection code " + code + " stops later reads of this generation", async () => {
    const kv = new MemoryKv({[VERIFIED_KEY]:JSON.stringify(tokenRecord())});
    const env = envWithKv(kv);
    const fetchImpl = encryptedApiMock({[SERIES]:{code:String(code),message:"PRIVATE_MARKER"}});
    const worker = createWorker({fetchImpl});
    for (const name of ["health_steps","health_sleep"]) {
      const {json} = await callMcp(worker,env,rpc(name));
      assert.equal(json.result.isError,true);
      assert.doesNotMatch(JSON.stringify(json),/PRIVATE_MARKER/);
    }
    assert.equal(fetchImpl.calls.length,1);
    assert.equal((await getAuthStatus(env)).expiry_source,"local_marker");
    assert.equal(await kv.get(VERIFIED_KEY),JSON.stringify(tokenRecord()));
  });
}

for (const [code, reason] of [[403,"access_denied"],[429,"rate_limited"]]) {
  test("post-login check reports " + reason + " without touching the old login", async () => {
    const h = harness(i => {
      if (i === 1) return Response.json(authorized);
      if (i === 4) return new Response("PRIVATE_MARKER", {status:code});
      return new Response(null,{status:302,headers:{"Set-Cookie":"serviceToken=PRIVATE_MARKER"}});
    });
    const result = await h.run();
    assert.equal(result.status,"failed");
    assert.equal(result.diagnostics.stage,"verify_steps");
    assert.equal(result.diagnostics.outcome,reason);
    assert.equal(h.calls.length,4);
    await h.unchanged();
    assert.equal((await h.run("auth_status")).status,"valid");
  });
}
