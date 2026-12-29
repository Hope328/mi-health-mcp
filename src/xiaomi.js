import {
  buildEncryptedParams,
  decryptResponse,
} from "./crypto.js";

export const TOKEN_KEY = "mi_fitness_token";
// Keep the legacy credential intact for rollback.
export const VERIFIED_KEY = TOKEN_KEY + ":verified";
export const LOGIN_SESSION_KEY = "mi_fitness_login_session";

const XIAOMI_QR_LOGIN_URL = "https://account.xiaomi.com/longPolling/loginUrl";
const STS_HEALTH_URL = "https://sts-hlth.io.mi.com/healthapp/sts";
const HEALTH_API_BASE = "https://hlth.io.mi.com";
const SERVICE_SID = "miothealth";

// Own-account data endpoints. The relatives/* endpoints are for querying
// OTHER people's shared data; querying your own uid there fails with
// -4002001 (non-relative), and get_relative_list returns [] for a
// self-only account (verified live 2026-12-12). Self queries must use
// data/* and must NOT send relative_uid.
const SELF_AGGREGATED_PATH = "/app/v1/data/get_aggregated_fitness_data_by_time";

const API_USER_AGENT = "Android-12-3.53.1-vivo-V2284A";
const LOGIN_USER_AGENT =
  "Dalvik/2.1.0 (Linux; U; Android 12; V2284A Build/ab8c0d1.1) " +
  "APP/mi.health APPV/353001 MK/VjIyODRB " +
  "SDKV/5.3.0.release.68 CPN/com.mi.health PassportSDK/";

const MAX_RESPONSE_BYTES = 1024 * 1024;
// Brisbane is UTC+10 year-round (Queensland has no daylight saving),
// so a fixed +10h offset is correct for date boundaries here.
// Previously CST (UTC+8): dates/sleep near midnight were cut a day early.
const BRISBANE_OFFSET_SECONDS = 10 * 60 * 60;

export class XiaomiError extends Error {}

export class XiaomiAuthError extends XiaomiError {
  constructor(message, { authExpired = true } = {}) {
    super(message);
    this.authExpired = authExpired;
  }
}

export class XiaomiApiError extends XiaomiError {
  constructor(message, { code = null, authExpired = false } = {}) {
    super(message);
    this.code = code;
    this.authExpired = authExpired;
  }
}

function requireKv(env) {
  if (!env?.MI_HEALTH_KV) {
    throw new XiaomiError("MI_HEALTH_KV 未绑定");
  }
  return env.MI_HEALTH_KV;
}

async function readTextLimited(response, maxBytes = MAX_RESPONSE_BYTES) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new XiaomiApiError("小米接口响应过大");
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

function parseMiResponse(text) {
  const body = text.startsWith("&&&START&&&")
    ? text.slice("&&&START&&&".length)
    : text;
  try {
    return JSON.parse(body);
  } catch {
    throw new XiaomiApiError("小米登录响应不是有效 JSON");
  }
}

function parseEmbeddedValue(value) {
  if (value && typeof value === "object") return value;
  if (typeof value === "number") return value;
  if (typeof value !== "string" || value.length === 0) return {};
  try {
    return JSON.parse(value);
  } catch {
    return {};
  }
}

function randomDeviceId() {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return `an_${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function getSetCookieValues(headers) {
  if (typeof headers.getSetCookie === "function") {
    return headers.getSetCookie();
  }
  const combined = headers.get("set-cookie");
  return combined ? [combined] : [];
}

function extractCookies(headers) {
  const cookies = {};
  for (const header of getSetCookieValues(headers)) {
    const pattern = /(?:^|,\s*)([^=;,\s]+)=([^;,\s]*)/g;
    let match;
    while ((match = pattern.exec(header)) !== null) {
      const [, name, value] = match;
      if (!["path", "expires", "domain", "samesite", "max-age"].includes(name.toLowerCase())) {
        cookies[name] = value;
      }
    }
  }
  return cookies;
}

function cookieHeader(cookies) {
  return Object.entries(cookies)
    .filter(([, value]) => value !== undefined && value !== null && value !== "")
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

function assertXiaomiUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new XiaomiApiError("小米登录返回了无效 URL");
  }
  const allowedHost =
    url.protocol === "https:" && !url.username && !url.password && !url.port &&
    (url.hostname === "xiaomi.com" ||
      url.hostname.endsWith(".xiaomi.com") ||
      url.hostname === "mi.com" ||
      url.hostname.endsWith(".mi.com"));
  if (!allowedHost) throw new XiaomiApiError("小米登录返回了不受信任的 URL");
  return url;
}

// Only explicit authentication failures can poison a whole session.
// 403 is a denied request. A free-text error may refer to an unrelated token.
function authFailure(code) {
  return [401, 70001, 70002, 70014].includes(code);
}

export async function loadToken(env) {
  const kv = requireKv(env);
  const raw = (await kv.get(VERIFIED_KEY)) ?? (await kv.get(TOKEN_KEY));
  if (!raw) return null;
  let token;
  try {
    token = JSON.parse(raw);
    if (!token || typeof token !== "object" || Array.isArray(token)) throw new TypeError();
  } catch {
    throw new XiaomiError("KV 中的登录凭证损坏");
  }
  // KV outages must not be misdiagnosed as corrupted credentials.
  if (token.auth_state === "expired") {
    token.expiry_source = "stored_state";
  } else if (await kv.get(expiryKey(token))) {
    token.auth_state = "expired";
    token.expiry_source = "local_marker";
  }
  return token;
}

// Never rewrite the credential pointer on failure. A delayed request may
// still be using a previous generation, even after a successful QR login.
function expiryKey(token) {
  return TOKEN_KEY + ":expired:" + (token.generation || token.updated_at || "legacy");
}

export async function markTokenExpired(env, key) {
  if (!key) return;
  await requireKv(env).put(key, "1", { expirationTtl: 86400 * 30 });
}

export async function getAuthStatus(env) {
  const token = await loadToken(env);
  const credential_fields = Object.fromEntries(
    ["pass_token", "device_id", "user_id", "c_user_id"].map(key => [
      key, typeof token?.[key] === "string" ? Boolean(token[key].trim()) :
        Number.isSafeInteger(token?.[key]) && token[key] > 0,
    ]),
  );
  if (!token) {
    return {
      token_present: false,
      status: "missing",
      credential_fields,
      updated_at: null,
      message: "尚未登录，请调用 health_login_start",
    };
  }

  const complete = Boolean(
    token.user_id && token.service_token && token.ssecurity,
  );
  return {
    token_present: true,
    status: complete ? token.auth_state || "valid" : "incomplete",
    expiry_source: token.auth_state === "expired" ? token.expiry_source : null,
    credential_fields,
    updated_at: token.updated_at || null,
    last_checked_at: token.last_checked_at || null,
    message:
      token.auth_state === "expired"
        ? "本地记录已标记过期，未向小米重新验证"
        : complete
          ? "本地凭证完整，本次未联网验证"
          : "凭证不完整，请重新扫码登录",
  };
}

async function requireActiveToken(env) {
  const token = await loadToken(env);
  if (!token?.user_id || !token?.service_token || !token?.ssecurity) {
    throw new XiaomiAuthError("尚未登录，请先调用 health_login_start", {
      authExpired: false,
    });
  }
  if (token.auth_state === "expired") {
    throw new XiaomiAuthError("凭证已过期，请重新扫码登录");
  }
  return token;
}

async function encryptedRequest(fetchImpl, token, method, path, params) {
  const encrypted = await buildEncryptedParams(
    method,
    path,
    token.ssecurity,
    params,
  );
  const url = new URL(path, HEALTH_API_BASE);
  const headers = {
    "User-Agent": API_USER_AGENT,
    region_tag: "cn",
    handleparams: "true",
    Cookie: cookieHeader({
      cUserId: token.c_user_id,
      serviceToken: token.service_token,
    }),
  };
  const options = { method, headers, redirect: "manual" };

  if (method === "GET") {
    for (const [name, value] of Object.entries(encrypted)) {
      url.searchParams.set(name, value);
    }
  } else {
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    options.body = new URLSearchParams(encrypted).toString();
  }

  const response = await fetchImpl(url, options);
  if (!response.ok) await response.body?.cancel().catch(() => {});
  if (response.status === 401) {
    throw new XiaomiAuthError(`小米鉴权失败（HTTP ${response.status}）`);
  }
  if (!response.ok) {
    throw new XiaomiApiError("小米接口请求失败", {code: response.status});
  }

  const body = await readTextLimited(response);
  let result;
  try {
    result = await decryptResponse(token.ssecurity, encrypted._nonce, body);
  } catch {
    throw new XiaomiApiError("小米接口响应解密失败");
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new XiaomiApiError("小米接口响应格式异常");
  }

  const code = upstreamCode(result);
  if (code !== 0) {
    throw new XiaomiApiError(
      `小米接口错误（code=${Number.isFinite(code) ? code : "unknown"}）`,
      {
        code: Number.isFinite(code) ? code : null,
        authExpired: authFailure(code),
      },
    );
  }
  return result;
}

function responseResult(response) {
  return response?.result && typeof response.result === "object"
    ? response.result
    : {};
}

// Query ONLY the logged-in account holder via the self data endpoints.
// There is deliberately no relatives-list lookup and no fallback to a
// family member: the credential in KV is the account holder's own, and
// data/* endpoints return that account's data without relative_uid.
async function selfToken(env) {
  const token = await requireActiveToken(env);
  const rawUid = String(token.user_id ?? "");
  const relativeUid = /^\d+$/.test(rawUid) && Number.isSafeInteger(Number(rawUid)) ? Number(rawUid) : rawUid;
  return { token, relativeUid };
}

async function selfRequest(fetchImpl, token, path, params) {
  try {
    return await encryptedRequest(fetchImpl, token, "GET", path, params);
  } catch (error) {
    if (error?.authExpired) error.expiryMarker = expiryKey(token);
    throw error;
  }
}

export async function getLatestHealth(env, fetchImpl = fetch) {
  // Use a single credential snapshot. Stop immediately on the first failure.
  const self = await selfToken(env);
  const now = Date.now();
  const steps = await readSeries(self, "steps", 2, fetchImpl, now);
  const sleep = await readSeries(self, "sleep", 2, fetchImpl, now);
  const heart = await readSeries(self, "heart_rate", 2, fetchImpl, now);
  const last = (series) => series.data[series.data.length - 1] || null;
  const data = {};
  if (last(steps)) data.steps = last(steps);
  if (last(sleep)) data.sleep = last(sleep);
  if (last(heart)) data.heart_rate = last(heart);
  return {
    relative_uid: steps.relative_uid,
    is_self: true,
    latest_data_time: Math.max(
      last(steps)?.time || 0,
      last(sleep)?.time || 0,
      last(heart)?.time || 0,
    ),
    data,
    message:
      Object.keys(data).length === 0
        ? "暂无睡眠、心率或步数数据（设备可能未佩戴或尚未同步）"
        : undefined,
  };
}

function brisbaneTodayWindow(now, days) {
  const shifted = new Date(now + BRISBANE_OFFSET_SECONDS * 1000);
  const utcMidnight = Date.UTC(
    shifted.getUTCFullYear(),
    shifted.getUTCMonth(),
    shifted.getUTCDate(),
  );
  const end =
    Math.floor(utcMidnight / 1000) - BRISBANE_OFFSET_SECONDS + 86400 - 1;
  return { start: end - 86400 * days + 1, end };
}

function brisbaneDate(timestamp) {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  return new Date((timestamp + BRISBANE_OFFSET_SECONDS) * 1000)
    .toISOString()
    .slice(0, 10);
}

function normalizeSeriesItem(item) {
  const time = Number(item?.time || 0);
  const value = parseEmbeddedValue(item?.value);
  const data =
    value && typeof value === "object" && !Array.isArray(value)
      ? value
      : { value };
  return { ...data, date: brisbaneDate(time), time };
}

export async function getHealthSeries(
  env,
  metric,
  days,
  fetchImpl = fetch,
  now = Date.now(),
) {
  return readSeries(await selfToken(env), metric, days, fetchImpl, now);
}

async function readSeries({ token, relativeUid }, metric, days, fetchImpl, now) {
  const { start, end } = brisbaneTodayWindow(now, days);
  const response = await selfRequest(
    fetchImpl,
    token,
    SELF_AGGREGATED_PATH,
    {
      key: metric,
      tag: "daily_report",
      start_time: start,
      end_time: end,
      limit: days,
    },
  );
  const items = responseResult(response).data_list;
  if (!Array.isArray(items)) throw new XiaomiApiError("本人健康数据格式异常");
  const data = items
    .map(normalizeSeriesItem)
    .sort((left, right) => left.time - right.time);

  return {
    relative_uid: relativeUid,
    is_self: true,
    metric,
    days,
    data,
    message:
      data.length === 0
        ? "暂无数据（设备可能未佩戴或尚未同步）"
        : undefined,
  };
}

function upstreamCode(data) {
  const code = data?.code;
  if (typeof code === "string" && !/^-?\d+$/.test(code.trim())) return null;
  if (typeof code !== "number" && typeof code !== "string") return null;
  return Number.isSafeInteger(Number(code)) ? Number(code) : null;
}

function qrFailure(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return "invalid_response";
  // Successful legacy QR responses can omit code entirely.
  if (!Object.hasOwn(data, "code")) return null;
  const code = upstreamCode(data);
  if (code === null) return "invalid_code";
  return code === 0 ? null : "upstream_error";
}

function failure(stage, outcome, http = null, code = null) {
  return {
    status: "failed",
    diagnostics: { stage, outcome, http_status: http, upstream_code: code },
    message: "登录未完成，未替换凭证。请勿自动重试。",
  };
}

function sessionKey(session) {
  return LOGIN_SESSION_KEY + ":closed:" + (session.id || session.created_at);
}

async function closed(env, session) {
  return Boolean(await requireKv(env).get(sessionKey(session)));
}

async function closeSession(env, session) {
  // A late poll must not delete a newer session. Let the QR record expire by TTL.
  await requireKv(env).put(sessionKey(session), "1", { expirationTtl: 600 });
}

export async function startQrLogin(env, fetchImpl = fetch, now = Date.now(), { force = false } = {}) {
  const existing = force ? null : await loadLoginSession(env);
  if (existing?.login_url && existing.long_polling_url &&
      Date.parse(existing.expires_at) > now && !(await closed(env, existing))) {
    assertXiaomiUrl(existing.login_url);
    return { status: "pending", loginUrl: existing.login_url, expires_at: existing.expires_at, reused: true };
  }
  const deviceId = randomDeviceId();
  const url = new URL(XIAOMI_QR_LOGIN_URL);
  const params = {
    _qrsize: "480",
    qs: `%3Fsid%3D${SERVICE_SID}%26_json%3Dtrue`,
    callback: STS_HEALTH_URL,
    _hasLogo: "false",
    sid: SERVICE_SID,
    serviceParam: "",
    _locale: "zh_CN",
    _dc: String(now),
  };
  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, value);
  }

  const response = await fetchImpl(url, {
    method: "GET",
    redirect: "manual",
    headers: {
      "User-Agent": LOGIN_USER_AGENT,
      "Content-Type": "application/x-www-form-urlencoded",
      Cookie: `deviceId=${deviceId}`,
    },
  });
  const body = await readTextLimited(response);
  if (!response.ok) {
    throw new XiaomiApiError(`获取扫码登录地址失败（HTTP ${response.status}）`);
  }
  const data = parseMiResponse(body);
  const issue = qrFailure(data);
  if (issue) return failure("start", issue, response.status, upstreamCode(data));
  if (!data.loginUrl || !data.lp) {
    throw new XiaomiApiError("获取扫码登录地址失败：响应缺少 loginUrl 或 lp");
  }
  assertXiaomiUrl(data.loginUrl);
  assertXiaomiUrl(data.lp);

  const timeoutSeconds = Math.max(
    1,
    Math.min(Number(data.timeout) || 300, 300),
  );
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + timeoutSeconds * 1000).toISOString();
  const session = {
    id: crypto.randomUUID(),
    login_url: data.loginUrl,
    long_polling_url: data.lp,
    device_id: deviceId,
    cookies: {
      deviceId,
      ...extractCookies(response.headers),
    },
    created_at: createdAt,
    expires_at: expiresAt,
  };
  await requireKv(env).put(LOGIN_SESSION_KEY, JSON.stringify(session), {
    expirationTtl: Math.ceil(timeoutSeconds) + 60,
  });

  return {
    status: "pending",
    reused: false,
    loginUrl: data.loginUrl,
    expires_at: expiresAt,
    message: "请将 loginUrl 渲染为二维码并用小米账号 App 扫描",
  };
}

async function loadLoginSession(env) {
  const raw = await requireKv(env).get(LOGIN_SESSION_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    throw new XiaomiError("KV 中的扫码登录会话损坏，请重新发起登录");
  }
}

async function extractServiceToken(fetchImpl, location, cookies) {
  const url = assertXiaomiUrl(location);
  const response = await fetchImpl(url, {
    method: "GET",
    redirect: "manual",
    headers: {
      "User-Agent": LOGIN_USER_AGENT,
      Cookie: cookieHeader(cookies),
    },
  });
  await response.body?.cancel();
  checkExchange(response);
  const responseCookies = extractCookies(response.headers);
  const redirect = response.headers.get("location");
  let serviceToken = responseCookies.serviceToken;
  if (redirect) {
    const next = assertXiaomiUrl(new URL(redirect, url));
    serviceToken ||= next.searchParams.get("serviceToken");
  }
  if (!serviceToken?.trim()) throw new XiaomiApiError("未取得新的登录凭证");
  return { serviceToken, cookies: { ...cookies, ...responseCookies } };
}

function checkExchange(response) {
  if (!response.ok && ![301, 302, 303, 307, 308].includes(response.status)) {
    throw new XiaomiApiError("登录回调失败", { code: response.status });
  }
}

async function exchangeSts(fetchImpl, deviceId, cookies, now) {
  const url = new URL(STS_HEALTH_URL);
  const params = {
    d: deviceId,
    ticket: "0",
    pwd: "0",
    p_ts: String(now),
    fid: "0",
    p_lm: "2",
    p_ur: "CN",
  };
  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, value);
  }
  const response = await fetchImpl(url, {
    method: "GET",
    redirect: "manual",
    headers: { "User-Agent": LOGIN_USER_AGENT, Cookie: cookieHeader(cookies) },
  });
  await response.body?.cancel();
  checkExchange(response);
}

export async function pollQrLogin(env, fetchImpl = fetch, now = Date.now(), { continuous = false } = {}) {
  const session = await loadLoginSession(env);
  if (!session) return { status: "missing" };
  const deadline = Date.parse(session.expires_at);
  if (!Number.isFinite(deadline) || deadline <= now) return { status: "expired" };
  if (await closed(env, session)) return { status: "closed" };

  const started = Date.now();
  const clock = () => now + (Date.now() - started);
  const active = async () => {
    const current = await loadLoginSession(env);
    return current && sessionKey(current) === sessionKey(session) &&
      current.long_polling_url === session.long_polling_url && !(await closed(env, session));
  };
  const stop = async (result) => {
    await closeSession(env, session);
    return result;
  };
  let stage = "poll";
  let http = null;
  try {
    const wait = Math.max(1, Math.min(continuous ? 300000 : 25000, deadline - clock()));
    const response = await fetchImpl(assertXiaomiUrl(session.long_polling_url), {
      method: "GET", redirect: "manual",
      headers: { "User-Agent": LOGIN_USER_AGENT, Cookie: cookieHeader(session.cookies || {}) },
      signal: AbortSignal.timeout(wait),
    });
    http = response.status;
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return stop(failure(stage, "http_error", http));
    }
    const data = parseMiResponse(await readTextLimited(response));
    if (clock() >= deadline) return stop({ status: "expired" });
    const issue = qrFailure(data);
    if (issue) return stop(failure(stage, issue, http, upstreamCode(data)));
    if (data.status === "pending" && !data.ssecurity && !data.location && !data.userId) {
      return { status: "pending", diagnostics: { stage, outcome: "waiting" } };
    }
    const nonempty = value => typeof value === "string" && Boolean(value.trim());
    if (!nonempty(data.ssecurity) || !nonempty(data.location) ||
        !(nonempty(data.userId) || (Number.isSafeInteger(data.userId) && data.userId > 0))) {
      return stop(failure(stage, "incomplete", http, upstreamCode(data)));
    }
    if (!(await active())) return { status: "superseded" };
    const prior = await loadToken(env);
    if (prior?.user_id && String(prior.user_id) !== String(data.userId)) {
      return stop(failure(stage, "account_mismatch"));
    }
    const cookies = {
      ...session.cookies, ...extractCookies(response.headers),
      deviceId: session.device_id, userId: String(data.userId), passToken: data.passToken || "",
    };
    stage = "callback";
    const extracted = await extractServiceToken(fetchImpl, data.location, cookies);
    stage = "sts";
    await exchangeSts(fetchImpl, session.device_id, extracted.cookies, clock());
    const token = {
      user_id: String(data.userId), c_user_id: data.cUserId || extracted.cookies.cUserId || "",
      service_token: extracted.serviceToken, ssecurity: data.ssecurity,
      pass_token: data.passToken || "", device_id: session.device_id,
      generation: crypto.randomUUID(), auth_state: "valid",
      updated_at: new Date(clock()).toISOString(), last_error: null,
    };

    // A successful callback alone does not prove that miothealth accepts the session.
    stage = "verify_steps";
    const probe = await readSeries({ token, relativeUid: token.user_id }, "steps", 1, fetchImpl, clock());
    token.last_checked_at = new Date(clock()).toISOString();
    stage = "commit";
    if (clock() >= deadline) return stop({ status: "expired" });
    if (!(await active())) return { status: "superseded" };
    const latest = await loadToken(env);
    if (latest?.generation !== prior?.generation || latest?.updated_at !== prior?.updated_at) {
      return stop({ status: "superseded" });
    }
    await closeSession(env, session);
    await requireKv(env).put(VERIFIED_KEY, JSON.stringify(token));
    return { status: "success", updated_at: token.updated_at, steps_records: probe.data.length };
  } catch (error) {
    if (stage === "poll" && ["TimeoutError", "AbortError"].includes(error?.name)) {
      return {
        status: clock() >= deadline ? "expired" : "timeout",
        diagnostics: { stage, outcome: "timeout" },
      };
    }
    const status = ["callback", "sts"].includes(stage) ? error?.code : null;
    const outcome = error?.authExpired ? "auth_rejected" :
      stage === "verify_steps" && error instanceof XiaomiApiError && error.code === 403 ? "access_denied" :
      stage === "verify_steps" && error instanceof XiaomiApiError && error.code === 429 ? "rate_limited" :
      error instanceof XiaomiError ? "invalid_response" : "request_failed";
    return stop(failure(stage, outcome, status));
  }
}
