import { defineIndexProfile } from "./index-profile.mjs";

export const indexProfile = defineIndexProfile({
  archiveFormat: "robinhood",
  chainId: "eip155:4663",
  currentCatchUpPhaseLimit: 3,
  poolManager: "0x8366a39cc670b4001a1121b8f6a443a643e40951",
  primaryRpcUrl: "https://rpc.mainnet.chain.robinhood.com",
  quoteAddress: "0x5fc5360d0400a0fd4f2af552add042d716f1d168",
  quoteDecimals: 6,
  userAgent: "robinhood-token-index",
});
