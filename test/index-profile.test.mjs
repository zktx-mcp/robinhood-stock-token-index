import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { main, selectRpcUrls } from "../cli.mjs";
import { defineIndexProfile } from "../collector/index-profile.mjs";
import { decodeMarketDataConfiguration } from "../collector/market-data-configuration.mjs";
import { ethereumProfile, ethereumRegistry, robinhoodProfile, robinhoodRegistry } from "./index-profiles.mjs";

test("registry admission normalizes known keys after binding the original configuration bytes", async () => {
  const sources = [
    { profile: robinhoodProfile, anchorKey: "initialize", registry: robinhoodRegistry, marketCount: 13 },
    { profile: ethereumProfile, anchorKey: "startAnchor", registry: ethereumRegistry, marketCount: 1 },
  ];
  for (const { profile, anchorKey, registry, marketCount } of sources) {
    const raw = await readFile(registry);
    const actual = decodeMarketDataConfiguration(raw, profile);
    assert.equal(actual.sha256, createHash("sha256").update(raw).digest("hex"));
    assert.deepEqual(actual.bytes, raw);
    assert.equal(actual.configuration.bases.length, marketCount);
    for (const base of actual.configuration.bases) {
      assert.deepEqual(base.startAnchor, actual.value.baseCurrencies[base.baseCurrencyAddress][anchorKey]);
    }
    const other = profile === ethereumProfile ? robinhoodProfile : ethereumProfile;
    assert.throws(() => decodeMarketDataConfiguration(raw, other), /invalid member set/);
  }
});

test("a published archive format cannot be assigned to the other chain", () => {
  assert.throws(() => defineIndexProfile({
    archiveFormat: "robinhood",
    chainId: "eip155:1",
    poolManager: ethereumProfile.poolManager,
    primaryRpcUrl: ethereumProfile.primaryRpcUrl,
    quoteAddress: ethereumProfile.quoteAddress,
    quoteDecimals: ethereumProfile.quoteDecimals,
    userAgent: ethereumProfile.userAgent,
  }), /Index profile is invalid/);
});

test("Robinhood keeps its fixed RPC and Ethereum requires an explicit primary for writes", () => {
  const fallback = "https://fallback.example/path";
  const primary = "https://ethereum.example/path";
  assert.deepEqual(selectRpcUrls({ INDEX_RPC_FALLBACK_URL_0: fallback }, robinhoodProfile), [
    "https://rpc.mainnet.chain.robinhood.com/", fallback,
  ]);
  assert.throws(() => selectRpcUrls({ INDEX_RPC_URL: primary }, robinhoodProfile), /unsupported setting/);
  assert.throws(() => selectRpcUrls({ INDEX_RPC_FALLBACK_URL_0: fallback }, ethereumProfile), /INDEX_RPC_URL is required/);
  assert.deepEqual(selectRpcUrls({ INDEX_RPC_URL: primary, INDEX_RPC_FALLBACK_URL_0: fallback }, ethereumProfile), [primary, fallback]);
});

test("a profile can keep a public default and admit an explicit primary override", () => {
  const profile = defineIndexProfile({
    ...ethereumProfile,
    archiveFormat: "chain-v1",
    primaryRpcUrl: "https://default.example",
    allowPrimaryRpcOverride: true,
  });
  assert.deepEqual(selectRpcUrls({}, profile), ["https://default.example/"]);
  assert.deepEqual(selectRpcUrls({ INDEX_RPC_URL: "" }, profile), ["https://default.example/"]);
  assert.deepEqual(selectRpcUrls({ INDEX_RPC_URL: "https://override.example" }, profile), ["https://override.example/"]);
  assert.throws(() => selectRpcUrls({ INDEX_RPC_URL: "http://override.example" }, profile), /HTTPS/);
});

test("the shared CLI verifies and reads without admitting any RPC configuration", async () => {
  const root = await mkdtemp(join(tmpdir(), "index-profile-read-"));
  try {
    const location = ["--store", "directory", "--root", root];
    const readArgs = ["read", "--base", `0x${"0".repeat(40)}`, "--month", "2026-11", "--resolution", "1m", ...location];
    for (const [profile, configurationPath] of [[robinhoodProfile, robinhoodRegistry], [ethereumProfile, ethereumRegistry]]) {
      const options = { profile, configurationPath, environment: {}, writeOutput: () => {} };
      assert.deepEqual((await main(["verify", ...location], options)).result, { status: "unpublished" });
      assert.deepEqual((await main(readArgs, options)).result, { status: "unpublished" });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
