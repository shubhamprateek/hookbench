"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {createHash, webcrypto} = require("node:crypto");
const {readFileSync} = require("node:fs");
const vm = require("node:vm");
const {verify, compare} = require("../web/archive.js");

const bytes = value => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value)).buffer;
const event = (sequence = "1", id = "demo-1", attempts = "1", payload = Buffer.from(' {"large":9007199254740993,"a":1,"a":2} ')) => ({
  sequence, id, received: "2026-12-01T00:00:00Z", attempts,
  payload_base64: payload.toString("base64"),
  payload_sha256: createHash("sha256").update(payload).digest("hex")
});
const archive = (...events) => ({format:"hookbench-events", version:1, events, event_count:events.length});
const check = value => verify(bytes(value), webcrypto.subtle);

test("verifies exact original bytes, legacy arbitrary bytes, empty archive and large integer counts", async () => {
  assert.deepEqual(await check(archive()), {events:0, deliveries:"0"});
  const data = archive(event("-2", "legacy-\uFEFF", "9223372036854775807", Buffer.from([0,0xff,0x80])),
    event("9223372036854775807", "demo-2", "9223372036854775807"));
  assert.deepEqual(await check(data), {events:2, deliveries:"18446744073709551614"});
  assert.deepEqual(await check(archive(event("1", "demo-empty", "1", Buffer.alloc(0)))), {events:1, deliveries:"1"});
});

test("rejects corruption, ambiguous fields, inconsistent metadata and unsafe bounds", async () => {
  const base = archive(event());
  const clone = () => structuredClone(base);
  const altered = clone(); altered.events[0].payload_base64 = Buffer.from("corrupted").toString("base64");
  await assert.rejects(check(altered), /Event 1: Payload SHA-256 mismatch/);
  const duplicateField = JSON.stringify(base).replace('"id":"demo-1"', '"id":"demo-1","\\u0069d":"demo-1"');
  await assert.rejects(check(duplicateField), /duplicate fields/);
  await assert.rejects(check(JSON.stringify(base).slice(0,-2)), /complete UTF-8 JSON/);
  await assert.rejects(verify(Uint8Array.from([0xff,0xfe]).buffer, webcrypto.subtle), /UTF-8/);
  await assert.rejects(verify(new ArrayBuffer(8*1024*1024+1), webcrypto.subtle), /8 MiB/);
  await assert.rejects(verify(bytes(base), undefined), /SHA-256 is unavailable/);
  await assert.rejects(check({...base, version:2}), /Unsupported archive/);
  await assert.rejects(check({...base, event_count:2}), /inconsistent event count/);
  await assert.rejects(check(archive(...Array.from({length:501},(_,i)=> event(String(i), "demo-"+i)))), /inconsistent event count/);
  await assert.rejects(check(archive(event("1"),event("2"))), /Duplicate ID/);
  await assert.rejects(check(archive(event("2"),event("1","demo-2"))), /out-of-order sequence/);
  for (const attempts of ["0","-1","01","1\n","9223372036854775808","123456789012345678901234567890"]) {
    await assert.rejects(check(archive(event("1","demo-1",attempts))), /Event 1/);
  }
  await assert.rejects(check(archive(event("1","a".repeat(129)))), /metadata/);
  await assert.rejects(check(archive(event("1","\uD800"))), /metadata/);
  await assert.rejects(check(archive(event("1","demo-oversized","1",Buffer.alloc(16385)))), /oversized Base64/);
  const noncanonical = archive(event("1","demo-1","1",Buffer.from([0])));
  noncanonical.events[0].payload_base64 = "AB==";
  await assert.rejects(check(noncanonical), /Invalid or oversized Base64/);
  const nested = clone(); nested.events[0].extra={x:1};
  await assert.rejects(check(nested), /nesting/);
});

test("local file picker runs the actual verifier without fetch, disables concurrent checks, and recovers", async () => {
  const handlers = new Map();
  const button = {disabled:false, addEventListener:(event,fn)=>handlers.set("button:"+event, fn)};
  const fileInput = {files:[], disabled:false, addEventListener:(event,fn)=>handlers.set("file:"+event, fn)};
  const status = {textContent:""};
  const comparisonInput = {files:[],disabled:false,addEventListener:(event,fn)=>handlers.set("comparison:"+event,fn)};
  const compareButton = {disabled:false,addEventListener:(event,fn)=>handlers.set("compare:"+event,fn)};
  const compareStatus = {textContent:""};
  const cancelVerify = {disabled:false,addEventListener:(event,fn)=>handlers.set("cancel-verify:"+event,fn)};
  const cancelCompare = {disabled:false,addEventListener:(event,fn)=>handlers.set("cancel-compare:"+event,fn)};
  // Evaluate the real browser script with no module or fetch; any attempted
  // network call would fail the check rather than silently mocking the upload.
  vm.runInNewContext(readFileSync("web/archive.js","utf8"), {
    document:{querySelector:id=>({"#archive-file":fileInput,"#verify-archive":button,"#archive-status":status,"#comparison-file":comparisonInput,"#compare-archives":compareButton,"#comparison-status":compareStatus,"#cancel-verify":cancelVerify,"#cancel-compare":cancelCompare})[id]},
    ArrayBuffer, TextEncoder, TextDecoder, atob, btoa, crypto:webcrypto
  });
  assert.equal(button.disabled,true);
  assert.equal(compareButton.disabled,true);
  let resolveRead;
  let reads=0;
  fileInput.files=[{size:200,arrayBuffer:()=>{reads++;return new Promise(resolve=>{resolveRead=resolve;});}}];
  handlers.get("file:change")();
  assert.equal(button.disabled,false);
  const run=handlers.get("button:click")();
  assert.equal(button.disabled,true);
  assert.equal(fileInput.disabled,true);
  assert.equal(comparisonInput.disabled,true);
  assert.equal(compareButton.disabled,true);
  await handlers.get("button:click")();
  assert.equal(reads,1);
  resolveRead(bytes(archive(event())));
  await run;
  assert.match(status.textContent,/Verified 1 event\(s\), 1 delivery attempt\(s\)/);
  assert.equal(fileInput.disabled,false);
  assert.equal(button.disabled,false);
  fileInput.files=[{size:200,arrayBuffer:async()=>bytes("invalid")}];
  handlers.get("file:change")();
  assert.equal(status.textContent,"");
  await handlers.get("button:click")();
  assert.match(status.textContent,/verification failed/);
  assert.equal(button.disabled,false);
  fileInput.files=[{size:8*1024*1024+1,arrayBuffer:()=>{throw Error("should not read")}}];
  handlers.get("file:change")();
  await handlers.get("button:click")();
  assert.match(status.textContent,/Nothing was uploaded/);
  fileInput.files=[{size:200,arrayBuffer:async()=>bytes(archive(event()))}];
  comparisonInput.files=[{size:200,arrayBuffer:async()=>bytes(archive(event("2","demo-1","2")))}];
  handlers.get("file:change")(); handlers.get("comparison:change")();
  assert.equal(compareButton.disabled,false);
  await handlers.get("compare:click")();
  assert.match(compareStatus.textContent,/changed shared IDs: 1/);
  assert.match(compareStatus.textContent,/attempts increased 1/);
  assert.equal(compareButton.disabled,false);
  assert.equal(comparisonInput.disabled,false);
  comparisonInput.files=[{size:200,arrayBuffer:async()=>bytes("invalid")}];
  handlers.get("comparison:change")();
  assert.equal(compareStatus.textContent,"");
  await handlers.get("compare:click")();
  assert.match(compareStatus.textContent,/Archive comparison failed: Comparison:/);
  assert.doesNotMatch(compareStatus.textContent,/demo-1/);
  comparisonInput.files=[{size:200,arrayBuffer:async()=>{throw Error("private-filename.json")}}];
  handlers.get("comparison:change")();
  await handlers.get("compare:click")();
  assert.match(compareStatus.textContent,/Could not read the selected archive/);
  assert.doesNotMatch(compareStatus.textContent,/private-filename/);
  let readsDuringComparison=0, finishBaseline;
  fileInput.files=[{size:200,arrayBuffer:()=>{readsDuringComparison++;return new Promise(resolve=>{finishBaseline=resolve;})}}];
  comparisonInput.files=[{size:200,arrayBuffer:async()=>bytes(archive(event()))}];
  handlers.get("file:change")(); handlers.get("comparison:change")();
  const pending=handlers.get("compare:click")();
  assert.equal(button.disabled,true);assert.equal(compareButton.disabled,true);
  await handlers.get("button:click")();
  await handlers.get("compare:click")();
  assert.equal(readsDuringComparison,1);
  finishBaseline(bytes(archive(event())));
  await pending;
  assert.match(compareStatus.textContent,/unchanged shared IDs: 1/);
  assert.equal(button.disabled,false);
});

test("compares verified files by exact IDs and reports all change dimensions without values", async () => {
  const same=event("1","same","9223372036854775807");
  const removed=event("2","old","3");
  const changed=event("3","change","9007199254740993",Buffer.from([0,255]));
  const decreased=event("4","decreased","7");
  const reference=archive(same,removed,changed,decreased);
  const candidate=archive(same,event("2","new","5"),{
    ...changed, sequence:"4", attempts:"9007199254740994", received:"2026-12-02T00:00:00Z",
    payload_base64:Buffer.from([0,254]).toString("base64"),
    payload_sha256:createHash("sha256").update(Buffer.from([0,254])).digest("hex")
  }, {...decreased,sequence:"5",attempts:"6"});
  const result=await compare(bytes(reference),bytes(candidate),webcrypto.subtle);
  assert.deepEqual(result,{
    baselineEvents:4,comparisonEvents:4,
    baselineDeliveries:(9223372036854775807n+3n+9007199254740993n+7n).toString(),
    comparisonDeliveries:(9223372036854775807n+5n+9007199254740994n+6n).toString(),
    added:1,missing:1,unchanged:1,changed:2,attemptsIncreased:1,attemptsDecreased:1,
    payloadChanged:1,receivedChanged:1,sequenceChanged:2
  });
  assert.deepEqual(await compare(bytes(archive()),bytes(archive()),webcrypto.subtle),{
    baselineEvents:0,comparisonEvents:0,baselineDeliveries:"0",comparisonDeliveries:"0",
    added:0,missing:0,unchanged:0,changed:0,attemptsIncreased:0,attemptsDecreased:0,
    payloadChanged:0,receivedChanged:0,sequenceChanged:0
  });
  const corrupt=structuredClone(candidate); corrupt.events[0].payload_base64="";
  await assert.rejects(compare(bytes(reference),bytes(corrupt),webcrypto.subtle),/Comparison: Event 1: Payload SHA-256 mismatch/);
  await assert.rejects(compare(bytes(corrupt),bytes(reference),webcrypto.subtle),/Baseline: Event 1: Payload SHA-256 mismatch/);
  const caseDifference=await compare(bytes(archive(event("1","Case"))),bytes(archive(event("1","case"))),webcrypto.subtle);
  assert.equal(caseDifference.added,1);assert.equal(caseDifference.missing,1);assert.equal(caseDifference.changed,0);
});

function browserControls(subtle = webcrypto.subtle) {
  const controls = new Map();
  const get = id => {
    if (!controls.has(id)) controls.set(id, {
      disabled: false, files: [], textContent: "", handlers: {},
      addEventListener(type, fn) { this.handlers[type] = fn; }
    });
    return controls.get(id);
  };
  vm.runInNewContext(readFileSync("web/archive.js", "utf8"), {
    document: {querySelector: get},
    ArrayBuffer, TextEncoder, TextDecoder, atob, btoa, crypto: {subtle}
  });
  const choose = (id, file) => {
    const input = get(id);
    input.files = [file];
    input.handlers.change();
  };
  return {get, choose, click: id => get(id).handlers.click()};
}

test("an invalid baseline stops comparison before the second file is read", async () => {
  const {choose, get, click} = browserControls();
  let candidateReads = 0;
  choose("#archive-file", {size: 20, arrayBuffer: async () => bytes("invalid")});
  choose("#comparison-file", {size: 200, arrayBuffer: async () => {
    candidateReads++;
    return bytes(archive(event()));
  }});
  await click("#compare-archives");
  assert.match(get("#comparison-status").textContent, /Baseline:.*complete UTF-8 JSON/);
  assert.equal(candidateReads, 0);
  assert.equal(get("#compare-archives").disabled, false);
});

test("cancelling a baseline read holds admission and never reads the candidate", async () => {
  const {choose, get, click} = browserControls();
  let finish, baselineReads = 0, candidateReads = 0;
  choose("#archive-file", {size: 200, arrayBuffer: () => {
    baselineReads++;
    return new Promise(resolve => {finish = resolve;});
  }});
  choose("#comparison-file", {size: 200, arrayBuffer: async () => {
    candidateReads++;
    return bytes(archive(event()));
  }});
  const pending = click("#compare-archives");
  assert.equal(get("#cancel-compare").disabled, false);
  assert.equal(get("#cancel-verify").disabled, true);
  click("#cancel-compare");
  assert.match(get("#comparison-status").textContent, /Cancelling/);
  assert.equal(get("#cancel-compare").disabled, true);
  assert.equal(get("#archive-file").disabled, true);
  assert.equal(get("#comparison-file").disabled, true);
  await click("#verify-archive");
  await click("#compare-archives");
  assert.equal(baselineReads, 1);
  finish(bytes(archive(event())));
  await pending;
  assert.equal(candidateReads, 0);
  assert.match(get("#comparison-status").textContent, /Archive check cancelled/);
  assert.doesNotMatch(get("#comparison-status").textContent, /unchanged shared IDs/);
  assert.equal(get("#archive-file").disabled, false);
  assert.equal(get("#compare-archives").disabled, false);
  choose("#archive-file", {size: 200, arrayBuffer: async () => bytes(archive(event()))});
  await click("#compare-archives");
  assert.equal(candidateReads, 1);
  assert.match(get("#comparison-status").textContent, /unchanged shared IDs: 1/);
});

test("cancelling a pending digest stops the remaining events and recovers", async () => {
  let resolveDigest, started, count = 0;
  const firstStarted = new Promise(resolve => {started = resolve;});
  const subtle = {digest: (algorithm, data) => {
    count++;
    if (count === 1) {
      const pending = new Promise(resolve => {resolveDigest = resolve;});
      started();
      return pending.then(() => webcrypto.subtle.digest(algorithm, data));
    }
    return webcrypto.subtle.digest(algorithm, data);
  }};
  const {choose, get, click} = browserControls(subtle);
  choose("#archive-file", {size: 400, arrayBuffer: async () => bytes(archive(event("1","first"),event("2","second")))});
  const pending = click("#verify-archive");
  await firstStarted;
  assert.equal(get("#cancel-verify").disabled, false);
  click("#cancel-verify");
  assert.equal(get("#verify-archive").disabled, true);
  assert.equal(get("#cancel-verify").disabled, true);
  resolveDigest();
  await pending;
  assert.equal(count, 1, "cancelled verification must not start a second digest");
  assert.match(get("#archive-status").textContent, /Archive check cancelled/);
  await click("#verify-archive");
  assert.equal(count, 3);
  assert.match(get("#archive-status").textContent, /Verified 2 event/);
  assert.equal(get("#cancel-verify").disabled, true);
});

test("candidate is read only after baseline verification; cancellation hides pending read errors", async () => {
  const {choose, get, click} = browserControls();
  let candidateStarted, failRead;
  const started = new Promise(resolve => {candidateStarted = resolve;});
  choose("#archive-file", {size: 200, arrayBuffer: async () => bytes(archive(event()))});
  choose("#comparison-file", {size: 200, arrayBuffer: () => {
    assert.match(get("#comparison-status").textContent, /Baseline verified/);
    candidateStarted();
    return new Promise((_, reject) => {failRead = reject;});
  }});
  const pending = click("#compare-archives");
  await started;
  click("#cancel-compare");
  failRead(new Error("private-filename.json"));
  await pending;
  assert.match(get("#comparison-status").textContent, /Archive check cancelled/);
  assert.doesNotMatch(get("#comparison-status").textContent, /private-filename|comparison failed|unchanged shared IDs/);
  assert.equal(get("#compare-archives").disabled, false);

  // A payload digest failure must stop the comparison as well as bad JSON.
  const bad = archive(event());
  bad.events[0].payload_base64 = "";
  choose("#archive-file", {size: 200, arrayBuffer: async () => bytes(bad)});
  let otherRead = false;
  choose("#comparison-file", {size: 200, arrayBuffer: async () => {
    otherRead = true;
    return bytes(archive(event()));
  }});
  await click("#compare-archives");
  assert.equal(otherRead, false);
  assert.match(get("#comparison-status").textContent, /Baseline: Event 1: Payload SHA-256 mismatch/);
});

test("verifies and compares independently bounded 500-row 8 MiB archives with maximum-sized payloads", async () => {
  const full = Buffer.alloc(16 * 1024, 0x61);
  const empty = Buffer.alloc(0);
  const rows = Array.from({length: 500}, (_,i) => event(String(i+1), "synthetic-"+i, "1", i < 375 ? full : empty));
  const json = JSON.stringify(archive(...rows));
  const max = 8 * 1024 * 1024;
  assert(json.length <= max);
  const exact = bytes(json + " ".repeat(max-json.length));
  assert.equal(exact.byteLength, max);
  const result = await compare(exact, exact, webcrypto.subtle);
  assert.equal(result.baselineEvents, 500);
  assert.equal(result.comparisonDeliveries, "500");
  assert.equal(result.unchanged, 500);
  assert.equal(result.changed, 0);
  await assert.rejects(compare(exact, new ArrayBuffer(max+1), webcrypto.subtle), /Comparison:.*8 MiB/);
});
