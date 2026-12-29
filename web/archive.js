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

  async function verify(bytes, subtle) {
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
    return {events: envelope.events.length, deliveries: deliveries.toString()};
  }

  function bind(fileInput, button, status, subtle) {
    // Disable the file picker and action while the bounded check is in flight.
    // No form or endpoint accepts the archive, even if scripts fail.
    let running = false;
    button.disabled = true;
    fileInput.addEventListener("change", () => {
      status.textContent = "";
      button.disabled = running || fileInput.files.length !== 1;
    });
    button.addEventListener("click", async () => {
      if (running || fileInput.files.length !== 1) return;
      const file = fileInput.files[0];
      if (file.size > maxBytes) {
        status.textContent = "Archive must be at most 8 MiB. Nothing was uploaded.";
        return;
      }
      if (!subtle || typeof subtle.digest !== "function") {
        status.textContent = "SHA-256 is unavailable. Open HookBench over HTTPS or localhost.";
        return;
      }
      running = true;
      button.disabled = true;
      fileInput.disabled = true;
      status.textContent = "Checking archive locally…";
      try {
        const result = await verify(await file.arrayBuffer(), subtle);
        status.textContent = "Verified " + result.events + " event(s), " + result.deliveries +
          " delivery attempt(s). All payload digests match. This is not proof of authenticity or backup completeness.";
      } catch (error) {
        status.textContent = "Archive verification failed: " + error.message;
      } finally {
        running = false;
        fileInput.disabled = false;
        button.disabled = fileInput.files.length !== 1;
      }
    });
  }

  return {verify, bind};
})();

if (typeof module === "object" && module.exports) module.exports = archiveVerifier;
if (typeof document !== "undefined") {
  archiveVerifier.bind(document.querySelector("#archive-file"), document.querySelector("#verify-archive"),
    document.querySelector("#archive-status"), globalThis.crypto?.subtle);
}
