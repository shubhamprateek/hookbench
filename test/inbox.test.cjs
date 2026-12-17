"use strict";
const {readFileSync}=require("node:fs");
const {test}=require("node:test");
const assert=require("node:assert/strict");
const vm=require("node:vm");

test("filters combine, do not refetch, and persist across refresh",async()=>{
 let calls=0, failed=false;
 class Element {
  constructor(){this.value="";this.checked=false;this.children=[];this.events={};}
  append(...children){this.children.push(...children);}
  replaceChildren(){this.children=[];}
  addEventListener(type,listener){this.events[type]=listener;}
 }
 const controls=new Map();
 const get=id=>{
  if(!controls.has(id))controls.set(id,new Element());
  return controls.get(id);
 };
 let events=[
  {id:"Order-A",attempts:1,payload:{id:"demo"}},
  {id:"Order-B",attempts:2,payload:{id:"demo"}},
  {id:"Refund-A",attempts:3,payload:{id:"demo"}}
 ];
 await vm.runInNewContext(readFileSync("web/app.js","utf8"),{
  document:{querySelector:get,createElement:()=>new Element()},
  crypto:{getRandomValues:v=>v},
  fetch:async()=>{calls++;return {ok:!failed,json:async()=>({events})};}
 });
 const shown=()=>get("#events").children.map(card=>card.children[0].textContent);
 const id=get("#filter-id"),duplicates=get("#filter-duplicates");
 get("#events").children[1].open=true;
 id.value=" oRdEr ";
 id.events.input();
 assert.deepEqual(shown(),["Order-A · 1 delivery","Order-B · 2 deliveries"]);
 duplicates.checked=true;
 duplicates.events.change();
 assert.deepEqual(shown(),["Order-B · 2 deliveries"]);
 assert.match(get("#inbox-state").textContent,/1 of 3/);
 assert.equal(get("#events").children[0].open,true);
 assert.equal(calls,1);
 events=events.map(row=>row.id==="Order-B"?{...row,attempts:3,received:"2026-12-15T00:00:00Z"}:row);
 await get("#refresh").onclick();
 assert.deepEqual(shown(),["Order-B · 3 deliveries"]);
 assert.equal(get("#events").children[0].open,true);
 assert.match(get("#events").children[0].children[1].textContent,/^First received /);
 failed=true;
 await get("#refresh").onclick();
 assert.match(get("#inbox-state").textContent,/Showing last loaded inbox/);
 assert.deepEqual(shown(),["Order-B · 3 deliveries"]);
 id.value="not-found";
 id.events.input();
 assert.deepEqual(shown(),[]);
 assert.match(get("#inbox-state").textContent,/0 of 3/);
 id.value="";
 id.events.input();
 assert.equal(get("#events").children[0].open,true);
 get("#events").children[0].open=false;
 id.value="refund";
 id.events.input();
 id.value="";
 id.events.input();
 assert.equal(get("#events").children[0].open,false);

 get("#events").children[0].open=true;
 const old=events;
 failed=false;
 events=events.filter(row=>row.id!=="Order-B");
 await get("#refresh").onclick();
 events=old;
 await get("#refresh").onclick();
 assert.equal(get("#events").children[0].open,false);
});

test("older refresh responses and errors cannot overwrite the newest result", async () => {
 const controls = new Map();
 class Element {
  constructor() { this.value = ""; this.children = []; }
  addEventListener() {}
  append(...children) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
 }
 function control(id) {
  if (!controls.has(id)) controls.set(id, new Element());
  return controls.get(id);
 }
 const pending = [];
 const first = vm.runInNewContext(readFileSync("web/app.js", "utf8"), {
  document: {querySelector: control, createElement: () => new Element()},
  crypto: {getRandomValues: v => v},
  fetch: () => new Promise(resolve => pending.push(resolve))
 });
 const respond = (index, id) => pending[index]({
  ok: true, json: async () => ({events: [{id, attempts: 1, payload: {}}]})
 });
 respond(0, "initial");
 await first;

 const refresh = control("#refresh").onclick;
 const older = refresh();
 const newer = refresh();
 respond(2, "newest");
 await newer;
 respond(1, "stale");
 await older;
 const shown = () => control("#events").children[0].children[0].textContent;
 assert.match(shown(), /^newest /);

 const earlierFailure = refresh();
 const latestSuccess = refresh();
 respond(4, "latest");
 await latestSuccess;
 pending[3]({ok: false});
 await earlierFailure;
 assert.match(shown(), /^latest /);
 assert.doesNotMatch(control("#inbox-state").textContent, /Could not refresh/);

 const earlierSuccess = refresh();
 const latestFailure = refresh();
 pending[6]({ok: false});
 await latestFailure;
 respond(5, "outdated");
 await earlierSuccess;
 assert.match(shown(), /^latest /);
 assert.match(control("#inbox-state").textContent, /Showing last loaded inbox/);
});

test("matches top-level string event types case-insensitively with the duplicate filter", async () => {
 class Element {
  constructor(){this.value="";this.checked=false;this.children=[];this.events={};this.textContent="";}
  append(...children){this.children.push(...children);}
  replaceChildren(){this.children=[];}
  addEventListener(type,listener){this.events[type]=listener;}
 }
 const elements=new Map();
 const get=id=>{
  if(!elements.has(id))elements.set(id,new Element());
  return elements.get(id);
 };
 const events=[
  {id:"demo-a",attempts:1,payload:{type:"ORDER.created"}},
  {id:"demo-b",attempts:2,payload:{type:" order.updated "}},
  {id:"demo-c",attempts:2,payload:{type:31,nested:{type:"order.created"}}},
  {id:"demo-d",attempts:1,payload:{type:"<synthetic>"}}
 ];
 await vm.runInNewContext(readFileSync("web/app.js","utf8"),{
  document:{querySelector:get,createElement:()=>new Element()},
  crypto:{getRandomValues:v=>v},
  fetch:async()=>({ok:true,json:async()=>({events})})
 });
 const filter=get("#filter-id"), duplicates=get("#filter-duplicates");
 const titles=()=>get("#events").children.map(card=>card.children[0]);
 assert.deepEqual(titles()[3].children,[" · Type: <synthetic>"],"type preview is plain text");
 filter.value=" oRdEr ";
 filter.events.input();
 assert.deepEqual(titles().map(title=>title.textContent),["demo-a · 1 delivery","demo-b · 2 deliveries"]);
 assert.deepEqual(titles()[1].children,[" · Type: order.updated"]);
 duplicates.checked=true;
 duplicates.events.change();
 assert.deepEqual(titles().map(title=>title.textContent),["demo-b · 2 deliveries"]);
 filter.value="DEMO-C";
 filter.events.input();
 assert.equal(titles()[0].textContent,"demo-c · 2 deliveries");
 assert.deepEqual(titles()[0].children,[]);
});
