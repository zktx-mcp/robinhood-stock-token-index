// Diagnostic lines for operating the command. They never carry credentials, endpoint URLs, query strings,
// or response bodies: callers pass only the explicit facts listed at each call site.
// The command line enables the sink; library and test use emits nothing.

let sink = null;
const counters = new Map();

export function setDiagnosticSink(next) {
  if (next !== null && typeof next !== "function") throw new TypeError("Diagnostic sink is invalid.");
  sink = next;
  counters.clear();
}

export function emitDiagnostic(event, fields = {}) {
  if (sink === null) return;
  try {
    sink(`market_data_diagnostic ${JSON.stringify({ event, ...fields })}\n`);
  } catch {
    // Diagnostics cannot change the operation result.
  }
}

export function countDiagnostic(name) {
  if (sink === null) return;
  counters.set(name, (counters.get(name) ?? 0) + 1);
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

const reportedHeaders = Object.freeze([
  "accept-ranges", "age", "cache-control", "content-encoding", "content-length", "content-range", "content-type",
  "retry-after", "via", "x-cache", "x-github-request-id", "x-ratelimit-limit", "x-ratelimit-remaining",
  "x-ratelimit-reset", "x-ratelimit-resource", "x-ratelimit-used",
]);

export function diagnosticHeaders(response) {
  const output = {};
  for (const name of reportedHeaders) {
    const value = response?.headers?.get?.(name);
    if (typeof value === "string") output[name] = value.slice(0, 200);
  }
  return output;
}

// Facts of an error that identify where it came from. Messages of this code base hold no credentials or URLs.
export function diagnosticError(error) {
  if (error === null || typeof error !== "object") return { value: String(error).slice(0, 200) };
  const output = { name: error.name, message: typeof error.message === "string" ? error.message.slice(0, 300) : undefined };
  for (const key of ["operation", "reason", "invalidResponseDetail", "retryable", "rpcMethod", "rpcCode", "httpStatus", "code"]) {
    const value = error[key];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") output[key] = value;
  }
  return output;
}
