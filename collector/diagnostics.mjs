// Diagnostic lines for operating the command. They never carry credentials, endpoint URLs, query strings,
// or response bodies: callers pass only the explicit facts listed at each call site.
// The command line enables the sink; library and test use emits nothing.

import { getSystemErrorMap } from "node:util";
import { parseRetryAfter } from "./http-retry-after.mjs";
import { StoredDataIntegrityError } from "../storage/storage-error.mjs";

let sink = null;
let describeCommandError;
const counters = new Map();
const emittedOnce = new Set();
const systemErrors = getSystemErrorMap();

export function setDiagnosticSink(next, describeError) {
  if (next !== null && typeof next !== "function") throw new TypeError("Diagnostic sink is invalid.");
  sink = next;
  describeCommandError = next === null ? undefined : describeError;
  counters.clear();
  emittedOnce.clear();
}

export function emitDiagnostic(event, fields = {}) {
  if (sink === null) return;
  try {
    sink(`market_data_diagnostic ${JSON.stringify({ event, ...fields })}\n`);
  } catch {
    // Diagnostics cannot change the operation result.
  }
}

export function emitDiagnosticOnce(event, fields) {
  if (sink === null || emittedOnce.has(event)) return;
  emittedOnce.add(event);
  emitDiagnostic(event, fields);
}

export async function measureDiagnosticDuration(durations, key, action) {
  if (sink === null || durations === undefined) return action();
  const start = performance.now();
  try {
    return await action();
  } finally {
    durations[key] = Math.round(performance.now() - start);
  }
}

export function countDiagnostic(name, amount = 1) {
  if (sink === null) return;
  counters.set(name, (counters.get(name) ?? 0) + amount);
}

export function diagnosticCounters() {
  return Object.fromEntries([...counters].sort(([left], [right]) => left.localeCompare(right)));
}

// Only the host is kept: a redirect target may carry a signature in its path or query.
export function diagnosticHost(value) {
  try {
    return new URL(value).host;
  } catch {
    return null;
  }
}

const unsignedDecimal = /^[0-9]+$/u;
const cacheDirective = /(?:no-cache|no-store|private|public|immutable|must-revalidate|(?:s-maxage|max-age)=[0-9]+)/u;
const headerPatterns = Object.freeze({
  "accept-ranges": /^(?:bytes|none)$/iu,
  age: unsignedDecimal,
  "cache-control": new RegExp(`^${cacheDirective.source}(?:, *${cacheDirective.source})*$`, "iu"),
  "content-encoding": /^(?:identity|gzip|deflate|br|zstd)$/iu,
  "content-length": unsignedDecimal,
  "content-range": /^bytes (?:[0-9]+-[0-9]+|\*)\/(?:[0-9]+|\*)$/iu,
  "content-type": /^(?:application\/(?:json|octet-stream)|text\/(?:html|plain))(?:; *charset=utf-8)?$/iu,
  "x-cache": /^(?:HIT|MISS)(?:, *(?:HIT|MISS))*$/iu,
  "x-github-request-id": /^[0-9a-f]+(?::[0-9a-f]+)+$/iu,
  "x-ratelimit-limit": unsignedDecimal,
  "x-ratelimit-remaining": unsignedDecimal,
  "x-ratelimit-reset": unsignedDecimal,
  "x-ratelimit-resource": /^core$/u,
  "x-ratelimit-used": unsignedDecimal,
});

export function diagnosticHeaders(response) {
  const output = {};
  try {
    const headers = response?.headers;
    for (const [name, pattern] of Object.entries(headerPatterns)) {
      const value = headers?.get?.(name);
      if (typeof value === "string" && value.length <= 200 && pattern.test(value)) output[name] = value;
    }
    const retryAfter = headers?.get?.("retry-after");
    if (typeof retryAfter === "string" && retryAfter.length <= 200 && parseRetryAfter(retryAfter, 0n) !== undefined) {
      output["retry-after"] = retryAfter;
    }
  } catch {
    // The observation must not replace the response's operation result.
  }
  return output;
}

// A caller can describe errors whose types it owns. Unrecognized errors may contain raw input.
export function diagnosticError(error, describeError) {
  try {
    const described = describeError?.(error) ?? describeCommandError?.(error);
    if (described !== undefined) return described;
    if (error instanceof StoredDataIntegrityError) return { name: "StoredDataIntegrityError", message: "Stored data failed integrity validation." };
    const code = error instanceof Error ? systemErrors.get(error.errno)?.[0] : undefined;
    if (code !== undefined && error.code === code) {
      return { name: "Error", message: `System operation failed: ${code}.`, code };
    }
  } catch {
    // A diagnostic must also be safe if a thrown value's properties cannot be read.
  }
  return { name: "Error", message: "Operation failed." };
}
