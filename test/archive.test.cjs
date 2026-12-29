"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {createHash, webcrypto} = require("node:crypto");
const {readFileSync} = require("node:fs");
const vm = require("node:vm");
const {verify, bind} = require("../web/archive.js");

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
  // Evaluate the real browser script with no module or fetch; any attempted
  // network call would fail the check rather than silently mocking the upload.
  vm.runInNewContext(readFileSync("web/archive.js","utf8"), {
    document:{querySelector:id=>({"#archive-file":fileInput,"#verify-archive":button,"#archive-status":status})[id]},
    ArrayBuffer, TextEncoder, TextDecoder, atob, btoa, crypto:webcrypto
  });
  assert.equal(button.disabled,true);
  let resolveRead;
  let reads=0;
  fileInput.files=[{size:200,arrayBuffer:()=>{reads++;return new Promise(resolve=>{resolveRead=resolve;});}}];
  handlers.get("file:change")();
  assert.equal(button.disabled,false);
  const run=handlers.get("button:click")();
  assert.equal(button.disabled,true);
  assert.equal(fileInput.disabled,true);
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
});
