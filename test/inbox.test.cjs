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
 const events=[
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
 id.value=" oRdEr ";
 id.events.input();
 assert.deepEqual(shown(),["Order-A · 1 delivery","Order-B · 2 deliveries"]);
 duplicates.checked=true;
 duplicates.events.change();
 assert.deepEqual(shown(),["Order-B · 2 deliveries"]);
 assert.match(get("#inbox-state").textContent,/1 of 3/);
 assert.equal(calls,1);
 await get("#refresh").onclick();
 assert.deepEqual(shown(),["Order-B · 2 deliveries"]);
 failed=true;
 await get("#refresh").onclick();
 assert.match(get("#inbox-state").textContent,/Showing last loaded inbox/);
 assert.deepEqual(shown(),["Order-B · 2 deliveries"]);
 id.value="not-found";
 id.events.input();
 assert.deepEqual(shown(),[]);
 assert.match(get("#inbox-state").textContent,/0 of 3/);
});
