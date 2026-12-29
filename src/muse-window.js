// Hope OS companion. Mount before the general app router. Never proxy a password form.
import {syncFitnessDays} from "./muse-daily.js";
const miWindowPath = "/mi-fitness";
const miWindowCookie = "__Host-mi-fitness";
const miWindowHeaders = {
  "Cache-Control":"private, no-store", "Referrer-Policy":"no-referrer",
  "X-Content-Type-Options":"nosniff","X-Frame-Options":"DENY",
  "Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://account.xiaomi.com"
};
function miWindowPage(message, ready=false, sync=false, status=200) {
  return new Response(`<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>小米运动健康 · Hope OS</title>
<style>body{font:17px/1.65 system-ui;background:#f4f5f7;color:#14243a;margin:8vh auto;max-width:27rem;padding:1rem}main{border-radius:24px;background:white;padding:1.5rem}h1{font-size:1.45rem}small,a{color:#426079}button{font:inherit;cursor:pointer;background:#155b56;border:0;color:white;padding:.75rem;border-radius:14px;width:100%}form{margin:1em 0}</style>
<main><small>Hope OS · Muse</small><h1>小米运动健康</h1><p>${message}</p>
${sync?'<form method="post" action="/mi-fitness/sync"><button>同步昨天和今天</button></form>':''}
${ready?'<form method="post" target="_blank" rel="noopener" action="/mi-fitness/start"><button>打开小米账号登录窗口</button></form><small>在小米官网授权读取步数和睡眠，完成后会自动同步最近两天。</small>':''}
<p><a href="/app/">返回 Hope OS</a></p></main></html>`,
    {status,headers:{...miWindowHeaders,"Content-Type":"text/html; charset=utf-8"}});
}
function miWindowRedirect(location,cookie="") {
  return new Response(null,{status:303,headers:{...miWindowHeaders,Location:location,
    "Set-Cookie":miWindowCookie+"="+cookie+"; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age="+(cookie?600:0)}});
}
function miWindowRandom() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,"0")).join("");
}
async function miWindowKey(state, browser, owner) {
  const digest = await crypto.subtle.digest("SHA-256",new TextEncoder().encode(JSON.stringify([state,browser,owner])));
  return "fitness:state:"+Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join("");
}
async function miWindowHandler(req, env, authFn, save=syncFitnessDays) {
  const url = new URL(req.url);
  const path = url.pathname;
  if (path !== miWindowPath && !path.startsWith(miWindowPath+"/")) return null;
  const deny = () => miWindowPage("请先用本人的 Hope OS 账号登录，再打开此页。",false,false,403);
  try {
    const match = name => (req.headers.get("cookie")||"").split(/;\s*/).filter(x=>x.startsWith(name+"="));
    const owner = match("hope_os_session");
    if (url.protocol !== "https:" || owner.length !== 1 || req.headers.has("Authorization") ||
        req.headers.has("X-API-Key")) return deny();
    const session = await authFn(req,env);
    if (!session.ok || session.actor !== "hope") return deny();
    const db = env.HOPE_OS_DB, service = env.MI_FITNESS;
    const bad = () => miWindowPage("登录已失效或验证未通过，请从 Hope OS 重新发起。",false,false,400);
    if (req.method === "POST" && req.headers.get("Origin") !== url.origin) return deny();
    if (req.method === "GET" && path === miWindowPath) {
      const ready = await service.fitnessReady(url.origin);
      const status = await service.fitnessStatus();
      const sync = status.auth === "valid" || (ready && status.renewable === true);
      const last = await db.prepare("SELECT value FROM kv_store WHERE key=?").bind("mi_fitness:last_manual").first();
      const messages = {synced:"上次已同步两天的步数和睡眠。",pending:"最近两天暂无可导入的数据。",
        conflict:"部分记录存在冲突，已保留原值。",missing_data:"已同步可用数据，缺失的项目保留原值。",
        source_unavailable:"上次同步未完成。"};
      const info = last ? messages[JSON.parse(last.value).state] : null;
      return miWindowPage((info || (sync?"可发起同步，按布里斯班日期归档。":"尚未连接小米运动健康。")) +
        (ready?"":" 小米网页授权尚未配置。"),ready,sync);
    }
    if (path === miWindowPath+"/start" && req.method === "POST") {
      const state = miWindowRandom(), browser = miWindowRandom();
      const address = await service.fitnessStart(state,url.origin);
      if (!address || new URL(address).origin !== "https://account.xiaomi.com" ||
          new URL(address).pathname !== "/oauth2/authorize") return miWindowPage("小米网页授权尚未配置。",false,false,503);
      const key = await miWindowKey(state,browser,owner[0]);
      await db.batch([
        db.prepare("DELETE FROM kv_store WHERE key GLOB 'fitness:state:*' AND CAST(value AS INTEGER) <= ?").bind(Date.now()),
        db.prepare("INSERT INTO kv_store (key,value) VALUES (?,?)").bind(key,String(Date.now()+600000))
      ]);
      return miWindowRedirect(address,browser);
    }
    let source;
    if (path === miWindowPath+"/callback" && req.method === "GET") {
      const q = url.searchParams, state = q.get("state");
      const cookies = match(miWindowCookie), browser = cookies[0]?.split("=")[1];
      if (cookies.length !== 1 || q.getAll("state").length !== 1 ||
          ![state,browser].every(s=>/^[a-f0-9]{64}$/.test(s))) return bad();
      const key = await miWindowKey(state,browser,owner[0]);
      const consumed = await db.prepare("DELETE FROM kv_store WHERE key=? AND CAST(value AS INTEGER)>?")
        .bind(key,Date.now()).run();
      if (consumed.meta?.changes !== 1) return bad();
      if (q.has("error") || q.getAll("code").length !== 1 || !q.get("code")) return miWindowRedirect(miWindowPath+"/cancelled");
      source = await service.fitnessConnect(q.get("code"));
      if (source.auth !== "valid") return miWindowRedirect(miWindowPath+"/failed");
    } else if (path === miWindowPath+"/sync" && req.method === "POST") {
      source = await service.fitnessDays();
    } else if (req.method === "GET" && [miWindowPath+"/failed",miWindowPath+"/cancelled"].includes(path)) {
      return miWindowPage(path.endsWith("/failed")?"未能验证小米账号及两项读取权限，未导入新数据。":"本次授权未完成。",await service.fitnessReady(url.origin));
    } else return bad();
    // Import the verified response directly. KV replication may lag the first request.
    const report = await save({HOPE_OS_DB:db,MI_FITNESS:{fitnessDays:async()=>source}});
    await db.prepare("INSERT OR REPLACE INTO kv_store (key,value) VALUES (?,?)")
      .bind("mi_fitness:last_manual",JSON.stringify({at:new Date().toISOString(),...report})).run();
    return miWindowRedirect(miWindowPath);
  } catch { return miWindowPage("暂时无法确认同步结果，请稍后查看。",false,false,503); }
}
function installFitnessWindow(worker, authFn) {
  const original = worker.fetch;
  worker.fetch = async function(request,env,ctx) {
    return await miWindowHandler(request,env,authFn) ?? original.call(this,request,env,ctx);
  };
}
export {miWindowHandler,installFitnessWindow};
