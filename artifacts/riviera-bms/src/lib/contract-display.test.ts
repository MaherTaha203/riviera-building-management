import { test } from "node:test";
import assert from "node:assert/strict";
import { annualEquivalent, contractDisplay } from "./contract-display.ts";

test("Mazen: one-year contract, two quarterly installments, annual rent 9300", () => {
  const d=contractDisplay({startDate:"2026-03-01",endDate:"2027-02-28",paymentFrequency:"quarterly",displaySchedule:{count:2,firstILS:4650,lastILS:4650,totalILS:9300}});
  assert.equal(d.annual,9300);
  assert.equal(d.total,9300);
  assert.equal(d.count,2);
});
test("annual equivalent depends on inclusive calendar duration", () => {
  assert.equal(annualEquivalent(9300,"2026-03-01","2026-08-31"),18600);
  assert.equal(annualEquivalent(9300,"2026-03-01","2028-02-29"),4650);
  assert.equal(annualEquivalent(9300,"2024-01-01","2024-12-31"),9300);
  assert.equal(annualEquivalent(100,"2026-06-01","2026-05-31"),null);
  assert.equal(annualEquivalent(100,undefined,"2026-05-31"),null);
});
test("manual schedule uses agreed total, not original periodic amount", () => {
  const d=contractDisplay({startDate:"2026-05-01",endDate:"2027-04-30",paymentFrequency:"monthly",displaySchedule:{count:12,firstILS:1500,lastILS:1500,totalILS:18000},manualPaymentSchedule:{count:1,firstILS:17400,lastILS:17400,totalILS:17400,uniform:true}});
  assert.equal(d.annual,17400);
  assert.equal(d.total,17400);
});
