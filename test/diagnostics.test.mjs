import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { diagnosticError } from "../collector/diagnostics.mjs";
import { describeRpcError, validateRpcUrl } from "../collector/rpc-endpoint.mjs";

const token = "github_pat_DIAGNOSTIC_SECRET_TOKEN";
const signature = "SIGNATURE_SECRET_VALUE";
function assertNoSecret(text) {
  for (const secret of [token, signature, "X-Amz-Signature", "?"]) assert.equal(text.includes(secret), false, secret);
}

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
