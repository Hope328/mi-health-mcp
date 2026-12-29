// Hope OS adapter for the private scheduled handler and owner-authorized imports.
// Keep the existing version history and never publish an all-null day.
async function syncFitnessDays(env, now = Date.now()) {
  const report = {state:"source_unavailable", auth:"unavailable", added:0, updated:0, unchanged:0, missing:0, conflicts:0};
  try {
    const source = await env.MI_FITNESS.fitnessDays();
    if (!["valid","expired","incomplete","missing"].includes(source.auth)) return report;
    report.auth = source.auth;
    if (source.auth !== "valid" || !Array.isArray(source.rows)) return report;
    const dates = [1,0].map(n => new Date(now + 36000000 - n*86400000).toISOString().slice(0,10));
    const rows = dates.map(date => source.rows.filter(r => r.date === date));
    if (!rows.every(r => r.length === 1)) return report;
    for (const [r] of rows) {
      const fields = {};
      for (const [key, max] of [["steps",300000],["sleep_minutes",1440]]) {
        const v = r[key];
        if (Number.isSafeInteger(v) && v >= 0 && v <= max) fields[key] = v;
        else report.missing++;
      }
      if (!Object.keys(fields).length) continue;
      const title = "小米运动健康 · " + r.date;
      const data = {date:r.date,source:"mi_fitness",steps:null,sleep_minutes:null,
        heart_rate_avg:null,weight_kg:null,intake_kcal:null,protein_g:null,...fields};
      const outcome = await saveFitnessDay(env, title, data, fields);
      report[outcome]++;
    }
    report.state = report.conflicts ? "conflict" : report.missing === 4 ? "pending" :
      report.missing ? "missing_data" : "synced";
  } catch { report.state = "source_unavailable"; }
  return report;
}

async function saveFitnessDay(env, title, data, fields) {
  const db = env.HOPE_OS_DB;
  const key = await canonicalKey("health",title,data.date);
  const id = await storeGet(env,key);
  if (!id) {
    const record = newRecord({module:"health",title,structured_data:data,source:"mi_fitness"},"mi_fitness");
    const insert = "INSERT INTO kv_store (key, value) VALUES (?, ?)";
    // Batch is atomic. Competing inserts cannot leave orphaned records.
    await db.batch([
      db.prepare(insert).bind(key,record.id),
      db.prepare(insert).bind(recKey(record.id),JSON.stringify(record))
    ]);
    return "added";
  }
  const raw = await storeGet(env,recKey(id));
  const current = raw && JSON.parse(raw);
  if (!current || current.id !== id || current.module !== "health" || current.title !== title ||
      current.status !== "active" || current.structured_data?.date !== data.date ||
      current.structured_data?.source !== "mi_fitness") return "conflicts";
  if (Object.keys(fields).every(k => current.structured_data[k] === fields[k])) return "unchanged";
  const patch = {structured_data:{...current.structured_data,...fields}};
  const {record} = applyPatch(current,patch,"mi_fitness");
  const out = await db.prepare("UPDATE kv_store SET value = ? WHERE key = ? AND value = ?")
    .bind(JSON.stringify(record),recKey(id),raw).run();
  return out.meta?.changes === 1 ? "updated" : "conflicts";
}

async function runFitnessSchedule(env) {
  const report = await syncFitnessDays(env);
  await storePut(env,"mi_fitness:last_run",JSON.stringify({at:new Date().toISOString(),...report}));
  // Publish only state transitions, never login material or raw service errors.
  const title = "小米运动健康同步状态";
  const state = {integration:"mi_fitness",state:report.state,auth:report.auth};
  const messages = {
    expired:"原服务的登录记录已标记过期，暂未读取新数据。",
    missing:"原服务没有登录记录。",
    incomplete:"原服务的登录记录不完整。",
    unavailable:"本次未能读取原服务，已停止。",
    valid:({synced:"步数与睡眠已同步。",missing_data:"部分日期或指标缺失，已保留原值。",
      pending:"最近两天暂无可导入的数据。",conflict:"有记录存在冲突，未覆盖冲突项。"})[report.state]
      || "本次同步未完成。"
  };
  const input = {module:"health",title,source:"mi_fitness",structured_data:state,body:messages[state.auth]};
  const ckey = await canonicalKey("health",title,"");
  const id = await storeGet(env,ckey);
  if (!id) {
    await createRecord(env,input,"mi_fitness","mi_fitness_status_v1");
  } else {
    const raw = await storeGet(env,recKey(id));
    const old = raw && JSON.parse(raw);
    if (old?.status === "active" && old.source === input.source &&
        old.structured_data?.integration === state.integration &&
        (old.structured_data.auth !== state.auth || old.structured_data.state !== state.state)) {
      const {record} = applyPatch(old,{body:input.body,structured_data:state},"mi_fitness");
      await env.HOPE_OS_DB.prepare("UPDATE kv_store SET value = ? WHERE key = ? AND value = ?")
        .bind(JSON.stringify(record),recKey(id),raw).run();
    }
  }
  console.log("fitness_sync",report.state);
}
export {syncFitnessDays,runFitnessSchedule};
