import { isCanonicalAddress } from "./hex-data.mjs";
import { validateRpcUrl } from "./rpc-endpoint.mjs";

const archiveFormats = Object.freeze({
  robinhood: Object.freeze({
    anchorKey: "initialize",
    anchorLabel: "Initialize",
    fixedChainId: "eip155:4663",
    quoteAddressKey: "usdgAddress",
    quoteDecimalsKey: "usdgDecimals",
    quoteSymbol: "USDG",
    revision: null,
  }),
  "chain-v1": Object.freeze({
    anchorKey: "startAnchor",
    anchorLabel: "start anchor",
    quoteAddressKey: "quoteAddress",
    quoteDecimalsKey: "quoteDecimals",
    revision: 1,
  }),
});
const admittedProfiles = new WeakSet();

export const standardCollectPhaseLimit = 2;

export function defineIndexProfile({
  allowPrimaryRpcOverride = false, archiveFormat, chainId, currentCatchUpPhaseLimit = standardCollectPhaseLimit,
  poolManager, primaryRpcUrl, quoteAddress, quoteDecimals, userAgent,
}) {
  const format = Object.hasOwn(archiveFormats, archiveFormat) ? archiveFormats[archiveFormat] : undefined;
  const chain = typeof chainId === "string" ? /^eip155:([1-9][0-9]*)$/u.exec(chainId) : null;
  const numericChainId = chain === null ? null : Number(chain[1]);
  if (format === undefined || !Number.isSafeInteger(numericChainId)
    || format.fixedChainId !== undefined && format.fixedChainId !== chainId
    || !isCanonicalAddress(poolManager) || !isCanonicalAddress(quoteAddress)
    || !Number.isSafeInteger(quoteDecimals) || quoteDecimals < 0 || quoteDecimals > 255
    || typeof allowPrimaryRpcOverride !== "boolean"
    || !Number.isSafeInteger(currentCatchUpPhaseLimit) || currentCatchUpPhaseLimit < standardCollectPhaseLimit
    || typeof userAgent !== "string" || !/^[a-z0-9][a-z0-9-]*$/u.test(userAgent)) {
    throw new Error("Index profile is invalid.");
  }
  const profile = Object.freeze({
    allowPrimaryRpcOverride: primaryRpcUrl === null || allowPrimaryRpcOverride,
    chainId,
    currentCatchUpPhaseLimit,
    format,
    numericChainId,
    poolManager,
    primaryRpcUrl: primaryRpcUrl === null ? null : validateRpcUrl(primaryRpcUrl, "Fixed primary RPC URL"),
    quoteAddress,
    quoteDecimals,
    userAgent,
  });
  admittedProfiles.add(profile);
  return profile;
}

export function requireIndexProfile(profile) {
  if (!admittedProfiles.has(profile)) throw new TypeError("Admitted index profile is invalid.");
  return profile;
}
