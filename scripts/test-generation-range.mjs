import assert from "node:assert/strict";
import { resolveGenerationRange } from "../artifacts/api-server/src/lib/generationRange.ts";
const contract={"startDate":"2026-06-01","endDate":"2027-05-29"};
const cases=[
  [
    {},
    {
      "fromDate": "2026-06-01",
      "upToDate": "2027-05-29"
    }
  ],
  [
    {
      "fromDate": "2027-01-01",
      "upToDate": "2027-05-29"
    },
    {
      "fromDate": "2027-01-01",
      "upToDate": "2027-05-29"
    }
  ],
  [
    {
      "upToDate": "2026-05-01"
    },
    {
      "fromDate": "2026-06-01",
      "upToDate": "2026-05-01"
    }
  ],
  [
    {
      "upToDate": "2028-01-01"
    },
    {
      "fromDate": "2026-06-01",
      "upToDate": "2027-05-29"
    }
  ],
  [
    {
      "fromDate": "2027-01-01"
    },
    {
      "fromDate": "2027-01-01",
      "upToDate": "2027-05-29"
    }
  ],
  [
    {
      "fromDate": "2026-06-01",
      "upToDate": "2026-06-01"
    },
    {
      "fromDate": "2026-06-01",
      "upToDate": "2026-06-01"
    }
  ],
  [
    {
      "fromDate": "2026-05-31",
      "upToDate": "2027-05-29"
    },
    null
  ],
  [
    {
      "fromDate": "2026-06-01",
      "upToDate": "2027-05-30"
    },
    null
  ],
  [
    {
      "fromDate": "2027-02-30"
    },
    null
  ],
  [
    {
      "upToDate": "2026-13-01"
    },
    null
  ],
  [
    {
      "fromDate": "2027-05-29",
      "upToDate": "2027-05-28"
    },
    null
  ],
  [
    {
      "fromDate": "2027-05-30"
    },
    null
  ],
  [
    {
      "upToDate": ""
    },
    null
  ]
];
for (const [input, expected] of cases) {
  if(expected === null) assert.throws(()=>resolveGenerationRange(contract,input),{status:400});
  else assert.deepEqual(resolveGenerationRange(contract,input),expected);
}
console.log("PASS: "+cases.length+" generation-range validation scenarios");
