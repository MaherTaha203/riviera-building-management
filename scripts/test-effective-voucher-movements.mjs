import assert from "node:assert/strict";
import {effectiveVoucherMovements} from "../artifacts/api-server/src/lib/effectiveVoucherMovements.ts";
const o={id:1,reversesId:null,sourceType:"receipt",sourceId:10,accountId:1,txnDate:"2026-12-01",amountILS:"100.00",direction:"credit",status:"posted"};
const r={...o,id:2,reversesId:1,direction:"debit"};
const replacement={...o,id:3,amountILS:"80.00"};
const net=rows=>rows.reduce((n,m)=>n+(m.direction==="credit"?1:-1)*Number(m.amountILS),0);
assert.deepEqual(effectiveVoucherMovements([o,r]),[]);
assert.deepEqual(effectiveVoucherMovements([o,r,replacement]),[replacement]);
assert.deepEqual(effectiveVoucherMovements([r,o,replacement]),[replacement]);
for(const changes of [{txnDate:"2026-12-02"},{accountId:2},{sourceId:11},{sourceType:"payment"},{amountILS:"99.99"},{direction:"credit"},{status:"draft"},{reversesId:99}]){
 const rows=[o,{...r,...changes}];assert.deepEqual(effectiveVoucherMovements(rows),rows);
}
for(const kind of ["cheque","transfer","rent_charge","adjustment"]){const rows=[{...o,sourceType:kind},{...r,sourceType:kind}];assert.deepEqual(effectiveVoucherMovements(rows),rows);}
const payment=[{...o,sourceType:"payment",direction:"debit"},{...r,sourceType:"payment",direction:"credit"}];
assert.deepEqual(effectiveVoucherMovements(payment),[]);
assert.deepEqual(effectiveVoucherMovements([o,r,{...r,id:4}]),[o,r,{...r,id:4}]);
assert.deepEqual(effectiveVoucherMovements([r]),[r]);
assert.equal(net([o,r,replacement]),net(effectiveVoucherMovements([o,r,replacement])));
console.log("PASS: voucher correction projection preserves net and keeps unrelated/ambiguous corrections");
