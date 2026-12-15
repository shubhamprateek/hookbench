"use strict";
const input = document.querySelector("#event-id");
const payload = document.querySelector("#payload");
const sendState = document.querySelector("#send-state");
const inboxState = document.querySelector("#inbox-state");
const events = document.querySelector("#events");
function newId() {
  input.value = "demo-" + Array.from(crypto.getRandomValues(new Uint32Array(2)), n => n.toString(16)).join("-");
}
newId();
payload.value = JSON.stringify({type: "order.created", order_id: "demo-123"}, null, 2);
document.querySelector("#new-id").onclick = newId;
const idFilter = document.querySelector("#filter-id");
const duplicatesOnly = document.querySelector("#filter-duplicates");
let records = null;
let inboxError = "";
function renderInbox() {
  if (records === null) return;
  const query = idFilter.value.trim().toLowerCase();
  const active = query !== "" || duplicatesOnly.checked;
  const matching = records.filter(record =>
    record.id.toLowerCase().includes(query) && (!duplicatesOnly.checked || record.attempts > 1)
  );
  events.replaceChildren();
  const label = active ? matching.length + " of " + records.length + " recent events match."
    : records.length ? "Most recent " + records.length + " distinct events." : "No events yet.";
  inboxState.textContent = inboxError ? inboxError + " Showing last loaded inbox. " + label : label;
  for (const record of matching) {
    const card = document.createElement("details");
    const title = document.createElement("summary");
    title.textContent = record.id + " · " + record.attempts + (record.attempts === 1 ? " delivery" : " deliveries");
    const timestamp = document.createElement("p");
    timestamp.textContent = new Date(record.received).toLocaleString();
    const code = document.createElement("pre");
    code.textContent = JSON.stringify(record.payload, null, 2);
    card.append(title, timestamp, code);
    events.append(card);
  }
}
idFilter.addEventListener("input", renderInbox);
duplicatesOnly.addEventListener("change", renderInbox);
async function loadInbox() {
  try {
    const response = await fetch("/api/events");
    if (!response.ok) throw Error();
    ({events: records} = await response.json());
    inboxError = "";
    renderInbox();
  } catch {
    inboxError = "Could not refresh the inbox.";
    if (records === null) inboxState.textContent = inboxError;
    else renderInbox();
  }
}
document.querySelector("#refresh").onclick = loadInbox;
document.querySelector("#event-form").onsubmit = async (event) => {
  event.preventDefault();
  sendState.textContent = "Sending…";
  const button = event.submitter;
  button.disabled = true;
  try {
    const response = await fetch("/api/events", {
      method: "POST",
      headers: {"Content-Type": "application/json", "X-Event-Id": input.value},
      body: payload.value
    });
    const result = await response.json();
    if (!response.ok) throw Error(result.error || "Submission failed");
    sendState.textContent = result.duplicate ? "Duplicate recorded. The first payload was kept." : "Event stored. Send again to try deduplication.";
    await loadInbox();
  } catch (error) {
    sendState.textContent = error.message;
  } finally {
    button.disabled = false;
  }
};
loadInbox();
