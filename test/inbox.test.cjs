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
  TextEncoder, document:{querySelector:get,createElement:()=>new Element()},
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
  TextEncoder, document: {querySelector: control, createElement: () => new Element()},
  crypto: {getRandomValues: v => v},
  fetch: () => new Promise(resolve => pending.push(resolve))
 });
 const respond = (index, id) => pending[index]({
  ok: true, json: async () => ({events: [{id, attempts: 1, payload: {}}]})
 });
 const refreshStatus = control("#refresh-state");
 assert.equal(refreshStatus.textContent, "Loading inbox…");
 respond(0, "initial");
 await first;
 assert.equal(refreshStatus.textContent, "");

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
 assert.equal(refreshStatus.textContent, "Refreshing inbox…");
 assert.match(shown(), /^newest /, "keep the last loaded cards while refreshing");
 pending[3]({ok: false});
 await earlierFailure;
 assert.equal(refreshStatus.textContent, "Refreshing inbox…", "an older response cannot clear the state");
 respond(4, "latest");
 await latestSuccess;
 assert.equal(refreshStatus.textContent, "");
 assert.match(shown(), /^latest /);
 assert.doesNotMatch(control("#inbox-state").textContent, /Could not refresh/);

 const earlierSuccess = refresh();
 const latestFailure = refresh();
 pending[6]({ok: false});
 await latestFailure;
 assert.equal(refreshStatus.textContent, "");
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
  TextEncoder, document:{querySelector:get,createElement:()=>new Element()},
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

test("clear filters restores the inbox locally and focuses the search",async()=>{
 const elements=new Map();
 let focus, calls=0;
 class Element {
  constructor(){this.value="";this.checked=false;this.hidden=true;this.children=[];this.events={}}
  addEventListener(name,fn){this.events[name]=fn}
  append(...nodes){this.children.push(...nodes)}
  replaceChildren(){this.children=[]}
  focus(){focus=this}
 }
 const get=id=>{
  if(!elements.has(id))elements.set(id,new Element());
  return elements.get(id);
 };
 await vm.runInNewContext(readFileSync("web/app.js","utf8"),{
  TextEncoder, document:{querySelector:get,createElement:()=>new Element()},
  crypto:{getRandomValues:v=>v},
  fetch:async()=>{calls++;return {ok:true,json:async()=>({events:[
   {id:"first",attempts:1,payload:{type:"order.created"}},
   {id:"second",attempts:2,payload:{type:"order.canceled"}}
  ]})}}
 });
 const search=get("#filter-id"),dupes=get("#filter-duplicates"),clear=get("#clear-filters"),events=get("#events");
 assert.equal(clear.hidden,true);
 events.children[0].open=true;
 search.value="does not match";
 search.events.input();
 dupes.checked=true;
 dupes.events.change();
 assert.equal(clear.hidden,false);
 assert.equal(events.children.length,0);
 clear.onclick();
 assert.equal(search.value,"");
 assert.equal(dupes.checked,false);
 assert.equal(clear.hidden,true);
 assert.equal(focus,search);
 assert.equal(events.children.length,2);
 assert.equal(events.children[0].open,true);
 assert.equal(calls,1);
 search.value="  ";
 search.events.input();
 assert.equal(clear.hidden,false);
});

test("invalid test payloads stay in the editor without making a request", async () => {
  const elements = new Map(), requests = [];
  function get(id) {
    if (!elements.has(id)) elements.set(id, {
      value: "", listeners: {}, addEventListener(name, fn){this.listeners[name] = fn;}, replaceChildren(){}, focus(){this.focused = true;}
    });
    return elements.get(id);
  }
  await vm.runInNewContext(readFileSync("web/app.js", "utf8"), {
    TextEncoder, document: {querySelector: get},
    crypto: {getRandomValues: v => v},
    fetch: async (url, options) => {
      requests.push({url, options});
      return {ok: true, status: options ? 201 : 200, json: async () => options ? {id: options.headers["X-Event-Id"], duplicate: false} : {events: []}};
    }
  });
  const payload = get("#payload"), size = get("#payload-size"), button = get("#send-event");
  button.disabled = false;
  assert.equal(size.textContent, new TextEncoder().encode(payload.value).byteLength + " / 16384 bytes");
  const submit = () => get("#event-form").onsubmit({preventDefault(){}, submitter: button});
  for (const invalid of ['{"type":', '[]', 'null', '42', '"event"']) {
    payload.value = invalid;
    await submit();
    assert.equal(requests.length, 1);
    assert.equal(payload.value, invalid);
    assert.equal(payload.focused, true);
    assert.equal(button.disabled, false);
    assert.match(get("#send-state").textContent, /valid JSON object/);
  }
  const head = '{"note":"', tail = '"}';
  const exact = head + "a".repeat(16 * 1024 - head.length - tail.length) + tail;
  const oversized = exact.replace("a","€");
  assert.equal(oversized.length,exact.length);
  payload.value = oversized;
  payload.listeners.input();
  assert.equal(size.textContent, "16386 / 16384 bytes (over limit)");
  assert.equal(requests.length, 1);
  await submit();
  assert.equal(requests.length,1);
  assert.equal(payload.value,oversized);
  assert.match(get("#send-state").textContent,/16 KiB or smaller/);
  payload.value = exact;
  payload.listeners.input();
  assert.equal(size.textContent, "16384 / 16384 bytes");
  await submit();
  assert.equal(requests.length, 3);
  assert.equal(requests[1].options.method, "POST");
  assert.equal(requests[1].options.body, payload.value);
  assert.match(get("#send-state").textContent, /Event stored/);
  assert.equal(button.disabled, false);
});

test("refresh restores focus to the same event summary or the filter if the event is gone",async()=>{
 let rows=[{id:"demo-a",attempts:1,payload:{}},{id:"demo-b",attempts:1,payload:{}}];
 const controls=new Map();
 const doc={querySelector:get,createElement:()=>new Element()};
 class Element {
  constructor(){this.children=[];this.events={};this.value="";}
  addEventListener(name,fn){this.events[name]=fn;}
  append(...children){this.children.push(...children);}
  replaceChildren(){this.children=[];}
  get firstElementChild(){return this.children[0];}
  focus(){doc.activeElement=this;}
 }
 function get(id){
  if(!controls.has(id))controls.set(id,new Element());
  return controls.get(id);
 }
 await vm.runInNewContext(readFileSync("web/app.js","utf8"),{
  TextEncoder,document:doc,crypto:{getRandomValues:v=>v},
  fetch:async()=>({ok:true,json:async()=>({events:rows})})
 });
 const summary=()=>get("#events").children.find(card=>card.firstElementChild.textContent.startsWith("demo-a ·")).firstElementChild;
 const original=summary();
 original.focus();
 rows=[rows[1],{...rows[0],attempts:2}];
 await get("#refresh").onclick();
 assert.notEqual(summary(),original);
 assert.equal(doc.activeElement,summary(),"restore the focused summary by event ID");
 rows=rows.slice(0,1);
 await get("#refresh").onclick();
 assert.equal(doc.activeElement,get("#filter-id"),"missing event returns focus to the filter");
 get("#refresh").focus();
 await get("#refresh").onclick();
 assert.equal(doc.activeElement,get("#refresh"),"do not steal focus from outside the inbox");
});

test("validates event IDs before sending and preserves the exact accepted ID",async()=>{
 const controls=new Map(), posted=[];
 function get(id){
  if(!controls.has(id))controls.set(id,{
   value:"",addEventListener(){},replaceChildren(){},focus(){this.focused=true;}
  });
  return controls.get(id);
 }
 await vm.runInNewContext(readFileSync("web/app.js","utf8"),{
  TextEncoder,document:{querySelector:get},crypto:{getRandomValues:v=>v},
  fetch:async(url,options)=>{
   if(options)posted.push(options);
   return {ok:true,status:options?201:200,json:async()=>options?{id:options.headers["X-Event-Id"],duplicate:false}:{events:[]}};
  }
 });
 const id=get("#event-id"), payload=get("#payload");
 const before=payload.value;
 const submit=()=>get("#event-form").onsubmit({preventDefault(){},submitter:{disabled:false}});
 for(const value of ["","demo id","demo/123","café","demo\n","x".repeat(129)]){
  id.value=value;
  await submit();
  assert.equal(posted.length,0,"invalid ID should not reach the API");
  assert.equal(id.value,value);
  assert.equal(id.focused,true);
  assert.match(get("#send-state").textContent,/1–128/);
  assert.equal(payload.value,before);
 }
 id.value="Demo_1:v2.item-6";
 await submit();
 assert.equal(posted.length,1);
 assert.equal(posted[0].headers["X-Event-Id"],id.value);
 assert.equal(posted[0].body,before);
});

test("keeps one test event in flight even when the form has no submitter", async () => {
  const controls = new Map(), posts = [];
  let finish;
  function get(id) {
    if (!controls.has(id)) controls.set(id,{
      value:"", addEventListener(){}, replaceChildren(){}, focus(){}
    });
    return controls.get(id);
  }
  await vm.runInNewContext(readFileSync("web/app.js", "utf8"),{
    TextEncoder,document:{querySelector:get},crypto:{getRandomValues:v=>v},
    fetch:async (_url, options) => {
      if (!options) return {ok:true,json:async()=>({events:[]})};
      posts.push(options);
      return new Promise(resolve => { finish = resolve; });
    }
  });
  const submit = () => get("#event-form").onsubmit({preventDefault(){},submitter:null});
  const first = submit();
  const firstResult = first.then(() => null, error => error);
  assert.equal(posts.length,1,"submission without an explicit submitter must work");
  assert.equal(get("#send-event").disabled,true);
  const overlapping=submit();
  assert.equal(posts.length,1);
  await overlapping;
  finish({ok:false,status:400,json:async()=>({error:"Try again"})});
  assert.equal(await firstResult,null);
  assert.equal(get("#send-event").disabled,false);
  assert.equal(get("#send-state").textContent,"Try again");
  const retry=submit();
  assert.equal(posts.length,2,"deliberate retries still work after completion");
  finish({ok:true,status:200,json:async()=>({id:posts.at(-1).headers["X-Event-Id"],duplicate:true})});
  await retry;
  assert.equal(get("#send-event").disabled,false);
  assert.match(get("#send-state").textContent,/Duplicate recorded/);
});

test("send feedback identifies the submitted event even if the editor changes", async () => {
  const controls = new Map(), posts = [];
  let finish;
  function get(id) {
    if (!controls.has(id)) controls.set(id,{
      value:"", addEventListener(){}, replaceChildren(){}, focus(){}
    });
    return controls.get(id);
  }
  await vm.runInNewContext(readFileSync("web/app.js", "utf8"),{
    TextEncoder,document:{querySelector:get},crypto:{getRandomValues:v=>v},
    fetch:async (_url, options) => {
      if (!options) return {ok:true,json:async()=>({events:[]})};
      posts.push(options);
      return new Promise(resolve => {finish=resolve;});
    }
  });
  const submit = () => get("#event-form").onsubmit({preventDefault(){},submitter:null});
  const id=get("#event-id"), payload=get("#payload"), status=get("#send-state");
  id.value="demo-original";
  const first=submit();
  assert.match(status.textContent,/demo-original/);
  id.value="demo-next";
  payload.value='{"type":"demo.next"}';
  finish({ok:true,status:201,json:async()=>({id:"demo-original",duplicate:false})});
  await first;
  assert.match(status.textContent,/Event stored: demo-original/);
  assert.equal(id.value,"demo-next");
  assert.equal(payload.value,'{"type":"demo.next"}');
  const second=submit();
  finish({ok:true,status:200,json:async()=>({id:"demo-next",duplicate:true})});
  await second;
  assert.match(status.textContent,/Duplicate recorded: demo-next/);
  assert.equal(posts[0].headers["X-Event-Id"],"demo-original");
  assert.equal(posts[1].headers["X-Event-Id"],"demo-next");
});

test("malformed refresh responses do not discard the last good inbox", async () => {
 const controls=new Map();
 class Element {
  constructor(){this.value="";this.children=[];}
  addEventListener(){}
  append(...children){this.children.push(...children);}
  replaceChildren(){this.children=[];}
 }
 const get=id=>{
  if(!controls.has(id))controls.set(id,new Element());
  return controls.get(id);
 };
 let response={events:[{id:"synthetic-good",attempts:1,payload:{}}]};
 await vm.runInNewContext(readFileSync("web/app.js","utf8"),{
  TextEncoder,document:{querySelector:get,createElement:()=>new Element()},
  crypto:{getRandomValues:v=>v},
  fetch:async()=>({ok:true,json:async()=>response})
 });
 const current=()=>get("#events").children.map(card=>card.children[0].textContent);
 for(const bad of [null,{}, {events:null}, {events:[{id:null,attempts:1,payload:{}}]},
  {events:[{id:"bad-count",attempts:0,payload:{}}]},
  {events:[{id:"same",attempts:1,payload:{}},{id:"same",attempts:2,payload:{}}]},
  {events:[{id:"bad-time",attempts:1,received:{},payload:{}}]}]){
  response=bad;
  await get("#refresh").onclick();
  assert.deepEqual(current(),["synthetic-good · 1 delivery"]);
  assert.match(get("#inbox-state").textContent,/Showing last loaded inbox/);
  assert.equal(get("#refresh-state").textContent,"");
 }
 response={events:[{id:"synthetic-next",attempts:2,payload:{}}]};
 await get("#refresh").onclick();
 assert.deepEqual(current(),["synthetic-next · 2 deliveries"]);
 assert.doesNotMatch(get("#inbox-state").textContent,/Could not refresh/);
});

test("reuse an inbox event ID without sending or changing the payload draft", async()=>{
 const controls=new Map(),posts=[];
 let rows=[
  {id:"sample:order-1",attempts:2,payload:{type:"original"}},
  {id:"legacy invalid/id",attempts:1,payload:{}}
 ];
 const doc={querySelector:get,createElement:()=>new Element()};
 class Element {
  constructor(){this.value="";this.children=[];this.events={};}
  addEventListener(name,fn){this.events[name]=fn;}
  append(...children){this.children.push(...children);}
  replaceChildren(){this.children=[];}
  get firstElementChild(){return this.children[0];}
  focus(){doc.activeElement=this;}
 }
 function get(id){if(!controls.has(id))controls.set(id,new Element());return controls.get(id);}
 await vm.runInNewContext(readFileSync("web/app.js","utf8"),{
  TextEncoder,document:doc,crypto:{getRandomValues:v=>v},
  fetch:async(_url,options)=>{
   if(options)posts.push(options);
   return {ok:true,status:200,json:async()=>options?{id:options.headers["X-Event-Id"],duplicate:true}:{events:rows}};
  }
 });
 const editor=get("#payload"),id=get("#event-id");
 editor.value='{"type":"unsent.synthetic","count":9007199254740993}';
 const draft=editor.value;
 const reuse=()=>get("#events").children[0].children.find(node=>node.textContent==="Use ID in editor");
 assert.ok(reuse(),"valid ID has a reuse action");
 assert.equal(get("#events").children[1].children.some(node=>node.textContent==="Use ID in editor"),false);
 reuse().focus();
 rows=[{...rows[0],attempts:3},rows[1]];
 await get("#refresh").onclick();
 assert.equal(doc.activeElement,reuse(),"keyboard focus survives refresh");
 reuse().onclick();
 assert.equal(posts.length,0);
 assert.equal(id.value,"sample:order-1");
 assert.equal(editor.value,draft);
 assert.equal(doc.activeElement,id);
 assert.match(get("#send-state").textContent,/Payload unchanged/);
 await get("#event-form").onsubmit({preventDefault(){}});
 assert.equal(posts.length,1);
 assert.equal(posts[0].headers["X-Event-Id"],"sample:order-1");
 assert.equal(posts[0].body,draft);
 assert.match(get("#send-state").textContent,/Duplicate recorded: sample:order-1/);
});

test("inbox shows original JSON text without rounding large IDs or reformatting duplicate keys",async()=>{
 const controls=new Map();
 class Element{
  constructor(){this.value="";this.children=[];this.events={};}
  addEventListener(type,fn){this.events[type]=fn;}
  append(...children){this.children.push(...children);}
  replaceChildren(){this.children=[];}
 }
 const get=id=>{
  if(!controls.has(id))controls.set(id,new Element());
  return controls.get(id);
 };
 const original=' {\n  "type": "order.created", "id":9007199254740993, "decimal":1.2300, "x":1, "x":2, "text":"<script>"\n}\n';
 let rows=[
  {id:"precision-demo",attempts:2,payload:JSON.parse(original),payload_text:original},
  {id:"older-server",attempts:1,payload:{type:"legacy"}}
 ];
 await vm.runInNewContext(readFileSync("web/app.js","utf8"),{
  TextEncoder,document:{querySelector:get,createElement:()=>new Element()},
  crypto:{getRandomValues:v=>v},
  fetch:async()=>({ok:true,json:async()=>({events:rows})})
 });
 const cards=()=>get("#events").children;
 assert.equal(cards()[0].children.at(-1).textContent,original);
 assert.equal(cards()[0].children.at(-2).textContent,"Stored JSON text");
 assert.equal(cards()[0].children.at(-1).innerHTML,undefined,"payload remains text, not markup");
 assert.match(cards()[1].children.at(-2).textContent,/Parsed JSON/);
 assert.equal(cards()[1].children.at(-1).textContent,JSON.stringify(rows[1].payload,null,2));
 get("#filter-id").value="ORDER.CREATED";
 get("#filter-id").events.input();
 assert.equal(cards().length,1);
 assert.equal(cards()[0].children.at(-1).textContent,original);
 rows=[{id:"bad-refresh",attempts:1,payload:{},payload_text:123}];
 await get("#refresh").onclick();
 assert.match(get("#inbox-state").textContent,/Showing last loaded inbox/);
 assert.equal(cards()[0].children.at(-1).textContent,original);
});

test("ambiguous delivery acknowledgements never claim success or retry automatically", async () => {
 const controls = new Map(), requests = [];
 const get = id => {
   if (!controls.has(id)) controls.set(id, {value:"", addEventListener(){}, replaceChildren(){}, focus(){}});
   return controls.get(id);
 };
 let reply;
 await vm.runInNewContext(readFileSync("web/app.js", "utf8"), {
   TextEncoder, document:{querySelector:get}, crypto:{getRandomValues:v=>v},
   fetch: async (_url, options) => {
     requests.push(options);
     if (!options) return {ok:true,status:200,json:async()=>({events:[]})};
     return reply();
   }
 });
 const id=get("#event-id"), draft=get("#payload"), status=get("#send-state"), button=get("#send-event");
 id.value="demo-confirmation";
 draft.value='{"type":"synthetic","value":9007199254740993}';
 const original=draft.value;
 const submit=()=>get("#event-form").onsubmit({preventDefault(){}});
 const mock=(body,http=201)=>()=>({ok:http>=200&&http<300,status:http,json:async()=>body});
 for (const response of [
   mock(null), mock({}), mock({id:"wrong-id",duplicate:false}),
   mock({id:id.value,duplicate:"false"}), mock({id:id.value}),
   mock({id:id.value,duplicate:true},201), mock({id:id.value,duplicate:false},200),
   mock({id:id.value,duplicate:false},202), mock({error:"Server error"},500),
   ()=>({ok:true,status:201,json:async()=>{throw Error("Invalid JSON");}}),
   ()=>{throw Error("Network disconnected");}
 ]) {
   reply=response;
   const before=requests.length;
   await submit();
   assert.equal(requests.length,before+1,"no automatic resend or refresh");
   assert.match(status.textContent,/Could not confirm delivery for demo-confirmation/);
   assert.match(status.textContent,/Refresh the inbox before retrying with the same ID/);
   assert.doesNotMatch(status.textContent,/Event stored|Duplicate recorded/);
   assert.equal(button.disabled,false);
   assert.equal(id.value,"demo-confirmation");
   assert.equal(draft.value,original);
 }
 reply=mock({error:"Invalid request"},400);
 await submit();
 assert.match(status.textContent,/Invalid request/);
 reply=mock({id:id.value,duplicate:false},201);
 await submit();
 assert.match(status.textContent,/Event stored: demo-confirmation/);
 reply=mock({id:id.value,duplicate:true},200);
 await submit();
 assert.match(status.textContent,/Duplicate recorded: demo-confirmation/);
});

test("view confirmed event opens the exact inbox card without altering the draft",async()=>{
 const controls=new Map(),requests=[];
 let rows=[{id:"demo-original-extra",attempts:2,payload:{type:"other"}}],reply,finish;
 const doc={querySelector:get,createElement:()=>new Element()};
 class Element{
  constructor(){this.value="";this.hidden=true;this.children=[];this.events={};this.checked=false;}
  addEventListener(name,fn){this.events[name]=fn;}
  append(...children){this.children.push(...children);}
  replaceChildren(){this.children=[];}
  get firstElementChild(){return this.children[0];}
  focus(){doc.activeElement=this;}
 }
 function get(id){if(!controls.has(id))controls.set(id,new Element());return controls.get(id);}
 await vm.runInNewContext(readFileSync("web/app.js","utf8"),{
  TextEncoder,document:doc,crypto:{getRandomValues:v=>v},
  fetch:async(_url,options)=>{
   requests.push(options);
   if(options)return new Promise(resolve=>{finish=()=>resolve(reply);});
   return {ok:true,status:200,json:async()=>({events:rows})};
  }
 });
 const view=get("#view-confirmed"),status=get("#view-state"),id=get("#event-id"),draft=get("#payload"),filter=get("#filter-id"),dupes=get("#filter-duplicates");
 const submit=()=>get("#event-form").onsubmit({preventDefault(){}});
 assert.equal(view.hidden,true);
 id.value="demo-original";
 const sending=submit();
 assert.equal(view.hidden,true);
 id.value="demo-next";draft.value='{"new":true}';
 filter.value="extra";filter.events.input();dupes.checked=true;dupes.events.change();
 rows=[rows[0],{id:"demo-original",attempts:1,payload:{type:"stored"}}];
 reply={ok:true,status:201,json:async()=>({id:"demo-original",duplicate:false})};
 finish();await sending;
 assert.equal(view.hidden,false);
 assert.match(view.ariaLabel,/demo-original$/);
 assert.equal(filter.value,"extra","do not alter filters on send");
 assert.equal(dupes.checked,true);
 const before=requests.length;
 view.onclick();
 assert.equal(requests.length,before,"view uses the last loaded inbox without another request");
 assert.equal(filter.value,"");
 assert.equal(dupes.checked,false);
 const card=get("#events").children[1];
 assert.equal(card.open,true);
 assert.equal(doc.activeElement,card.firstElementChild);
 assert.match(card.firstElementChild.textContent,/^demo-original ·/);
 assert.equal(id.value,"demo-next");
 assert.equal(draft.value,'{"new":true}');
 assert.match(status.textContent,/Cleared filters/);
 filter.value="original";filter.events.input();
 view.onclick();
 assert.equal(filter.value,"original","preserve filters that already show the target");
 rows=rows.slice(0,1);
 await get("#refresh").onclick();
 const oldCount=requests.length;
 view.onclick();
 assert.equal(filter.value,"original","missing target does not clear filters");
 assert.match(status.textContent,/not in the last loaded inbox/);
 assert.equal(requests.length,oldCount);
 const next=submit();
 assert.equal(view.hidden,true,"new send hides previous confirmation");
 reply={ok:true,status:201,json:async()=>({id:"wrong-id",duplicate:false})};
 finish();await next;
 assert.equal(view.hidden,true,"unconfirmed acknowledgement cannot enable view");
});

test("delivery totals describe only loaded and matching IDs, including exact large sums",async()=>{
 const controls=new Map();
 class Element{
  constructor(){this.value="";this.checked=false;this.children=[];this.events={};}
  addEventListener(name,fn){this.events[name]=fn;}
  append(...children){this.children.push(...children);}
  replaceChildren(){this.children=[];}
  focus(){}
 }
 const get=id=>{if(!controls.has(id))controls.set(id,new Element());return controls.get(id);};
 let rows=[
  {id:"demo-a",attempts:1,payload:{type:"order.created"}},
  {id:"demo-b",attempts:4,payload:{type:"order.updated"}},
  {id:"demo-c",attempts:2,payload:{type:"refund.created"}}
 ];
 let requests=0,fail=false;
 await vm.runInNewContext(readFileSync("web/app.js","utf8"),{
  TextEncoder,document:{querySelector:get,createElement:()=>new Element()},
  crypto:{getRandomValues:v=>v},
  fetch:async()=>{requests++;return {ok:!fail,json:async()=>({events:rows})};}
 });
 const summary=()=>get("#inbox-state").textContent;
 const id=get("#filter-id"),dupes=get("#filter-duplicates");
 assert.match(summary(),/Loaded IDs: 7 deliveries, 4 repeats/);
 assert.match(summary(),/latest 50 distinct IDs at most/);
 id.value="order";id.events.input();
 assert.match(summary(),/Matching IDs: 5 deliveries, 3 repeats/);
 assert.match(summary(),/Loaded IDs: 7 deliveries, 4 repeats/);
 dupes.checked=true;dupes.events.change();
 assert.match(summary(),/Matching IDs: 4 deliveries, 3 repeats/);
 id.value="no match";id.events.input();
 assert.match(summary(),/Matching IDs: 0 deliveries, 0 repeats/);
 assert.equal(requests,1,"changing filters does not fetch");
 fail=true;await get("#refresh").onclick();
 assert.match(summary(),/Showing last loaded inbox/);
 assert.match(summary(),/Loaded IDs: 7 deliveries, 4 repeats/);
 get("#clear-filters").onclick();
 fail=false;
 rows=[{id:"big-a",attempts:Number.MAX_SAFE_INTEGER,payload:{}},{id:"big-b",attempts:Number.MAX_SAFE_INTEGER,payload:{}}];
 await get("#refresh").onclick();
 const fmt=new Intl.NumberFormat(),sum=2n*BigInt(Number.MAX_SAFE_INTEGER);
 assert.ok(summary().includes("Loaded IDs: "+fmt.format(sum)+" deliveries, "+fmt.format(sum-2n)+" repeats"),summary());
 rows=[];await get("#refresh").onclick();
 assert.match(summary(),/Loaded IDs: 0 deliveries, 0 repeats/);
});

test("original download is a scoped native link, with no automatic request", async()=>{
 const controls=new Map();
 let calls=0;
 let rows=[
  {id:"demo:1",attempts:2,payload:{},payload_text:" { \"a\":1, \"a\":2 }\n"},
  {id:"legacy",attempts:1,payload:{}},
  {id:"bad/id",attempts:1,payload:{},payload_text:"{}"}
 ];
 const doc={querySelector:get,createElement:tag=>new Element(tag)};
 class Element {
  constructor(tag){this.tag=tag;this.value="";this.children=[];}
  addEventListener(){}
  append(...children){this.children.push(...children)}
  replaceChildren(){this.children=[]}
  get firstElementChild(){return this.children[0]}
  focus(){doc.activeElement=this}
 }
 function get(id){if(!controls.has(id))controls.set(id,new Element());return controls.get(id)}
 await vm.runInNewContext(readFileSync("web/app.js","utf8"),{
  TextEncoder,document:doc,crypto:{getRandomValues:v=>v},
  fetch:async()=>{calls++;return {ok:true,json:async()=>({events:rows})}}
 });
 const cards=()=>get("#events").children;
 const link=()=>cards()[0].children.find(c=>c.tag==="a");
 assert.equal(link().href,"/api/events/original?id=demo%3A1");
 assert.equal(link().textContent,"Download original JSON");
 assert.equal(link().download,"hookbench-event.json");
 assert.equal(cards()[1].children.some(c=>c.tag==="a"),false);
 assert.equal(cards()[2].children.some(c=>c.tag==="a"),false);
 assert.equal(calls,1);
 cards()[0].open=true;
 link().focus();
 await get("#refresh").onclick();
 assert.equal(doc.activeElement,link());
 assert.equal(cards()[0].open,true);
 rows=rows.slice(1);
 await get("#refresh").onclick();
 assert.equal(doc.activeElement,get("#filter-id"));
 assert.equal(calls,3);
});

test("exact retained lookup is separate from inbox and editor and handles stale or invalid results", async () => {
 const controls = new Map(), pending = [], requests = [];
 class Element {
  constructor() { this.value = ""; this.children = []; this.events = {}; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren() { this.children = []; }
  addEventListener(name, fn) { this.events[name] = fn; }
  focus() {}
 }
 const get = id => {
  if (!controls.has(id)) controls.set(id, new Element());
  return controls.get(id);
 };
 await vm.runInNewContext(readFileSync("web/app.js","utf8"), {
  TextEncoder, document: {querySelector:get, createElement:()=>new Element()},
  crypto: {getRandomValues:v=>v},
  fetch: url => {
   requests.push(url);
   if (url === "/api/events") return Promise.resolve({ok:true,json:async()=>({events:[{id:"newest",attempts:1,payload:{}}]})});
   return new Promise(resolve => pending.push(resolve));
  }
 });
 const input = get("#lookup-id"), result = get("#lookup-result"), state = get("#lookup-state");
 const submit = () => get("#lookup-form").onsubmit({preventDefault(){}});
 const set = value => { input.value = value; input.oninput(); };
 const original = ' {"n":9007199254740993,"a":1,"a":2} ';
 const row = id => ({id,received:"2026-01-01T00:00:00Z",attempts:2,payload:{},payload_text:original});
 const respond = (index, r) => pending[index]({ok:true,status:200,json:async()=>({event:r})});
 const editor = get("#event-id").value, payload = get("#payload").value;
 get("#filter-id").value = "new";
 get("#filter-id").events.input();

 set("bad/id"); await submit();
 assert.equal(requests.length,1);
 assert.match(state.textContent,/valid event ID/);

 set("older:1"); const older = submit();
 set("Older:2"); const newer = submit();
 assert.equal(requests[2],"/api/events/lookup?id=Older%3A2");
 respond(1,row("Older:2")); await newer;
 assert.match(state.textContent,/Found Older:2/);
 assert.equal(result.children[0].textContent,"Older:2 · 2 deliveries");
 assert.equal(result.children[2].href,"/api/events/original?id=Older%3A2");
 assert.equal(result.children[3].textContent,original);
 respond(0,row("older:1")); await older;
 assert.equal(result.children[0].textContent,"Older:2 · 2 deliveries");
 assert.equal(get("#filter-id").value,"new");
 assert.equal(get("#event-id").value,editor);
 assert.equal(get("#payload").value,payload);
 assert.match(get("#events").children[0].children[0].textContent,/^newest/);

 set("gone"); const missing = submit();
 pending[2]({ok:false,status:404}); await missing;
 assert.match(state.textContent,/not found/);
 assert.equal(result.children.length,0);

 set("edited"); const edited = submit();
 set("different");
 respond(3,row("edited")); await edited;
 assert.equal(result.children.length,0);
 assert.equal(state.textContent,"");

 set("mismatch"); const mismatch = submit();
 respond(4,row("wrong")); await mismatch;
 assert.match(state.textContent,/Could not look up/);
 assert.equal(result.children.length,0);

 set("broken"); const malformed = submit();
 respond(5,{...row("broken"),payload_text:"not json"}); await malformed;
 assert.match(state.textContent,/Could not look up/);
 assert.equal(result.children.length,0);
});
