import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { sha256Hex } from "../collector/canonical.mjs";
import { diagnosticError, setDiagnosticSink } from "../collector/diagnostics.mjs";
import { describeRpcError, validateRpcUrl } from "../collector/rpc-endpoint.mjs";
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
function store(objectResponse, { elapsedNowImplementation, waitImplementation } = {}) {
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
    elapsedNowImplementation,
    waitImplementation,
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

test("GitHub Range transport diagnostics distinguish response timeouts and connection failures safely", async (t) => {
  const diagnostics = capture(t);
  const cases = [
    { error: new DOMException(token, "TimeoutError"), kind: "timeout", elapsed: 30_000 },
    { error: new TypeError(signature, { cause: { code: "ENOTFOUND", hostname: token } }), kind: "dns", code: "ENOTFOUND", elapsed: 14 },
    { error: new TypeError(signature, { cause: { code: "ECONNRESET", address: token } }), kind: "connection", code: "ECONNRESET", elapsed: 32 },
    { error: new TypeError(signature, { cause: { code: token } }), kind: "unknown", elapsed: 6 },
    { error: Object.defineProperty(new Error(), "cause", { get() { throw new Error(signature); } }), kind: "unknown", elapsed: 4 },
  ];
  const waits = [];
  let now = 0;
  let objectRequests = 0;
  const reader = store(() => {
    const request = objectRequests++;
    if (request % 2 === 0) {
      const failure = cases[request / 2];
      now += failure.elapsed;
      throw failure.error;
    }
    return new Response(bytes.subarray(12, 18), {
      status: 206, headers: { "content-range": `bytes 12-17/${bytes.byteLength}` },
    });
  }, {
    elapsedNowImplementation: () => BigInt(now) * 1_000_000n,
    waitImplementation: async (milliseconds) => {
      waits.push(milliseconds);
      now += milliseconds;
    },
  });
  for (const _ of cases) {
    assert.deepEqual(await reader.readMarketDataAsset(identity, { from: 12, until: 18 }), bytes.subarray(12, 18));
  }
  const events = diagnostics.events();
  assert.deepEqual(events.filter(({ event }) => event === "github_transport_failed"), cases.map(({ kind, code, elapsed }) => ({
    event: "github_transport_failed", operation: "download_public", stage: "response_headers",
    redirectHop: 1, elapsedMilliseconds: elapsed, kind, ...(code === undefined ? {} : { code }),
  })));
  const attempts = events.filter(({ event }) => event === "github_attempt_failed");
  assert.deepEqual(attempts.map(({ attempt, error, willRetry }) => [attempt, error.reason, willRetry]),
    cases.map(() => [1, "transport", true]));
  assert.deepEqual(waits, cases.map(() => 1_000));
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

test("GitHub diagnostics include validated header values and omit arbitrary response text", async (t) => {
  const diagnostics = capture(t);
  for (const retryAfter of [
    "120",
    "Wed, 02 Dec 2026 06:30:00 GMT",
    `https://objects.example/asset?token=${token}`,
  ]) {
    await assert.rejects(store(() => new Response(null, {
      status: 416,
      headers: {
        "content-range": `bytes */${bytes.byteLength}`,
        "retry-after": retryAfter,
        "via": `proxy ${signature}`,
        "x-github-request-id": "ABCD:1234",
      },
    })).readMarketDataAsset(identity, { from: 12, until: 18 }));
  }
  const failures = diagnostics.events().filter(({ event }) => event === "github_http_failure");
  assert.deepEqual(failures.map(({ headers }) => headers), [
    { "content-range": `bytes */${bytes.byteLength}`, "retry-after": "120", "x-github-request-id": "ABCD:1234" },
    { "content-range": `bytes */${bytes.byteLength}`, "retry-after": "Wed, 02 Dec 2026 06:30:00 GMT", "x-github-request-id": "ABCD:1234" },
    { "content-range": `bytes */${bytes.byteLength}`, "x-github-request-id": "ABCD:1234" },
  ]);
  assertNoSecret(diagnostics.text());
});

const cli = fileURLToPath(new URL("../cli.mjs", import.meta.url));
const rejectNetwork = `data:text/javascript,${encodeURIComponent(`
  globalThis.fetch = async () => {
    process.stdout.write("Unexpected network request.\\n");
    throw new Error("Network is disabled for this test.");
  };
`)}`;

function diagnoseCommand(args, configuration = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("INDEX_RPC_")));
  const { status, stdout, stderr, error } = spawnSync(process.execPath, ["--import", rejectNetwork, cli, ...args], {
    encoding: "utf8",
    env: { ...env, ...configuration },
  });
  assert.equal(error, undefined);
  assert.equal(status, 1);
  assert.equal(stdout, "");
  const events = stderr.trimEnd().split("\n")
    .filter((line) => line.startsWith("market_data_diagnostic "))
    .map((line) => JSON.parse(line.slice("market_data_diagnostic ".length)));
  assert.equal(events.find(({ event }) => event === "command_finished")?.exitCode, 1);
  assertNoSecret(stderr);
  return { events, stderr };
}

test("the CLI reports invalid commands and options without echoing their input", () => {
  const argument = `https://rpc.example/key?token=${token}`;
  const { events, stderr } = diagnoseCommand([argument]);
  assert.equal(events.find(({ event }) => event === "command_started").operation, null);
  assert.match(stderr, /Operation must be collect, read, repair, or verify\./u);

  const option = diagnoseCommand(["verify", argument, "fixture"]);
  assert.equal(option.events.find(({ event }) => event === "command_started").operation, "verify");
  assert.match(option.stderr, /Invalid command option\./u);

  const duplicate = diagnoseCommand(["verify", "--store", "directory", "--store", token]);
  assert.match(duplicate.stderr, /Invalid command option: --store/u);
});

test("the CLI preserves actionable RPC configuration errors without echoing their values", () => {
  const fallback = diagnoseCommand(["collect", "--store", "directory", "--root", tmpdir()], {
    INDEX_RPC_FALLBACK_URL_0: `http://rpc.example/key?token=${token}`,
  });
  const rpcMessage = "INDEX_RPC_FALLBACK_URL_0 must use HTTPS without user information or a fragment.";
  assert.deepEqual(fallback.events.find(({ event }) => event === "command_failed").error, {
    name: "RpcUrlConfigurationError",
    reason: "invalid_rpc_url",
    setting: "INDEX_RPC_FALLBACK_URL_0",
    message: rpcMessage,
  });
  assert.ok(fallback.stderr.split("\n").includes(rpcMessage));
});

test("the CLI preserves actionable GitHub configuration errors without echoing their values", () => {
  const github = diagnoseCommand(["verify", "--store", "github", "--repository", token]);
  const githubMessage = "GitHub repository identity is invalid.";
  assert.deepEqual(github.events.find(({ event }) => event === "command_failed").error, {
    name: "GitHubRepositoryConfigurationError",
    reason: "invalid_repository",
    setting: "--repository",
    message: githubMessage,
  });
  assert.ok(github.stderr.split("\n").includes(githubMessage));
});

test("RPC URL diagnostics use a generic setting for an uncontrolled label", () => {
  assert.throws(() => validateRpcUrl(signature, token), (error) => {
    assert.deepEqual(diagnosticError(error, describeRpcError), {
      name: "RpcUrlConfigurationError",
      reason: "invalid_rpc_url",
      setting: "RPC URL",
      message: "RPC URL must be a valid URL.",
    });
    assertNoSecret(error.message);
    return true;
  });
});

test("a filesystem failure keeps its code and excludes the input path from CLI diagnostics", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "robinhood-diagnostic-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filePath = join(root, token);
  await writeFile(filePath, "fixture");
  const { events, stderr } = diagnoseCommand(["verify", "--store", "directory", "--root", filePath]);
  assert.equal(events.find(({ event }) => event === "command_failed").error.code, "ENOTDIR");
  assert.match(stderr, /ENOTDIR/u);
  assert.equal(stderr.includes(root), false);
});

test("unrecognized errors contribute neither arbitrary values nor unauthenticated typed facts", () => {
  const unrecognized = Object.assign(new Error(`Response body: ${signature}`), {
    name: "GitHubStorageError",
    reason: token,
  });
  const unreadable = Object.defineProperty(new Error(), "errno", {
    get() { throw new Error(signature); },
  });
  for (const error of [unrecognized, unreadable, token]) {
    assert.deepEqual(diagnosticError(error), { name: "Error", message: "Operation failed." });
  }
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
