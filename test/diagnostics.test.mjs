import assert from "node:assert/strict";
import test from "node:test";

import { sha256Hex } from "../collector/canonical.mjs";
import { setDiagnosticSink } from "../collector/diagnostics.mjs";
import { GitHubReleaseStore, GitHubStorageError } from "../storage/github-release-store.mjs";
import { StoredDataIntegrityError } from "../storage/storage-error.mjs";

const token = "github_pat_DIAGNOSTIC_SECRET_TOKEN";
const signature = "SIGNATURE_SECRET_VALUE";
const bytes = Buffer.from("first-membersecond-member");
const sha256 = sha256Hex(bytes);
const identity = Object.freeze({
  assetName: `data-${sha256}.bin`,
  bytes: bytes.byteLength,
  releaseTag: "market-data-2026-08-s1",
  sha256,
});

function capture(t) {
  const lines = [];
  setDiagnosticSink((line) => lines.push(line));
  t.after(() => setDiagnosticSink(null));
  return {
    events: () => lines.map((line) => {
      assert.match(line, /^market_data_diagnostic \{.*\}\n$/u);
      return JSON.parse(line.slice("market_data_diagnostic ".length));
    }),
    text: () => lines.join(""),
  };
}

// Public Range reads are redirected to a signed object URL; only hosts may appear in diagnostics.
function store(objectResponse) {
  return new GitHubReleaseStore({
    fetchImplementation: async (target) => {
      const url = new URL(target);
      if (url.hostname === "github.com") {
        return new Response(null, {
          status: 302,
          headers: { location: `https://objects.example/asset/${signature}?X-Amz-Signature=${signature}&token=${signature}` },
        });
      }
      if (url.hostname === "objects.example") return objectResponse();
      if (url.hostname === "api.github.com") {
        return new Response(JSON.stringify({ message: "Validation Failed" }), {
          status: 422,
          headers: { "content-type": "application/json", "x-github-request-id": "ABCD:1234" },
        });
      }
      throw new Error(`Unexpected host ${url.hostname}`);
    },
    maximumArtifactBytes: 1_000_000,
    repository: "owner/index",
    token,
    userAgent: "robinhood-token-index",
  });
}

function assertNoSecret(text) {
  for (const secret of [token, signature, "X-Amz-Signature", "?"]) assert.equal(text.includes(secret), false, secret);
}

test("a Range answered with 200 reports status, asset, range and redirect hosts without secrets", async (t) => {
  const diagnostics = capture(t);
  const reader = store(() => new Response(bytes, {
    status: 200,
    headers: { "accept-ranges": "bytes", "content-length": String(bytes.byteLength), "x-github-request-id": "ABCD:1234" },
  }));
  await assert.rejects(
    reader.readMarketDataAsset(identity, { from: 12, until: 18 }),
    (error) => error instanceof GitHubStorageError && error.reason === "request_rejected",
  );
  const events = diagnostics.events();
  const unexpected = events.find((event) => event.event === "range_unexpected_status");
  assert.deepEqual(unexpected, {
    event: "range_unexpected_status",
    assetBytes: bytes.byteLength,
    assetName: identity.assetName,
    range: "12-17",
    releaseTag: identity.releaseTag,
    headers: { "accept-ranges": "bytes", "content-length": String(bytes.byteLength), "x-github-request-id": "ABCD:1234" },
    hops: [{ host: "github.com", status: 302 }, { host: "objects.example", status: 200 }],
    status: 200,
  });
  const attempt = events.find((event) => event.event === "github_attempt_failed");
  assert.equal(attempt.operation, "download_public");
  assert.equal(attempt.error.reason, "request_rejected");
  assert.equal(attempt.willRetry, false);
  assertNoSecret(diagnostics.text());
});

test("an unclassified status and a contradictory 206 are both reported", async (t) => {
  const diagnostics = capture(t);
  await assert.rejects(
    store(() => new Response(null, { status: 416, headers: { "content-range": `bytes */${bytes.byteLength}` } }))
      .readMarketDataAsset(identity, { from: 12, until: 18 }),
    (error) => error instanceof GitHubStorageError && error.reason === "request_rejected",
  );
  await assert.rejects(
    store(() => new Response(bytes.subarray(12, 18), { status: 206, headers: { "content-range": `bytes 11-16/${bytes.byteLength}` } }))
      .readMarketDataAsset(identity, { from: 12, until: 18 }),
    (error) => error instanceof StoredDataIntegrityError,
  );
  const events = diagnostics.events();
  assert.ok(events.some((event) => event.event === "range_unexpected_status" && event.status === 416));
  assert.ok(events.some((event) => event.event === "github_http_failure" && event.status === 416 && event.reason === "request_rejected"));
  assert.ok(events.some((event) => event.event === "range_response_invalid"
    && event.problem === "content_range_or_encoding" && event.headers["content-range"] === `bytes 11-16/${bytes.byteLength}`));
  assertNoSecret(diagnostics.text());
});

test("authenticated API failures report status and request ID but never the token", async (t) => {
  const diagnostics = capture(t);
  await assert.rejects(store(() => new Response(null)).listMarketDataAssets("market-data-catalog"));
  const failure = diagnostics.events().find((event) => event.event === "github_http_failure");
  assert.equal(failure.operation, "get_release");
  assert.equal(failure.status, 422);
  assert.equal(failure.headers["x-github-request-id"], "ABCD:1234");
  assertNoSecret(diagnostics.text());
});

test("diagnostics stay silent until the command enables them", async () => {
  const lines = [];
  setDiagnosticSink(null);
  const original = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => {
    if (String(chunk).startsWith("market_data_diagnostic")) lines.push(chunk);
    return original.call(process.stderr, chunk, ...rest);
  };
  try {
    await assert.rejects(store(() => new Response(bytes, { status: 200 })).readMarketDataAsset(identity, { from: 12, until: 18 }));
  } finally {
    process.stderr.write = original;
  }
  assert.deepEqual(lines, []);
});
