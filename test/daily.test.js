import {dailyFitness, fitnessDates} from "../src/daily.js";
import {syncFitnessDays,runFitnessSchedule} from "../src/muse-daily.js";
import test from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
const now=Date.parse("2026-12-28T14:00:01Z");
const [d1,d2]=fitnessDates(now);
const steps={is_self:true,relative_uid:'hidden',data:[{date:d1,steps:0},{date:d2,steps:321}]};
const sleep={is_self:true,relative_uid:'hidden',data:[{date:d1,total_duration:395}]};
function mock(overrides={}) {
  const responses={health_auth_status:{status:"valid",updated_at:"T1"},health_steps:steps,health_sleep:sleep,...overrides};
  const calls=[];
  return {calls,call:async(name,args)=>{
    calls.push(name);
    const f=responses[name];
    if (!f) throw Error("unexpected "+name);
    return typeof f==="function"?f():f;
  }};
}
test("midnight in Brisbane",()=>{
  assert.deepEqual([d1,d2],["2026-12-28","2026-12-29"]);
  assert.equal(fitnessDates(now-2000)[1],d1);
});
for (const status of ["expired","missing","incomplete","unknown"]) test("stops before any upstream requests on "+status,async()=>{
  const {call,calls}=mock({health_auth_status:{status}});
  assert.deepEqual(await dailyFitness(call,now),{auth:status,rows:[]});
  assert.deepEqual(calls,["health_auth_status"]);
});
test("status-only cannot retrieve data or identifiers",async()=>{
  const {call,calls}=mock();
  assert.deepEqual(await dailyFitness(call,now,true),{auth:"valid",rows:[]});
  assert.deepEqual(calls,["health_auth_status"]);
});
test("only allowlisted fields cross the binding",async()=>{
  assert.deepEqual((await dailyFitness(mock().call,now)).rows,[
    {date:d1,steps:0,sleep_minutes:395},{date:d2,steps:321,sleep_minutes:null}]);
});
test("failure stops without retries or error leak",async()=>{
  const {call,calls}=mock({health_steps:()=>{throw Error("private");}});
  assert.deepEqual(await dailyFitness(call,now),{auth:'unavailable',rows:[]});
  assert.deepEqual(calls,['health_auth_status','health_steps']);
});
for(const [label,override] of [
 ["cross-account",{health_sleep:{...sleep,relative_uid:"other"}}],
 ["relative data",{health_steps:{...steps,is_self:false}}],
 ["session changed",{health_auth_status:(()=>{let n=0;return ()=>({status:"valid",updated_at:++n})})()}]
]) test("rejects "+label,async()=>assert.equal((await dailyFitness(mock(override).call,now)).auth,"unavailable"));
test("unknown units and duplicate days do not fabricate data",async()=>{
 const {call}=mock({health_sleep:{...sleep,data:[{date:d2,total_duration:25200}]},health_steps:{...steps,data:[...steps.data,...steps.data]}});
 assert.ok((await dailyFitness(call,now)).rows.every(r=>r.steps===null&&r.sleep_minutes===null));
});
const db=new DatabaseSync(':memory:');
db.exec("create table kv_store(key text primary key,value text not null)");
const statement=(sql)=>({bind:(...p)=>({run:()=>({meta:db.prepare(sql).run(...p)})})});
const env={HOPE_OS_DB:{prepare:statement,batch:async b=>{db.exec("begin");try{b.forEach(s=>s.run());db.exec("commit")}catch(e){db.exec("rollback");throw e}}},MI_FITNESS:{fitnessDays:()=>dailyFitness(mock().call,now)}};
Object.assign(globalThis,{
 canonicalKey:(m,t,d)=>"canonical:"+[m,t,d].join("|"),recKey:id=>"rec:"+id,
 storeGet:(_,k)=>db.prepare("select value from kv_store where key=?").get(k)?.value,
 storePut:(_,k,v)=>db.prepare("insert or replace into kv_store values(?,?)").run(k,v),
 newRecord:(o,actor)=>({...o,id:crypto.randomUUID(),version:1,status:'active',history:[],created_by:actor}),
 applyPatch:(o,patch)=>({record:{...o,...patch,version:o.version+1,history:[...o.history,o.structured_data]}})
});
const all=()=>db.prepare("select value from kv_store where key like 'rec:%' order by rowid").all().map(r=>JSON.parse(r.value));
test("DB: insert, repeat, partial update, retain unrelated fields and history, skip archived",async()=>{
  assert.equal((await syncFitnessDays(env,now)).added,2);
  assert.equal((await syncFitnessDays(env,now)).unchanged,2);
  const [a,b]=all();
  a.structured_data.weight_kg=52;
  b.status="archived";
  for(const row of [a,b]) storePut(env,recKey(row.id),JSON.stringify(row));
  const change={...env,MI_FITNESS:{fitnessDays:async()=>({auth:"valid",rows:[{date:d1,steps:123,sleep_minutes:null},{date:d2,steps:5,sleep_minutes:20}]})}};
  const rep=await syncFitnessDays(change,now);
  assert.equal(rep.updated,1); assert.equal(rep.conflicts,1);
  const [r,t]=all();
  assert.equal(r.structured_data.sleep_minutes,395); assert.equal(r.structured_data.weight_kg,52);
  assert.equal(r.history[0].steps,0);assert.equal(r.structured_data.steps,123);
  assert.equal(t.status,"archived");assert.equal(t.structured_data.steps,321);
});
test("no synthetic day on empty data",async()=>{
 const e={...env,MI_FITNESS:{fitnessDays:async()=>({auth:"valid",rows:[{date:d1},{date:d2}]})}};
 const old=all(); assert.equal((await syncFitnessDays(e,now)).state,"pending");assert.deepEqual(all(),old);
});
test("scheduled task reports a blocked source without modifying health data",async()=>{
 let stats=[];globalThis.createRecord=async (env,input)=>stats.push(input);
 const old=all();await runFitnessSchedule({...env,MI_FITNESS:{fitnessDays:async()=>({auth:'expired',rows:[]})}});
 const report=JSON.parse(storeGet(env,'mi_fitness:last_run'));assert.equal(report.auth,'expired');
 assert.equal(report.state,'source_unavailable');assert.deepEqual(all(),old);
 assert.equal(stats[0].structured_data.auth,'expired');assert.equal(stats[0].structured_data.steps,undefined);
});
