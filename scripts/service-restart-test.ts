// Service-level persistence and crash-reconciliation acceptance test.
// Requires the control plane at CONTROL_URL; exclusively owns MERCHANT_PORT/MOCK_TBC_PORT.
import "dotenv/config";
import {spawn, type ChildProcess} from "node:child_process";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {CONTROL_URL,MERCHANT_URL} from "../src/shared/types.ts";

const dir=mkdtempSync(join(tmpdir(),"agent-passport-service-restart-"));
const merchantDb=join(dir,"merchant.db"),bankDb=join(dir,"bank.db");
const merchantPort=new URL(MERCHANT_URL).port||"4001";
const tbcPort=process.env.MOCK_TBC_PORT||"4002";
const env:NodeJS.ProcessEnv={...process.env,MERCHANT_DB:merchantDb,MOCK_TBC_DB:bankDb,MERCHANT_PORT:merchantPort,MOCK_TBC_PORT:tbcPort,MERCHANT_URL,CONTROL_URL,TBC_MODE:"mock",TBC_BASE_URL:`http://localhost:${tbcPort}`};
const preload=process.env.QA_NODE_PRELOAD;if(preload)env.NODE_OPTIONS=`--require="${preload}"`;
let merchant:ChildProcess|undefined,bank:ChildProcess|undefined,smoke:ChildProcess|undefined;
const output:string[]=[];
const launch=(file:string)=>{const p=spawn(process.execPath,["--import","tsx",file],{env,stdio:["ignore","pipe","pipe"],windowsHide:true});p.stdout?.on("data",x=>output.push(String(x)));p.stderr?.on("data",x=>output.push(String(x)));return p;};
const wait=async(fn:()=>Promise<boolean>,ms=30_000)=>{const until=Date.now()+ms;while(Date.now()<until){if(await fn())return;await new Promise(r=>setTimeout(r,100));}throw new Error("timed out waiting for service state");};
const ready=async(url:string)=>{const r=await fetch(url).catch(()=>null);return !!r?.ok;};
const stop=(p?:ChildProcess)=>{if(p&&!p.killed)p.kill("SIGKILL");};
try{
  if(!(await ready(`${CONTROL_URL}/api/state`)))throw new Error(`start control plane at ${CONTROL_URL} first`);
  bank=launch("src/payments/tbc-mock-server.ts");merchant=launch("src/merchant/server.ts");
  await wait(async()=>await ready("http://localhost:6002/")&&await ready(`${MERCHANT_URL}/.well-known/jwks.json`));
  smoke=launch("scripts/smoke.ts");
  const smokeExit=new Promise<number>((resolve,reject)=>{smoke!.once("exit",code=>code===null?reject(new Error("smoke terminated by signal")):resolve(code));});
  const db=new DatabaseSync(bankDb);let payId="";
  const mdb=new DatabaseSync(merchantDb);
  await wait(async()=>{try{return !!mdb.prepare("SELECT order_id FROM merchant_orders LIMIT 1").get();}catch{return false;}});
  const order=JSON.parse((mdb.prepare("SELECT json FROM merchant_orders LIMIT 1").get() as {json:string}).json);
  await wait(async()=>{try{const row=db.prepare("SELECT json FROM mock_tbc_payments LIMIT 1").get() as {json:string}|undefined;if(!row)return false;const p=JSON.parse(row.json);payId=p.payId;return p.status==="Processing"||p.status==="WaitingConfirm";}catch{return false;}});
  await wait(async()=>{const r=await fetch(`${MERCHANT_URL}/api/orders/${order.order_id}`).catch(()=>null);if(!r?.ok)return false;return ((await r.json()) as any).attempts?.some((a:any)=>a.pay_id===payId)??false;});
  stop(merchant);merchant=undefined;
  await new Promise(r=>setTimeout(r,850)); // allow the mock authorization to settle without its callback receiver
  merchant=launch("src/merchant/server.ts");await wait(async()=>await ready(`${MERCHANT_URL}/.well-known/jwks.json`));
  let smokeTimer:NodeJS.Timeout;
  const smokeTimeout=new Promise<never>((_,reject)=>{smokeTimer=setTimeout(()=>reject(new Error(`smoke did not exit within 40s: ${output.join("")}`)),40_000);});
  const smokeCode=await Promise.race([smokeExit,smokeTimeout]);clearTimeout(smokeTimer!);
  if(smokeCode!==0)throw new Error(`smoke exited ${smokeCode}: ${output.join("")}`);
  await wait(async()=>{const r=await fetch(`${CONTROL_URL}/api/state`);const s=await r.json() as any;return s.payments.some((p:any)=>p.order_id===order.order_id&&p.status==="paid");});
  const orderRow=db.prepare("SELECT json FROM mock_tbc_payments WHERE pay_id=?").get(payId) as {json:string};
  const payment=JSON.parse(orderRow.json);if(payment.status!=="Succeeded")throw new Error(`bank payment status ${payment.status}`);
  const reloadedOrder=JSON.parse((mdb.prepare("SELECT json FROM merchant_orders WHERE order_id=?").get(order.order_id) as {json:string}).json);
  if(reloadedOrder.status!=="paid")throw new Error(`merchant status ${reloadedOrder.status}`);
  stop(merchant);merchant=undefined;stop(bank);bank=undefined;await new Promise(r=>setTimeout(r,250));
  bank=launch("src/payments/tbc-mock-server.ts");merchant=launch("src/merchant/server.ts");await wait(async()=>await ready(`${MERCHANT_URL}/.well-known/jwks.json`));
  const check=await fetch(`${MERCHANT_URL}/api/orders/${order.order_id}`);if(check.status!==200||(await check.json() as any).status!=="paid")throw new Error("paid order not restored after restart");
  const refund=await fetch(`${CONTROL_URL}/api/orders/${order.order_id}/refund`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({reason:"service restart test"})});
  if(!refund.ok)throw new Error(`refund after restart failed ${refund.status}: ${await refund.text()}`);
  console.log(`PASS: killed merchant during TBC authorization; reconciled ${payId}; order ${order.order_id} remained paid after both services restarted; refund succeeded.`);
  db.close();mdb.close();
}catch(e){console.error("FAIL service restart test:",e);process.exitCode=1;}
finally{stop(smoke);stop(merchant);stop(bank);}
