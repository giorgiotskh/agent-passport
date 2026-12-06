import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openJsonStore,serviceDbPath} from "../src/shared/json-store.ts";
import {tbcConfigFromEnv} from "../src/payments/tbc-client.ts";
import {isAllowedSolanaRpc} from "../src/payments/tbc-client.ts";
import {recoverInterruptedAuthorization} from "../src/payments/recovery.ts";

test("merchant and mock-bank SQLite rows survive restart and schema migration",()=>{
  const dir=mkdtempSync(join(tmpdir(),"agent-passport-db-"));
  try {
    const merchantPath=join(dir,"merchant.db"),bankPath=join(dir,"bank.db");
    const quote={quote_id:"q1",total:89,items:[]};
    const order={order_id:"o1",quote,status:"refunded",refund:{ref:"t1",reason:"QA"}};
    const payment={payId:"t1",status:"Returned",confirmedAmount:89,returnedAmount:89};
    let merchant=openJsonStore(merchantPath,"merchant_orders","order_id");
    merchant.put(order.order_id,order);merchant.close();
    let bank=openJsonStore(bankPath,"mock_tbc_payments","pay_id");
    bank.put(payment.payId,payment);bank.close();
    merchant=openJsonStore(merchantPath,"merchant_orders","order_id");
    bank=openJsonStore(bankPath,"mock_tbc_payments","pay_id");
    assert.deepEqual(merchant.all(),[order]);assert.deepEqual(bank.all(),[payment]);
    merchant.close();bank.close();
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test("mock TBC DB override maps to a valid environment variable",()=>{
  const old=process.env.MOCK_TBC_DB;process.env.MOCK_TBC_DB="qa/mock.db";
  try{assert.equal(serviceDbPath("mock-tbc"),"qa/mock.db");}finally{if(old===undefined)delete process.env.MOCK_TBC_DB;else process.env.MOCK_TBC_DB=old;}
});

test("mock TBC port controls its default client URL and Solana only allows explicit devnet",()=>{
  const oldPort=process.env.MOCK_TBC_PORT,oldBase=process.env.TBC_BASE_URL,oldMode=process.env.TBC_MODE;
  try{delete process.env.TBC_BASE_URL;process.env.MOCK_TBC_PORT="6002";process.env.TBC_MODE="mock";assert.equal(tbcConfigFromEnv().baseUrl,"http://localhost:6002");
    assert.equal(isAllowedSolanaRpc("https://api.devnet.solana.com"),true);assert.equal(isAllowedSolanaRpc("https://evil.example/devnet"),false);assert.equal(isAllowedSolanaRpc("https://api.mainnet-beta.solana.com"),false);
  }finally{if(oldPort===undefined)delete process.env.MOCK_TBC_PORT;else process.env.MOCK_TBC_PORT=oldPort;if(oldBase===undefined)delete process.env.TBC_BASE_URL;else process.env.TBC_BASE_URL=oldBase;if(oldMode===undefined)delete process.env.TBC_MODE;else process.env.TBC_MODE=oldMode;}
});

test("a persisted authorization interrupted in Processing is made manual-review, never re-authorized",()=>{
  const payment:any={payId:"t1",status:"Processing",history:[{status:"Created"},{status:"Processing",note:"authorization in progress"}]};
  assert.equal(recoverInterruptedAuthorization(payment,()=>{}),true);assert.equal(payment.status,"Failed");assert.equal(payment.resultCode,"manual_review");
  assert.equal(recoverInterruptedAuthorization(payment,()=>{}),false);
});
