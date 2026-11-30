import assert from "node:assert/strict";
import test from "node:test";

import {
  loadMarketDataConfiguration,
  nativeEthAddress,
} from "../collector/market-data-configuration.mjs";
import { indexProfile } from "../collector/index-settings.mjs";

import { decodeRobinhoodFixtureConfiguration, loadRobinhoodFixtureConfiguration } from "./index-profiles.mjs";
import { marketDataConfigurationBytes } from "./market-data-fixtures.mjs";

test("the deployed market registry admits every configured base and quote pool", async () => {
  const admitted = await loadMarketDataConfiguration();
  const configuredBaseCount = Object.keys(admitted.value.baseCurrencies).length;
  assert.equal(admitted.configuration.bases.length, configuredBaseCount);
  assert.equal(admitted.configuration.poolIds.length, configuredBaseCount);
  assert.equal(admitted.configuration.poolManager, indexProfile.poolManager);
  assert.equal(admitted.configuration.quoteDecimals, indexProfile.quoteDecimals);
  for (const base of admitted.configuration.bases) {
    if (base.baseCurrencyAddress === nativeEthAddress) assert.equal(base.decimals, 18);
    assert.ok(
      base.poolKey.currency0 === base.baseCurrencyAddress
        && base.poolKey.currency1 === indexProfile.quoteAddress
      || base.poolKey.currency1 === base.baseCurrencyAddress
        && base.poolKey.currency0 === indexProfile.quoteAddress,
    );
  }
  assert.ok(Object.isFrozen(admitted.configuration));
  assert.ok(Object.isFrozen(admitted.configuration.bases));
  assert.equal(admitted.sha256.length, 64);
});

test("configuration admission binds the fixed PoolManager and USDG decimals", async () => {
  const admitted = await loadRobinhoodFixtureConfiguration();
  const wrongPoolManager = structuredClone(admitted.value);
  wrongPoolManager.poolManager = "0x0000000000000000000000000000000000000001";
  assert.throws(
    () => decodeRobinhoodFixtureConfiguration(marketDataConfigurationBytes(wrongPoolManager)),
    /does not equal the fixed PoolManager/,
  );

  const wrongUsdgDecimals = structuredClone(admitted.value);
  wrongUsdgDecimals.usdgDecimals = 255;
  assert.throws(
    () => decodeRobinhoodFixtureConfiguration(marketDataConfigurationBytes(wrongUsdgDecimals)),
    /do not equal the fixed USDG decimals/,
  );
});

test("configuration admission rejects non-canonical bytes and a PoolKey outside base/USDG", async () => {
  const admitted = await loadRobinhoodFixtureConfiguration();
  const nonCanonical = Buffer.from(JSON.stringify(admitted.value), "utf8");
  assert.throws(() => decodeRobinhoodFixtureConfiguration(nonCanonical), /encoding is not canonical/);
  assert.throws(
    () => decodeRobinhoodFixtureConfiguration(Buffer.from([0xff])),
    /fatal UTF-8 JSON/,
  );

  const invalid = structuredClone(admitted.value);
  const [baseCurrencyAddress] = Object.keys(invalid.baseCurrencies).filter((address) => address !== nativeEthAddress);
  invalid.baseCurrencies[baseCurrencyAddress].poolKey.currency0 = nativeEthAddress;
  assert.throws(
    () => decodeRobinhoodFixtureConfiguration(marketDataConfigurationBytes(invalid)),
    /PoolKey or PoolId is invalid/,
  );
});

test("display-only symbol text does not select configuration admission", async () => {
  const admitted = await loadRobinhoodFixtureConfiguration();
  const changed = structuredClone(admitted.value);
  const [baseCurrencyAddress] = Object.keys(changed.baseCurrencies);
  changed.baseCurrencies[baseCurrencyAddress].symbol = "Native Ether / review label";
  const decoded = decodeRobinhoodFixtureConfiguration(marketDataConfigurationBytes(changed));
  assert.deepEqual(decoded.configuration.bases, admitted.configuration.bases);
});
