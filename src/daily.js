// Only called over a Workers service binding. No public HTTP route.
function dailyNumber(value, limit) {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value);
  return Number.isSafeInteger(value) && value >= 0 && value <= limit ? value : null;
}
function fitnessDates(now) {
  return [1, 0].map(offset => new Date(now + 36000000 - offset * 86400000).toISOString().slice(0, 10));
}
async function dailyFitness(call, now = Date.now(), statusOnly = false) {
  try {
    const state = await call("health_auth_status", {});
    const auth = ["valid","expired","missing","incomplete"].includes(state.status) ? state.status : "unknown";
    if (auth !== "valid" || statusOnly) return { auth, rows: [] };
    const steps = await call("health_steps", { days: 2 });
    if (steps?.is_self !== true || !Array.isArray(steps.data)) throw Error();
    const sleep = await call("health_sleep", { days: 2 });
    if (sleep?.is_self !== true || !Array.isArray(sleep.data) ||
        !steps.relative_uid || steps.relative_uid !== sleep.relative_uid) throw Error();
    const after = await call("health_auth_status", {});
    if (after.status !== "valid" || after.updated_at !== state.updated_at) throw Error();
    const rows = fitnessDates(now).map(date => {
      const s = steps.data.filter(v => v.date === date);
      const z = sleep.data.filter(v => v.date === date);
      const count = s.length === 1 ? dailyNumber(s[0].steps ?? s[0].total_steps, 300000) : null;
      const minutes = z.length === 1 ? dailyNumber(z[0].sleep_minutes ?? z[0].total_duration, 1440) : null;
      return {date, steps:count, sleep_minutes:minutes};
    });
    return { auth, rows };
  } catch {
    return { auth:"unavailable", rows:[] };
  }
}
export {dailyFitness, fitnessDates};
