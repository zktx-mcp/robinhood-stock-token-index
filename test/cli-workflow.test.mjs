import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  main,
  parseArguments,
  rpcEndpointSourceName,
  selectRpcUrls,
} from "../cli.mjs";
import { indexProfile } from "../collector/index-settings.mjs";
import { loadMarketDataConfiguration } from "../collector/market-data-configuration.mjs";
import { robinhoodProfile } from "./index-profiles.mjs";

test("the CLI owns one shared collection target and exact read and repair inputs", () => {
  assert.deepEqual(parseArguments([
    "collect", "--store", "github", "--repository", "owner/index",
  ]), {
    baseCurrencyAddress: undefined,
    fromBlock: undefined,
    fromTimestamp: undefined,
    month: undefined,
    operation: "collect",
    poolId: undefined,
    repository: "owner/index",
    resolution: undefined,
    root: undefined,
    store: "github",
    untilBlock: undefined,
    untilTimestamp: undefined,
  });
  assert.equal(parseArguments([
    "read",
    "--base", `0x${"1".repeat(40)}`,
    "--month", "2026-08",
    "--resolution", "4h",
    "--store", "directory",
    "--root", "/tmp/index",
  ]).operation, "read");
  assert.equal(parseArguments([
    "repair",
    "--base", `0x${"1".repeat(40)}`,
    "--pool-id", `0x${"2".repeat(64)}`,
    "--from-block", "1",
    "--from-timestamp", "2026-08-27T00:00:00.000Z",
    "--until-block", "2",
    "--until-timestamp", "2026-08-27T00:01:00.000Z",
    "--store", "directory",
    "--root", "/tmp/index",
  ]).operation, "repair");
  assert.throws(() => parseArguments(["collect", "--base", `0x${"1".repeat(40)}`, "--store", "directory", "--root", "/tmp/index"]), /unrelated/);
  assert.throws(() => parseArguments(["read", "--store", "directory", "--root", "/tmp/index"]), /requires/);
  assert.throws(() => parseArguments(["collect", "--store", "github", "--repository", "owner/index", "--root", "/tmp/index"]), /cannot cross/);
});

test("RPC endpoints use the fixed primary and two ordered optional fallback secrets", () => {
  assert.deepEqual(selectRpcUrls({}, robinhoodProfile), ["https://rpc.mainnet.chain.robinhood.com/"]);
  assert.deepEqual(selectRpcUrls({
    INDEX_RPC_FALLBACK_URL_0: "https://second.example/key",
    INDEX_RPC_FALLBACK_URL_1: "https://third.example/key",
  }, robinhoodProfile), ["https://rpc.mainnet.chain.robinhood.com/", "https://second.example/key", "https://third.example/key"]);
  assert.equal(rpcEndpointSourceName(0), "primary");
  assert.equal(rpcEndpointSourceName(1), "INDEX_RPC_FALLBACK_URL_0");
  assert.throws(() => selectRpcUrls({
    INDEX_RPC_FALLBACK_URL_1: "https://third.example",
  }, robinhoodProfile), /contiguous/);
  assert.throws(() => selectRpcUrls({
    INDEX_RPC_URL: "https://primary.example",
    INDEX_RPC_EXTRA: "https://extra.example",
  }, robinhoodProfile), /unsupported/);
});

test("read and verify report no selected root without claiming physical storage is empty", async () => {
  const admittedConfiguration = await loadMarketDataConfiguration();
  const root = await mkdtemp(join(tmpdir(), "market-data-cli-"));
  try {
    const location = ["--store", "directory", "--root", root];
    const options = { environment: {}, writeOutput: () => {} };
    const verify = await main(["verify", ...location], options);
    assert.deepEqual(verify.result, { status: "unpublished" });
    const base = admittedConfiguration.configuration.bases[0].baseCurrencyAddress;
    const read = await main([
      "read", "--base", base, "--month", "2026-08", "--resolution", "1m", ...location,
    ], options);
    assert.deepEqual(read.result, { status: "unpublished" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the configured workflow schedules shared collection and publishes only to this repository", async () => {
  const directory = new URL("../.github/workflows/", import.meta.url);
  const names = (await readdir(directory)).filter((name) => /\.ya?ml$/u.test(name));
  const scripts = await Promise.all(names.map((name) => readFile(new URL(name, directory), "utf8")));
  const publishers = scripts.filter((source) => /node cli\.mjs (?:collect|repair)\b/u.test(source));
  assert.equal(publishers.length, 1, "Expected one market-data publishing workflow.");
  const [source] = publishers;
  assert.match(source, /^\s+schedule:\s*\n\s+-\s+cron:\s*\S/mu);
  const hasPrimaryBinding = /^[ \t]+INDEX_RPC_URL[ \t]*:/mu.test(source);
  const primarySecretLine = /^[ \t]+INDEX_RPC_URL[ \t]*:[ \t]*\$\{\{[ \t]*secrets\.INDEX_RPC_URL[ \t]*\}\}[ \t]*$/mu;
  if (indexProfile.primaryRpcUrl === null || hasPrimaryBinding) {
    assert.ok(indexProfile.allowPrimaryRpcOverride, "The workflow cannot override the fixed primary RPC.");
    assert.match(source, primarySecretLine, "The workflow must read INDEX_RPC_URL from its repository secret.");
  }
  if (indexProfile.chainId === robinhoodProfile.chainId) {
    assert.deepEqual([...source.matchAll(/- cron: "([^"]+)"/g)].map((match) => match[1]), ["8,23,38,53 * * * *"]);
    assert.match(source, /INDEX_RPC_FALLBACK_URL_0: \$\{\{ secrets\.INDEX_RPC_FALLBACK_URL_0 \}\}/);
    assert.match(source, /INDEX_RPC_FALLBACK_URL_1: \$\{\{ secrets\.INDEX_RPC_FALLBACK_URL_1 \}\}/);
    assert.match(source, /scheduler_slot:\n +description: [^\n]+\n +required: false\n +type: string/u);
    assert.match(source, /format\('Scheduled collect \{0\}', inputs\.scheduler_slot\)/u);
    assert.match(source, /vars\.INDEX_COLLECT_SCHEDULER == '' \|\| vars\.INDEX_COLLECT_SCHEDULER == 'native'/u);
    assert.match(source, /github\.actor_id != vars\.INDEX_SCHEDULER_ACTOR_ID && !inputs\.scheduler_slot/u);
    assert.match(source, /vars\.INDEX_SCHEDULER_ACTOR_ID != '' && github\.actor_id == vars\.INDEX_SCHEDULER_ACTOR_ID/u);
    assert.match(source, /inputs\.scheduler_slot && inputs\.operation == 'collect' &&\s*vars\.INDEX_COLLECT_SCHEDULER == 'external'/u);
    assert.match(source, /github\.ref == format\('refs\/heads\/\{0\}', github\.event\.repository\.default_branch\)/u);
    assert.match(source, /- name: Check scheduled collection ref\n +if: github\.event_name == 'workflow_dispatch' && inputs\.scheduler_slot/u);
    assert.match(source, /DEFAULT_BRANCH: \$\{\{ github\.event\.repository\.default_branch \}\}/u);
    assert.match(source, /\[\[ "\$GITHUB_REF" != "refs\/heads\/\$DEFAULT_BRANCH" \]\]/u);
    assert.match(source, /- name: Check scheduled collection time\n +if: github\.event_name == 'workflow_dispatch' && inputs\.scheduler_slot/u);
  } else {
    assert.match(source, /github\.event_name == 'workflow_dispatch' \|\| github\.event_name == 'schedule'/);
  }
  assert.match(source, /node cli\.mjs collect --store github/);
  assert.match(source, /node cli\.mjs repair/);
  assert.match(source, /INDEX_REPOSITORY: \$\{\{ github\.repository \}\}/);
  const destinations = [...source.matchAll(/--repository (.*)$/gmu)].map((match) => match[1].trim());
  assert.deepEqual(destinations, ['"${INDEX_REPOSITORY}"', '"${INDEX_REPOSITORY}"']);
  assert.match(source, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/);
  assert.doesNotMatch(source, /--pair|--group|--schedule|targetKind|targetId/);
  assert.match(source, /EVENT_NAME: \$\{\{ github\.event_name \}\}/);
  assert.match(source, /"\$\{EVENT_NAME\}" == "schedule" \|\| "\$\{MANUAL_OPERATION\}" == "collect"/);
  assert.match(source, /cancel-in-progress: false/);
  assert.match(source, /queue: max/);
});
