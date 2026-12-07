import assert from "node:assert/strict";
import { prefetchLimit,startRoutePrefetch } from "../artifacts/riviera-bms/src/lib/route-prefetch.ts";
const tick=()=>new Promise(r=>setImmediate(r));
assert.equal(prefetchLimit(false),4);
assert.equal(prefetchLimit(true),2);
assert.equal(prefetchLimit(false,{saveData:true}),0);
assert.equal(prefetchLimit(true,{effectiveType:"3g"}),0);
assert.equal(prefetchLimit(false,{downlink:1}),0);
async function run(limit, stopAfter) {
  let queue=[], calls=0, peak=0, active=0;
  const schedule=fn=>{const job={fn,cancel:false};queue.push(job);return()=>{job.cancel=true}};
  const imports=Array.from({length:19},()=>async()=>{calls++;active++;peak=Math.max(peak,active);await tick();active--});
  const stop=startRoutePrefetch(imports,limit,schedule,()=>true);
  while(queue.length){
    const job=queue.shift();
    if(!job.cancel)job.fn();
    await tick();await tick();
    if(calls===stopAfter)stop();
  }
  assert.ok(peak<=1);
  return calls;
}
assert.equal(await run(4),4);
assert.equal(await run(2),2);
assert.equal(await run(0),0);
assert.equal(await run(4,1),1);
console.log("PASS: background route imports 19 → max 4 desktop / 2 mobile / 0 constrained; cancellation and single in-flight import");
