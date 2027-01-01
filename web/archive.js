"use strict";

// Archive verification is local-only. It has no network, storage, or DOM
// dependency; the UI below reads a user-selected file and displays only counts.
const archiveVerifier = (() => {
  const maxBytes = 8 * 1024 * 1024;
  const maxRows = 500;
  const maxPayloadBytes = 16 * 1024;
  const maxInt64 = (1n << 63n) - 1n;
  const minInt64 = -(1n << 63n);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true});

  function fail(message) {
    throw new Error(message);
  }

  function ensureActive(operation) {
    if (operation?.cancelled) fail("Archive check cancelled.");
  }

  // JSON.parse accepts repeated keys. Walk only strings and containers in the
  // already-valid JSON to reject that ambiguity, including escaped aliases.
  // The version 1 envelope contains only an object, an array and row objects.
  function rejectAmbiguousKeys(text) {
    const stack = [];
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === "{" || c === "[") {
        if (stack.length === 3) fail("Archive nesting exceeds version 1 format.");
        stack.push(c === "{" ? new Set() : null);
      } else if (c === "}" || c === "]") {
        stack.pop();
      } else if (c === '"') {
        const start = i;
        for (i++; i < text.length; i++) {
          if (text[i] === "\\") i++;
          else if (text[i] === '"') break;
        }
        let next = i + 1;
        while (text[next] === " " || text[next] === "\n" || text[next] === "\r" || text[next] === "\t") next++;
        if (text[next] !== ":") continue;
        const keys = stack[stack.length - 1];
        const key = JSON.parse(text.slice(start, i + 1));
        if (keys.has(key)) fail("Archive contains duplicate fields.");
        keys.add(key);
      }
    }
  }

  function exactFields(value, names) {
    return value !== null && typeof value === "object" && !Array.isArray(value) &&
      Object.keys(value).length === names.length &&
      names.every(name => Object.prototype.hasOwnProperty.call(value, name));
  }

  function validText(value, max) {
    if (typeof value !== "string" || !value.length || value.length > max) return false;
    const bytes = encoder.encode(value);
    // Encoding replaces lone surrogate code units. Reject those rather than
    // claiming that a value not representable in the original UTF-8 is valid.
    return bytes.length <= max && decoder.decode(bytes) === value;
  }

  function int64(value) {
    if (typeof value !== "string" || value.length > 20 || !/^(0|-?[1-9][0-9]*)$/.test(value)) {
      fail("Invalid decimal integer.");
    }
    const number = BigInt(value);
    if (number.toString() !== value || number < minInt64 || number > maxInt64) fail("Invalid signed 64-bit decimal integer.");
    return number;
  }

  function payloadBytes(value) {
    if (typeof value !== "string" || value.length > Math.ceil(maxPayloadBytes / 3) * 4 ||
        value.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(value)) {
      fail("Invalid or oversized Base64 payload.");
    }
    let decoded;
    try { decoded = atob(value); }
    catch { fail("Invalid Base64 payload."); }
    // Reject noncanonical padding and estimates that round the byte cap up.
    if (decoded.length > maxPayloadBytes || btoa(decoded) !== value) fail("Invalid or oversized Base64 payload.");
    return Uint8Array.from(decoded, char => char.charCodeAt(0));
  }

  async function validate(bytes, subtle, operation) {
    ensureActive(operation);
    if (!(bytes instanceof ArrayBuffer) || bytes.byteLength > maxBytes) fail("Archive must be at most 8 MiB.");
    if (!subtle || typeof subtle.digest !== "function") fail("SHA-256 is unavailable. Open HookBench over HTTPS or localhost.");
    let text, envelope;
    try {
      text = decoder.decode(bytes);
      envelope = JSON.parse(text);
    } catch {
      fail("Archive is not complete UTF-8 JSON.");
    }
    rejectAmbiguousKeys(text);
    if (!exactFields(envelope, ["format", "version", "events", "event_count"]) ||
        envelope.format !== "hookbench-events" || envelope.version !== 1 ||
        !Array.isArray(envelope.events) || envelope.events.length > maxRows ||
        !Number.isInteger(envelope.event_count) || envelope.event_count !== envelope.events.length) {
      fail("Unsupported archive format or inconsistent event count.");
    }
    const ids = new Set();
    let previous = null;
    let deliveries = 0n;
    for (const [index, row] of envelope.events.entries()) {
      ensureActive(operation);
      try {
        if (!exactFields(row, ["sequence", "id", "received", "attempts", "payload_base64", "payload_sha256"]) ||
            !validText(row.id, 128) || !validText(row.received, 64) ||
            typeof row.payload_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(row.payload_sha256)) {
          fail("Invalid event metadata or digest.");
        }
        const seq = int64(row.sequence);
        const attempts = int64(row.attempts);
        if (attempts <= 0n || ids.has(row.id) || (previous !== null && seq <= previous)) {
          fail("Duplicate ID, invalid attempts or out-of-order sequence.");
        }
        const payload = payloadBytes(row.payload_base64);
        const digest = new Uint8Array(await subtle.digest("SHA-256", payload));
        ensureActive(operation);
        const hex = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
        if (hex !== row.payload_sha256) fail("Payload SHA-256 mismatch.");
        ids.add(row.id);
        previous = seq;
        deliveries += attempts;
      } catch (error) {
        // Do not expose event IDs, filenames or payloads in status output.
        fail("Event " + (index + 1) + ": " + error.message);
      }
    }
    return {rows: envelope.events, summary: {events: envelope.events.length, deliveries: deliveries.toString()}};
  }

  async function verify(bytes, subtle) {
    return (await validate(bytes, subtle)).summary;
  }

  // Both archives must independently pass the same bounded validation.
  // Match exact case-sensitive event IDs, not sequence, display order, or
  // parsed JSON. Comparing canonical Base64 preserves exact original bytes.
  async function compare(beforeBytes, afterBytes, subtle) {
    let before, after;
    try { before = await validate(beforeBytes, subtle); }
    catch (error) { fail("Baseline: " + error.message); }
    try { after = await validate(afterBytes, subtle); }
    catch (error) { fail("Comparison: " + error.message); }
    return compareValidated(before, after);
  }

  function compareValidated(before, after) {
    const previous = new Map(before.rows.map(row => [row.id, row]));
    const report = {
      baselineEvents: before.summary.events, comparisonEvents: after.summary.events,
      baselineDeliveries: before.summary.deliveries, comparisonDeliveries: after.summary.deliveries,
      added: 0, missing: 0, unchanged: 0, changed: 0,
      attemptsIncreased: 0, attemptsDecreased: 0,
      payloadChanged: 0, receivedChanged: 0, sequenceChanged: 0
    };
    for (const row of after.rows) {
      const old = previous.get(row.id);
      if (!old) { report.added++; continue; }
      previous.delete(row.id);
      const attemptsChanged = BigInt(row.attempts) - BigInt(old.attempts);
      const payloadChanged = row.payload_base64 !== old.payload_base64;
      const receivedChanged = row.received !== old.received;
      const sequenceChanged = row.sequence !== old.sequence;
      if (attemptsChanged > 0n) report.attemptsIncreased++;
      if (attemptsChanged < 0n) report.attemptsDecreased++;
      if (payloadChanged) report.payloadChanged++;
      if (receivedChanged) report.receivedChanged++;
      if (sequenceChanged) report.sequenceChanged++;
      if (attemptsChanged !== 0n || payloadChanged || receivedChanged || sequenceChanged) report.changed++;
      else report.unchanged++;
    }
    report.missing = previous.size;
    return report;
  }

  function bind(fileInput, button, status, subtle, comparisonInput, compareButton, compareStatus, cancelVerify, cancelCompare) {
    // Hold admission until any outstanding browser read or digest settles.
    // Cancellation is cooperative: stop at the next boundary, never start
    // another operation while a cancelled promise can still complete.
    let active = null;
    const ready = input => input.files.length === 1;
    const updateControls = () => {
      button.disabled = !!active || !ready(fileInput);
      compareButton.disabled = !!active || !ready(fileInput) || !ready(comparisonInput);
      fileInput.disabled = comparisonInput.disabled = !!active;
      cancelVerify.disabled = active?.kind !== "verify" || active.cancelled;
      cancelCompare.disabled = active?.kind !== "compare" || active.cancelled;
    };
    updateControls();
    function cancel(kind) {
      if (active?.kind !== kind || active.cancelled) return;
      active.cancelled = true;
      active.output.textContent = "Cancelling after the current local read or digest…";
      updateControls();
    }
    cancelVerify.addEventListener("click", () => cancel("verify"));
    cancelCompare.addEventListener("click", () => cancel("compare"));
    fileInput.addEventListener("change", () => {
      if (active?.kind === "verify") { compareStatus.textContent = ""; cancel("verify"); return; }
      if (active?.kind === "compare") { status.textContent = ""; cancel("compare"); return; }
      status.textContent = compareStatus.textContent = "";
      updateControls();
    });
    comparisonInput.addEventListener("change", () => {
      if (active?.kind === "compare") { cancel("compare"); return; }
      compareStatus.textContent = "";
      updateControls();
    });
    const checkFiles = (files, output) => {
      if (files.some(file => file.size > maxBytes)) {
        output.textContent = "Each archive must be at most 8 MiB. Nothing was uploaded.";
        return false;
      }
      if (!subtle || typeof subtle.digest !== "function") {
        output.textContent = "SHA-256 is unavailable. Open HookBench over HTTPS or localhost.";
        return false;
      }
      return true;
    };
    // Browser file-access failures may contain a local filename. Keep the
    // visible error generic just as for invalid archive contents.
    async function validateFile(file, operation, label = "") {
      ensureActive(operation);
      let data;
      try { data = await file.arrayBuffer(); }
      catch { fail(label + "Could not read the selected archive."); }
      ensureActive(operation);
      try { return await validate(data, subtle, operation); }
      catch (error) { fail(label + error.message); }
    }
    async function run(kind, output, progress, failure, work) {
      const operation = {kind, output, cancelled: false};
      active = operation;
      updateControls();
      output.textContent = progress;
      try {
        const message = await work(operation);
        ensureActive(operation);
        output.textContent = message;
      } catch (error) {
        output.textContent = operation.cancelled
          ? "Archive check cancelled. No result was produced or uploaded."
          : failure + error.message;
      } finally {
        active = null;
        updateControls();
      }
    }
    button.addEventListener("click", async () => {
      if (active || !ready(fileInput)) return;
      const file = fileInput.files[0];
      if (!checkFiles([file], status)) return;
      await run("verify", status, "Checking archive locally…", "Archive verification failed: ", async operation => {
        const {summary: result} = await validateFile(file, operation);
        return "Verified " + result.events + " event(s), " + result.deliveries +
          " delivery attempt(s). All payload digests match. This is not proof of authenticity or backup completeness.";
      });
    });
    compareButton.addEventListener("click", async () => {
      if (active || !ready(fileInput) || !ready(comparisonInput)) return;
      const baseline = fileInput.files[0], candidate = comparisonInput.files[0];
      if (!checkFiles([baseline, candidate], compareStatus)) return;
      await run("compare", compareStatus, "Checking baseline archive locally…", "Archive comparison failed: ", async operation => {
        // Fully validate the first file before reading the second. There is
        // no incomplete comparison and a bad/cancelled baseline never
        // triggers a candidate read. Decoded baseline rows remain bounded.
        const before = await validateFile(baseline, operation, "Baseline: ");
        ensureActive(operation);
        compareStatus.textContent = "Baseline verified. Checking comparison archive locally…";
        const after = await validateFile(candidate, operation, "Comparison: ");
        ensureActive(operation);
        const result = compareValidated(before, after);
        return "Baseline: " + result.baselineEvents + " events / " + result.baselineDeliveries +
          " attempts. Comparison: " + result.comparisonEvents + " events / " + result.comparisonDeliveries +
          " attempts. Added IDs: " + result.added + "; missing IDs: " + result.missing +
          "; unchanged shared IDs: " + result.unchanged + "; changed shared IDs: " + result.changed +
          ". Among shared IDs (categories may overlap): attempts increased " + result.attemptsIncreased +
          ", decreased " + result.attemptsDecreased + "; payload bytes changed " + result.payloadChanged +
          "; receipt timestamp changed " + result.receivedChanged + "; insertion sequence changed " + result.sequenceChanged +
          ". This compares only the two files, not live storage or restore success.";
      });
    });
  }

  return {verify, compare, bind};
})();

if (typeof module === "object" && module.exports) module.exports = archiveVerifier;
if (typeof document !== "undefined") {
  archiveVerifier.bind(document.querySelector("#archive-file"), document.querySelector("#verify-archive"),
    document.querySelector("#archive-status"), globalThis.crypto?.subtle,
    document.querySelector("#comparison-file"), document.querySelector("#compare-archives"), document.querySelector("#comparison-status"),
    document.querySelector("#cancel-verify"), document.querySelector("#cancel-compare"));
}
