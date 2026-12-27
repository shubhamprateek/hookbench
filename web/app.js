"use strict";
const input = document.querySelector("#event-id");
const payload = document.querySelector("#payload");
const payloadSize = document.querySelector("#payload-size");
const maxPayloadBytes = 16 * 1024;
const encoder = new TextEncoder();
function payloadBytes() { return encoder.encode(payload.value).byteLength; }
function showPayloadSize() {
  const bytes = payloadBytes();
  payloadSize.textContent = bytes + " / " + maxPayloadBytes + " bytes" +
    (bytes > maxPayloadBytes ? " (over limit)" : "");
}
const sendState = document.querySelector("#send-state");
const inboxState = document.querySelector("#inbox-state");
const events = document.querySelector("#events");
function newId() {
  input.value = "demo-" + Array.from(crypto.getRandomValues(new Uint32Array(2)), n => n.toString(16)).join("-");
}
newId();
payload.value = JSON.stringify({type: "order.created", order_id: "demo-123"}, null, 2);
payload.addEventListener("input", showPayloadSize);
showPayloadSize();
document.querySelector("#new-id").onclick = newId;
const idFilter = document.querySelector("#filter-id");
const duplicatesOnly = document.querySelector("#filter-duplicates");
const clearFilters = document.querySelector("#clear-filters");
let records = null;
let inboxError = "";
let refreshVersion = 0;
const refreshState = document.querySelector("#refresh-state");
const expandedIds = new Set();
let visibleCards = new Map();
let reuseButtons = new Map();
let downloadLinks = new Map();
function validEventId(id) {
  return id.length >= 1 && id.length <= 128 && !/[^a-zA-Z0-9._:-]/.test(id);
}
function eventType(record) {
  return typeof record.payload?.type === "string" ? record.payload.type.trim() : "";
}
const countFormat = new Intl.NumberFormat();
function describeDeliveries(rows) {
  // Each accepted row already has a safe integer count, but their sum can
  // exceed the safe integer range. Keep the aggregation exact.
  const total = rows.reduce((sum, row) => sum + BigInt(row.attempts), 0n);
  const repeats = total - BigInt(rows.length);
  return countFormat.format(total) + (total === 1n ? " delivery, " : " deliveries, ") +
    countFormat.format(repeats) + (repeats === 1n ? " repeat" : " repeats");
}
function renderInbox() {
  const query = idFilter.value.trim().toLowerCase();
  const active = query !== "" || duplicatesOnly.checked;
  clearFilters.hidden = idFilter.value === "" && !duplicatesOnly.checked;
  if (records === null) return;
  const matching = records.filter(record =>
    (record.id.toLowerCase().includes(query) || eventType(record).toLowerCase().includes(query)) &&
    (!duplicatesOnly.checked || record.attempts > 1)
  );
  // Capture native details state before replacing rows. A filter can hide an
  // open event without resetting it, but only keep state for the current inbox.
  const focused = document.activeElement;
  let focusedId = null;
  let focusedControl = "summary";
  for (const [id, card] of visibleCards) {
    if (focused && focused === card.firstElementChild) focusedId = id;
    else if (focused && focused === reuseButtons.get(id)) {
      focusedId = id;
      focusedControl = "reuse";
    } else if (focused && focused === downloadLinks.get(id)) {
      focusedId = id;
      focusedControl = "download";
    }
    if (card.open) expandedIds.add(id);
    else expandedIds.delete(id);
  }
  const inboxIds = new Set(records.map(record => record.id));
  for (const id of expandedIds) {
    if (!inboxIds.has(id)) expandedIds.delete(id);
  }
  visibleCards = new Map();
  reuseButtons = new Map();
  downloadLinks = new Map();
  events.replaceChildren();
  const label = active ? matching.length + " of " + records.length + " recent events match."
    : records.length ? "Most recent " + records.length + " distinct events." : "No events yet.";
  const totals = (active ? " Matching IDs: " + describeDeliveries(matching) + "." : "") +
    " Loaded IDs: " + describeDeliveries(records) + " (latest 50 distinct IDs at most).";
  inboxState.textContent = (inboxError ? inboxError + " Showing last loaded inbox. " : "") + label + totals;
  for (const record of matching) {
    const card = document.createElement("details");
    card.open = expandedIds.has(record.id);
    visibleCards.set(record.id, card);
    const title = document.createElement("summary");
    title.textContent = record.id + " · " + record.attempts + (record.attempts === 1 ? " delivery" : " deliveries");
    const type = eventType(record);
    if (type) {
      const characters = Array.from(type);
      const preview = characters.length > 80 ? characters.slice(0, 80).join("") + "…" : type;
      title.append(" · Type: " + preview);
    }
    const timestamp = document.createElement("p");
    const received = new Date(record.received);
    timestamp.textContent = Number.isFinite(received.getTime())
      ? "First received " + received.toLocaleString() : "First received time unavailable";
    const payloadLabel = document.createElement("p");
    const hasStoredText = typeof record.payload_text === "string";
    payloadLabel.textContent = hasStoredText ? "Stored JSON text" : "Parsed JSON (original text unavailable)";
    const code = document.createElement("pre");
    // Reading the parsed object can round large integers and discard duplicate keys.
    code.textContent = hasStoredText ? record.payload_text : JSON.stringify(record.payload, null, 2);
    card.append(title, timestamp);
    if (validEventId(record.id)) {
      const reuse = document.createElement("button");
      reuse.type = "button";
      reuse.className = "secondary reuse-id";
      reuse.textContent = "Use ID in editor";
      reuse.ariaLabel = "Use event ID " + record.id + " in editor";
      reuse.onclick = () => {
        input.value = record.id;
        if (!sending) sendState.textContent = "Loaded ID: " + record.id + ". Payload unchanged. Send event to test duplicate handling.";
        input.focus();
      };
      reuseButtons.set(record.id, reuse);
      card.append(reuse);
      if (hasStoredText) {
        const download = document.createElement("a");
        download.className = "download-json";
        download.href = "/api/events/original?id=" + encodeURIComponent(record.id);
        download.download = "hookbench-event.json";
        download.textContent = "Download original JSON";
        download.ariaLabel = "Download original JSON for " + record.id;
        downloadLinks.set(record.id, download);
        card.append(download);
      }
    }
    card.append(payloadLabel, code);
    events.append(card);
  }
  if (focusedId !== null) {
    const replacement = focusedControl === "reuse" ? reuseButtons.get(focusedId)
      : focusedControl === "download" ? downloadLinks.get(focusedId)
      : visibleCards.get(focusedId)?.firstElementChild;
    (replacement || idFilter).focus();
  }
}
idFilter.addEventListener("input", renderInbox);
duplicatesOnly.addEventListener("change", renderInbox);
clearFilters.onclick = () => {
  idFilter.value = "";
  duplicatesOnly.checked = false;
  idFilter.focus();
  renderInbox();
};
function validInbox(nextRecords) {
  if (!Array.isArray(nextRecords) || nextRecords.length > 50) return false;
  const ids = new Set();
  for (const row of nextRecords) {
    if (!row || typeof row.id !== "string" || row.id.length === 0 || ids.has(row.id) ||
        !Number.isSafeInteger(row.attempts) || row.attempts < 1 ||
        (row.received != null && typeof row.received !== "string") ||
        (row.payload_text !== undefined && (typeof row.payload_text !== "string" || !row.payload_text.length))) return false;
    ids.add(row.id);
  }
  return true;
}
async function loadInbox() {
  // A manual refresh and post-submission refresh can overlap. Only the latest
  // request may replace the visible inbox or show a refresh error.
  const version = ++refreshVersion;
  refreshState.textContent = records === null ? "Loading inbox…" : "Refreshing inbox…";
  try {
    const response = await fetch("/api/events");
    if (!response.ok) throw Error();
    const {events: nextRecords} = await response.json();
    if (version !== refreshVersion) return;
    if (!validInbox(nextRecords)) throw Error("Invalid inbox response");
    records = nextRecords;
    inboxError = "";
    renderInbox();
  } catch {
    if (version !== refreshVersion) return;
    inboxError = "Could not refresh the inbox.";
    if (records === null) inboxState.textContent = inboxError;
    else renderInbox();
  } finally {
    if (version === refreshVersion) refreshState.textContent = "";
  }
}
document.querySelector("#refresh").onclick = loadInbox;
const sendButton = document.querySelector("#send-event");
const viewConfirmed = document.querySelector("#view-confirmed");
const viewState = document.querySelector("#view-state");
let confirmedId = null;
function resetConfirmation() {
  confirmedId = null;
  viewConfirmed.hidden = true;
  viewState.textContent = "";
}
resetConfirmation();
viewConfirmed.onclick = () => {
  if (confirmedId === null || sending) return;
  // The confirmation proves receipt, not that the ID is in the latest 50.
  if (!records?.some(record => record.id === confirmedId)) {
    viewState.textContent = confirmedId + " is not in the last loaded inbox. Refresh to check the latest 50 distinct IDs.";
    return;
  }
  const cleared = !visibleCards.has(confirmedId);
  if (cleared) {
    idFilter.value = "";
    duplicatesOnly.checked = false;
    renderInbox();
  }
  const card = visibleCards.get(confirmedId);
  card.open = true;
  expandedIds.add(confirmedId);
  card.firstElementChild.focus();
  viewState.textContent = "Opened " + confirmedId + " in the loaded inbox." +
    (cleared ? " Cleared filters to show it." : "");
};
let sending = false;
document.querySelector("#event-form").onsubmit = async (event) => {
  event.preventDefault();
  if (sending) return;
  resetConfirmation();
  const eventId = input.value;
  if (!validEventId(eventId)) {
    sendState.textContent = "Use 1–128 letters, digits, dots, underscores, colons, or hyphens for the event ID.";
    input.focus();
    return;
  }
  try {
    const value = JSON.parse(payload.value);
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw Error();
  } catch {
    sendState.textContent = "Enter a valid JSON object before sending.";
    payload.focus();
    return;
  }
  // Match the server’s limit using UTF-8 bytes, not JavaScript characters.
  if (payloadBytes() > maxPayloadBytes) {
    sendState.textContent = "Payload must be 16 KiB or smaller. Nothing was sent.";
    payload.focus();
    return;
  }
  sendState.textContent = "Sending event: " + eventId + "…";
  sending = true;
  sendButton.disabled = true;
  try {
    const response = await fetch("/api/events", {
      method: "POST",
      headers: {"Content-Type": "application/json", "X-Event-Id": eventId},
      body: payload.value
    });
    const result = await response.json();
    // These are explicit rejections from the API before it stores an event.
    if (!response.ok && [400, 401, 413, 415].includes(response.status)) {
      sendState.textContent = typeof result?.error === "string" && result.error
        ? result.error : "Request rejected. Check the event and try again.";
      return;
    }
    // A success status alone is not proof that this event was stored. Check
    // the ID and the exact new/duplicate acknowledgement contract.
    if (!response.ok || result?.id !== eventId ||
        typeof result.duplicate !== "boolean" ||
        response.status !== (result.duplicate ? 200 : 201)) throw Error("Unconfirmed delivery");
    sendState.textContent = result.duplicate
      ? "Duplicate recorded: " + eventId + ". The first payload was kept."
      : "Event stored: " + eventId + ". Send the same ID again to try deduplication.";
    await loadInbox();
    confirmedId = eventId;
    viewConfirmed.textContent = "View confirmed event: " + eventId;
    viewConfirmed.ariaLabel = viewConfirmed.textContent;
    viewConfirmed.hidden = false;
  } catch {
    // A lost or malformed response can follow a successful write. Never
    // automatically retry, since each accepted attempt increments the count.
    sendState.textContent = "Could not confirm delivery for " + eventId +
      ". Refresh the inbox before retrying with the same ID. The first payload may already be stored.";
  } finally {
    sending = false;
    sendButton.disabled = false;
  }
};
// Exact lookup is independent from the recent snapshot, filters and editor.
const lookupInput = document.querySelector("#lookup-id");
const lookupState = document.querySelector("#lookup-state");
const lookupResult = document.querySelector("#lookup-result");
let lookupVersion = 0;
lookupInput.oninput = () => {
  ++lookupVersion;
  lookupResult.replaceChildren();
  lookupState.textContent = "";
};
document.querySelector("#lookup-form").onsubmit = async event => {
  event.preventDefault();
  const version = ++lookupVersion;
  const id = lookupInput.value;
  lookupResult.replaceChildren();
  if (!validEventId(id)) {
    lookupState.textContent = "Enter an exact, valid event ID.";
    lookupInput.focus();
    return;
  }
  lookupState.textContent = "Looking up " + id + "…";
  try {
    const response = await fetch("/api/events/lookup?id=" + encodeURIComponent(id));
    if (version !== lookupVersion) return;
    if (response.status === 404) {
      lookupState.textContent = id + " was not found in retained history.";
      return;
    }
    if (!response.ok) throw Error();
    const {event: record} = await response.json();
    if (version !== lookupVersion) return;
    if (!validInbox([record]) || record.id !== id ||
        typeof record.received !== "string" || typeof record.payload_text !== "string") throw Error();
    JSON.parse(record.payload_text); // Do not render malformed original text.
    const title = document.createElement("p");
    title.textContent = record.id + " · " + record.attempts + (record.attempts === 1 ? " delivery" : " deliveries");
    const timestamp = document.createElement("p");
    const received = new Date(record.received);
    timestamp.textContent = Number.isFinite(received.getTime())
      ? "First received " + received.toLocaleString() : "First received time unavailable";
    const download = document.createElement("a");
    download.className = "download-json";
    download.href = "/api/events/original?id=" + encodeURIComponent(id);
    download.download = "hookbench-event.json";
    download.textContent = "Download original JSON";
    download.ariaLabel = "Download original JSON for " + id;
    const code = document.createElement("pre");
    code.textContent = record.payload_text;
    lookupResult.append(title, timestamp, download, code);
    lookupState.textContent = "Found " + id + " in retained history. Inbox filters are unchanged.";
  } catch {
    if (version === lookupVersion) lookupState.textContent = "Could not look up " + id + ". Try again.";
  }
};
loadInbox();
