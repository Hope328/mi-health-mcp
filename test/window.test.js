import {test} from "node:test";
import assert from "node:assert/strict";
import {DatabaseSync} from "node:sqlite";
import {miWindowHandler,installFitnessWindow} from "../src/muse-window.js";
import {miAuthorize,miOfficial,miConfigured} from "../src/official.js";
import {fitnessDates} from "../src/daily.js";
const origin = "https://owner.example";
const root = origin+"/mi-fitness";
const owner = "hope_os_session=owner";
const now = Date.parse("2026-03-08T04:00Z");
const [d1,d2] = fitnessDates(now);
const grant = {openId:"subject",access_token:"a-test",refresh_token:"r-test",expires_in:7200,scope:"200016 200009"};
function sleep(start,end,minutes) {
  return {dataTypeName:"com.xiaomi.sleep.health",value:[
    {fieldName:"bedtime",longValue:now-start*60000},{fieldName:"wakeup_time",longValue:now-end*60000},
    {fieldName:"all_sleep_duration",integerValue:minutes}]};
}
function setup(t) {
  t.mock.method(Date,"now",()=>now);
  const db = new DatabaseSync(":memory:");
  t.after(()=>db.close());
  db.exec("create table kv_store(key text primary key, value text)");
  const d1db = {prepare:sql=>({bind:(...args)=>({run:()=>({meta:db.prepare(sql).run(...args)}),
    first:()=>db.prepare(sql).get(...args)})}),batch:items=>items.map(s=>s.run())};
  const kv = new Map([["old","protected"]]);
  const env = {MI_CLIENT_ID:"123456789012345678",MI_REDIRECT_URI:root+"/callback",MI_CLIENT_SECRET:"test-only",
    MI_HEALTH_KV:{get:k=>kv.has(k)?JSON.parse(kv.get(k)):null,put:(k,v)=>kv.set(k,v)},HOPE_OS_DB:d1db};
  env.MI_FITNESS = {
    fitnessReady:()=>miConfigured(env),fitnessStart:(s,o)=>miAuthorize(env,s,o),
    fitnessConnect:code=>miOfficial(env,"connect",code),
    fitnessDays:()=>miOfficial(env,"read"),fitnessStatus:async()=>await miOfficial(env,"status")??{auth:"missing"}};
  Object.assign(globalThis,{canonicalKey:(m,t,d)=>"title:"+d,recKey:id=>"rec:"+id,
    storeGet:(_,key)=>db.prepare("select value from kv_store where key=?").get(key)?.value,
    newRecord:o=>({...o,status:"active",id:crypto.randomUUID()})});
  const results = [grant,{group:[{startTime:now-86400000,dataSet:[{dataPoints:[{
    dataTypeName:"com.xiaomi.steps.total",value:[{fieldName:"steps",integerValue:0}]}]}]}]},
    {healthRecords:[sleep(900,420,450)],hasMore:true,cursor:"next"},
    {healthRecords:[sleep(900,420,450),sleep(90,60,28)]}];
  const calls=[];
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    calls.push([new URL(url),init]);
    if (!results.length) throw Error("unexpected outbound");
    return new Response("&&&START&&&"+JSON.stringify(results.shift()));
  });
  const request = (path="",method="GET",cookie=owner,extra={},actor="hope")=>
    miWindowHandler(new Request(root+path,{method,headers:{origin,cookie,...extra}}),env,()=>({ok:true,actor}));
  const start = async()=>{
    const res=await request("/start","POST");
    assert.equal(res.status,303);
    const target = new URL(res.headers.get("location"));
    const state=target.searchParams.get("state");
    const cookie=owner+"; "+res.headers.get("set-cookie").split(";")[0];
    return {target,state,cookie,path:"/callback?code=single&state="+state};
  };
  return {env,db,kv,results,calls,request,start};
}
test("owner window to one-use callback to real SQLite, without re-reading KV",async t=>{
  const {request,start,db,kv,calls}=setup(t);
  assert.match(await (await request()).text(),/target="_blank"/);
  const {target,state,cookie,path}=await start();
  assert.equal(target.origin,"https://account.xiaomi.com");
  assert.equal(target.searchParams.get("redirect_uri"),root+"/callback");
  assert.equal(target.searchParams.get("scope"),grant.scope);
  assert.equal(target.searchParams.get("scope_provider"),"healthkit");
  assert.ok(!target.href.includes("test-only"));
  assert.equal((await request(path,"GET",cookie.replace("owner","other"))).status,400);
  assert.equal((await request(path,"GET",cookie)).headers.get("location"),"/mi-fitness");
  assert.equal((await request(path,"GET",cookie)).status,400);
  assert.equal(calls.length,4);
  assert.ok(calls.every(c=>c[1].redirect==="error"));
  assert.equal(calls[0][1].body.get("code"),"single");
  assert.equal(calls[1][0].searchParams.get("zoneName"),"Australia/Brisbane");
  assert.equal(calls[3][0].searchParams.get("cursor"),"next");
  assert.equal(Buffer.from(calls[1][1].headers["X-Client-Nonce"],"base64url").readUInt32BE(8),Math.floor(now/60000));
  const records = db.prepare("select value from kv_store where key glob 'rec:*' order by rowid").all();
  assert.deepEqual(records.map(r=>{const {date,steps,sleep_minutes}=JSON.parse(r.value).structured_data;
    return [date,steps,sleep_minutes]}),[[d1,0,null],[d2,null,478]]);
  assert.equal(kv.get("old"),"protected");
  const page = await (await request()).text();
  assert.match(page,/缺失/);
  assert.doesNotMatch(JSON.stringify(db.prepare("select * from kv_store").all())+page,new RegExp(state+"|test-only|a-test|r-test|single"));
});
test("missing application is not a working login",async t=>{
  const {env,request,calls}=setup(t);delete env.MI_CLIENT_SECRET;
  assert.doesNotMatch(await (await request()).text(),/<form/);
  assert.equal((await request("/start","POST")).status,503);
  assert.equal(calls.length,0);
});
test("preserve unrelated routes, reject agent keys and cross-site POST",async t=>{
  const {env,request,calls}=setup(t);
  const worker={fetch:()=>new Response("app")};
  installFitnessWindow(worker,()=>{throw Error()});
  assert.equal(await (await worker.fetch(new Request(origin+"/app/"),env)).text(),"app");
  for (const args of [["", "GET",""],["","GET",owner,{},"muse"],["","GET",owner,{authorization:"Bearer agent"}],
      ["/start","POST",owner,{origin:"https://other.example"}],["/sync","POST",owner,{origin:"null"}]])
    assert.equal((await request(...args)).status,403);
  assert.equal(calls.length,0);
});
test("cannot swap redirect host, reuse expired or declined grant",async t=>{
  const {request,start,db,env,calls}=setup(t);
  assert.equal(miAuthorize(env,"a".repeat(64),"https://other.example"),null);
  let {path,cookie}=await start();
  db.exec("update kv_store set value='0'");
  assert.equal((await request(path,"GET",cookie)).status,400);
  ({path,cookie}=await start());
  assert.equal((await request(path+"&error=denied","GET",cookie)).headers.get("location"),"/mi-fitness/cancelled");
  assert.equal((await request(path,"GET",cookie)).status,400);
  assert.equal(calls.length,0);
});
for (const mode of ["scope","subject","bad result","cursor loop"]) test("fail closed on "+mode,async t=>{
  const {env,results,kv}=setup(t);
  if (mode==="scope") results[0]={...grant,scope:"200009"};
  if (mode==="subject") kv.set("fitness:oauth:v1",JSON.stringify({client:env.MI_CLIENT_ID,subject:"other"}));
  if (mode==="bad result") results[1]={code:401,error:"private"};
  if (mode==="cursor loop") results[3]=results[2];
  const before = [...kv];
  assert.deepEqual(await miOfficial(env,"connect","sample"),{auth:"unavailable",rows:[]});
  assert.deepEqual([...kv],before);
});
for(const reject of [true,false]) test("refresh with paused failure "+reject,async t=>{
  const {env,results,kv,calls}=setup(t);
  kv.set("fitness:oauth:v1",JSON.stringify({subject:grant.openId,refresh_token:grant.refresh_token,
    expires:now,client:env.MI_CLIENT_ID}));
  results[0]=reject?{error:"denied"}:{...grant,openId:undefined,open_id:grant.openId};
  assert.equal((await miOfficial(env,"status")).renewable,true);
  assert.equal((await miOfficial(env,"read")).auth,reject?"expired":"valid");
  assert.equal(calls[0][0].pathname,"/oauth2/refresh/token");
  if(reject) {
    assert.equal((await miOfficial(env,"read")).auth,"expired");
    assert.equal(calls.length,1);
  }
});
