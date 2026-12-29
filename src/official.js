import {fitnessDates} from "./daily.js";

// Private service binding only. The legacy login record is never migrated or overwritten.
const miGrantKey = "fitness:oauth:v1";
const miReadScopes = ["200016","200009"];
const miRefreshes = new WeakMap();
function miConfigured(env) {
  try {
    const uri = new URL(env.MI_REDIRECT_URI);
    return uri.protocol === "https:" && uri.origin + "/mi-fitness/callback" === env.MI_REDIRECT_URI &&
      /^[1-9]\d{0,18}$/.test(env.MI_CLIENT_ID) && !!env.MI_CLIENT_SECRET?.trim() && !!env.MI_HEALTH_KV;
  } catch { return false; }
}
function miAuthorize(env, state, origin) {
  if (!miConfigured(env) || env.MI_REDIRECT_URI !== origin + "/mi-fitness/callback" ||
      !/^[a-f0-9]{64}$/.test(state)) return null;
  const params = new URLSearchParams({pt:"0",client_id:env.MI_CLIENT_ID,
    redirect_uri:env.MI_REDIRECT_URI,response_type:"code",scope_provider:"healthkit",
    scope:miReadScopes.join(" "),skip_confirm:"false",state});
  return "https://account.xiaomi.com/oauth2/authorize?" + params;
}
async function miJson(url, options) {
  const res = await fetch(url,{...options,redirect:"error",signal:AbortSignal.timeout(10000)});
  if (!res.ok) throw Error("upstream");
  const obj = JSON.parse((await res.text()).replace(/^&&&START&&&/,""));
  if (!obj || obj.error || (obj.code != null && ![0,"0"].includes(obj.code)) ||
      (obj.result != null && obj.result !== "ok")) throw Error("upstream");
  return obj.data ?? obj;
}
async function miExchange(env, old, code) {
  const refresh = code === undefined;
  const form = new URLSearchParams({client_id:env.MI_CLIENT_ID,client_secret:env.MI_CLIENT_SECRET,
    redirect_uri:env.MI_REDIRECT_URI,...(refresh
      ? {pt:"0",grant_type:"refresh_token",refresh_token:old.refresh_token}
      : {grant_type:"authorization_code",code})});
  const obj = await miJson("https://account.xiaomi.com/oauth2/" + (refresh ? "refresh/" : "") + "token",
    {method:"POST",body:form,headers:{"Content-Type":"application/x-www-form-urlencoded"}});
  const subject = obj.openId ?? obj.open_id;
  const scopes = String(obj.scope).split(/[ ,]+/);
  if (![subject,obj.access_token,obj.refresh_token].every(s => typeof s === "string" && s.trim()) ||
      !miReadScopes.every(s => scopes.includes(s)) || (old && old.subject !== subject) ||
      !Number.isSafeInteger(obj.expires_in) || obj.expires_in <= 60) throw Error("grant");
  return {subject,access_token:obj.access_token,refresh_token:obj.refresh_token,
    client:env.MI_CLIENT_ID,expires:Date.now()+obj.expires_in*1000};
}
function miNonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  new DataView(bytes.buffer).setUint32(8,Math.floor(Date.now()/60000),false);
  return btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_");
}
function miRead(grant,path,query) {
  return miJson("https://hlthopen.io.mi.com/healthkit/"+path+"?"+new URLSearchParams(query),{
    headers:{"Content-Type":"application/json",Authorization:"Bearer "+grant.access_token,
      "X-Client-ID":grant.client,"X-Client-Nonce":miNonce()}});
}
function miLocalDay(ms) {
  if (!Number.isSafeInteger(ms) || ms < 1e12) throw Error("date");
  return fitnessDates(ms)[1];
}
function miMetric(item,key,kind="integerValue") {
  const matches = item.value.filter(x => x.fieldName === key);
  if (matches.length !== 1 || !Number.isSafeInteger(matches[0][kind])) throw Error("field");
  return matches[0][kind];
}
async function miRows(grant, now) {
  const dates = fitnessDates(now);
  const steps = await miRead(grant,"aggregate/dailies",{startDay:dates[0].replaceAll("-",""),
    endDay:dates[1].replaceAll("-",""),dataTypes:"com.xiaomi.steps.total",zoneName:"Australia/Brisbane"});
  if (!Array.isArray(steps.group) || steps.hasMore) throw Error("steps");
  const sleep = [];
  const query = {startTime:Date.parse(dates[0]+"T00:00:00+10:00")-86400000,
    endTime:now,dataTypeName:"com.xiaomi.sleep.health"};
  const seen = new Set();
  for (;;) {
    const page = await miRead(grant,"healthRecords",query);
    if (!Array.isArray(page.healthRecords)) throw Error("records");
    for (const item of page.healthRecords) {
      if (item.dataTypeName !== query.dataTypeName) throw Error("type");
      const start = miMetric(item,"bedtime","longValue");
      const end = miMetric(item,"wakeup_time","longValue");
      const minutes = miMetric(item,"all_sleep_duration");
      if (start < 1e12 || start >= end || end > now || minutes < 0 ||
          minutes > Math.ceil((end-start)/60000)) throw Error("sleep");
      sleep.push({date:miLocalDay(end),start,end,minutes});
    }
    if (!page.hasMore) break;
    const cursor = String(page.cursor ?? "");
    if (!cursor || seen.has(cursor) || seen.size >= 9) throw Error("cursor");
    seen.add(cursor);
    query.cursor = cursor;
  }
  return dates.map(date => {
    const values = steps.group.filter(g => miLocalDay(g.startTime) === date)
      .flatMap(g => g.dataSet.flatMap(d => d.dataPoints))
      .filter(p => p.dataTypeName === "com.xiaomi.steps.total").map(p => miMetric(p,"steps"));
    const periods = sleep.filter(s => s.date === date).sort((a,b) => a.start-b.start);
    let last, total = 0;
    for (const s of periods) {
      if (last && last.start === s.start && last.end === s.end && last.minutes === s.minutes) continue;
      if (last && last.end > s.start) { total = null; break; }
      total += s.minutes;
      last = s;
    }
    return {date,steps:values.length === 1 && values[0]>=0 && values[0]<=300000 ? values[0] : null,
      sleep_minutes:periods.length && total <= 1440 ? total : null};
  });
}
async function miRenew(env, old) {
  const kv = env.MI_HEALTH_KV;
  if (miRefreshes.has(kv)) return miRefreshes.get(kv);
  const action = (async () => {
    let renewed;
    try { renewed = await miExchange(env,old); }
    catch {
      await kv.put(miGrantKey,JSON.stringify({...old,paused:true}));
      return null;
    }
    await kv.put(miGrantKey,JSON.stringify(renewed));
    return renewed;
  })();
  miRefreshes.set(kv,action);
  try { return await action; } finally { miRefreshes.delete(kv); }
}
async function miOfficial(env, mode, code) {
  const empty = auth => ({auth,rows:[]});
  if (!miConfigured(env)) return mode === "connect" ? empty("unavailable") : null;
  try {
    const old = await env.MI_HEALTH_KV.get(miGrantKey,"json");
    if (old && (old.client !== env.MI_CLIENT_ID || !old.subject)) return empty("incomplete");
    if (mode === "connect") {
      if (typeof code !== "string" || !code || code.length > 4096) return empty("incomplete");
      const grant = await miExchange(env,old,code);
      const rows = await miRows(grant,Date.now());
      await env.MI_HEALTH_KV.put(miGrantKey,JSON.stringify(grant));
      return {auth:"valid",rows};
    }
    if (!old) return null;
    if (old.paused) return empty("expired");
    const due = old.expires <= Date.now() + 60000;
    if (mode === "status") return {...empty(due ? "expired" : "valid"),renewable:due};
    const grant = due ? await miRenew(env,old) : old;
    if (!grant) return empty("expired");
    return {auth:"valid",rows:await miRows(grant,Date.now())};
  } catch { return empty("unavailable"); }
}
export {miConfigured,miAuthorize,miOfficial};
