import { defineIndexProfile } from "../collector/index-profile.mjs";
import {
  decodeMarketDataConfiguration as decodeConfiguration,
  loadMarketDataConfiguration as loadConfiguration,
} from "../collector/market-data-configuration.mjs";

export const ethereumProfile = defineIndexProfile({
  archiveFormat: "chain-v1",
  chainId: "eip155:1",
  poolManager: "0x000000000004444c5dc75cb358380d2e3de08a90",
  primaryRpcUrl: null,
  quoteAddress: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
  quoteDecimals: 6,
  userAgent: "ethereum-token-index",
});

export const robinhoodProfile = defineIndexProfile({
  archiveFormat: "robinhood",
  chainId: "eip155:4663",
  currentCatchUpPhaseLimit: 3,
  poolManager: "0x8366a39cc670b4001a1121b8f6a443a643e40951",
  primaryRpcUrl: "https://rpc.mainnet.chain.robinhood.com",
  quoteAddress: "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
  quoteDecimals: 6,
  userAgent: "robinhood-token-index",
});

export const ethereumRegistry = new URL("./fixtures/ethereum-market-data.json", import.meta.url);
export const robinhoodRegistry = new URL("./fixtures/robinhood-market-data.json", import.meta.url);

export function loadRobinhoodFixtureConfiguration() {
  return loadConfiguration(robinhoodRegistry, robinhoodProfile);
}

export function decodeRobinhoodFixtureConfiguration(bytes) {
  return decodeConfiguration(bytes, robinhoodProfile);
}
