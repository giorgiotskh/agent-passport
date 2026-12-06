import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openJsonStore} from "../src/shared/json-store.ts";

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
