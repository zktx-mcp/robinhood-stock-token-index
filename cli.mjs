#!/usr/bin/env node

import { pathToFileURL } from "node:url";

import { isCanonicalAddress, isCanonicalBytes32 } from "./collector/hex-data.mjs";
import { requireIndexProfile } from "./collector/index-profile.mjs";
import { indexProfile } from "./collector/index-settings.mjs";
import { maximumMarketDataAssetBytes } from "./collector/market-data-assets.mjs";
import { loadMarketDataConfiguration } from "./collector/market-data-configuration.mjs";
import {
  runMarketDataCollectOperation,
  runMarketDataRepairOperation,
} from "./collector/market-data-operation.mjs";
import { createMarketDataReader } from "./collector/market-data-reader.mjs";
import { verifyMarketDataRecording } from "./collector/market-data-verifier.mjs";
import { RpcClient } from "./collector/rpc-client.mjs";
import {
  marketDataRpcLimits,
  maximumRpcEndpointCount,
  validateRpcUrl,
} from "./collector/rpc-endpoint.mjs";
import { createStore } from "./storage/create-store.mjs";
import { diagnosticCounters, diagnosticError, emitDiagnostic, setDiagnosticSink } from "./collector/diagnostics.mjs";

const operations = new Set(["collect", "read", "repair", "verify"]);
const flags = new Set([
  "--base", "--from-block", "--from-timestamp", "--month", "--pool-id",
  "--repository", "--resolution", "--root", "--store", "--until-block", "--until-timestamp",
]);
const rpcFallbackEnvironmentNames = Object.freeze([
  "INDEX_RPC_FALLBACK_URL_0",
  "INDEX_RPC_FALLBACK_URL_1",
]);
const rpcEndpointSourceNames = Object.freeze(["primary", ...rpcFallbackEnvironmentNames]);
if (rpcEndpointSourceNames.length !== maximumRpcEndpointCount) throw new Error("RPC endpoint inputs are inconsistent.");

export function rpcEndpointSourceName(index) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= rpcEndpointSourceNames.length) {
    throw new Error("RPC endpoint selection is invalid.");
  }
  return rpcEndpointSourceNames[index];
}

export function selectRpcUrls(environment, profile = indexProfile) {
  requireIndexProfile(profile);
  if (environment === null || typeof environment !== "object" || Array.isArray(environment)) throw new Error("RPC environment is invalid.");
  const allowed = new Set(rpcFallbackEnvironmentNames);
  if (profile.allowPrimaryRpcOverride) allowed.add("INDEX_RPC_URL");
  for (const [name, value] of Object.entries(environment)) {
    if (name.startsWith("INDEX_RPC_") && value !== undefined && value !== "" && !allowed.has(name)) {
      throw new Error("RPC environment contains an unsupported setting.");
    }
  }
  const configuredPrimary = environment.INDEX_RPC_URL;
  const primary = profile.allowPrimaryRpcOverride && configuredPrimary !== undefined && configuredPrimary !== ""
    ? validateRpcUrl(configuredPrimary, "INDEX_RPC_URL")
    : profile.primaryRpcUrl;
  if (primary === null) {
    throw new Error("INDEX_RPC_URL is required for Ethereum collection.");
  }
  const values = [primary];
  let missing = false;
  for (const name of rpcFallbackEnvironmentNames) {
    const value = environment[name];
    if (value === undefined || value === "") {
      missing = true;
      continue;
    }
    if (missing) throw new Error("RPC fallback endpoint positions must be contiguous.");
    values.push(validateRpcUrl(value, name));
  }
  if (new Set(values).size !== values.length) throw new Error("RPC endpoint URLs must be unique.");
  return Object.freeze(values);
}

function optionValues(rest) {
  if (rest.length % 2 !== 0) throw new Error("Every command option requires one value.");
  const values = {};
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (!flags.has(flag) || typeof value !== "string" || value.length === 0 || Object.hasOwn(values, flag)) {
      throw new Error(`Invalid command option: ${flag}`);
    }
    values[flag] = value;
  }
  return values;
}

function selectedOptions(values, names) {
  return names.filter((name) => values[name] !== undefined);
}

export function parseArguments(argv) {
  const [operation, ...rest] = argv;
  if (!operations.has(operation)) throw new Error("Operation must be collect, read, repair, or verify.");
  const values = optionValues(rest);
  const store = values["--store"];
  if (store !== "directory" && store !== "github") throw new Error("--store must be directory or github.");
  if (store === "directory" && values["--root"] === undefined) throw new Error("Directory storage requires --root.");
  if (store === "github" && values["--repository"] === undefined) throw new Error("GitHub storage requires --repository.");
  if (store === "directory" && values["--repository"] !== undefined || store === "github" && values["--root"] !== undefined) {
    throw new Error("Storage options cannot cross adapter boundaries.");
  }
  const readNames = ["--base", "--month", "--resolution"];
  const repairNames = ["--base", "--from-block", "--from-timestamp", "--pool-id", "--until-block", "--until-timestamp"];
  const dataNames = [...new Set([...readNames, ...repairNames])];
  if (operation === "read" && selectedOptions(values, readNames).length !== readNames.length) {
    throw new Error("Read requires --base, --month, and --resolution.");
  }
  if (operation === "repair" && selectedOptions(values, repairNames).length !== repairNames.length) {
    throw new Error("Repair requires one exact base currency, PoolId, block range, and time range.");
  }
  const allowedDataNames = operation === "read" ? new Set(readNames) : operation === "repair" ? new Set(repairNames) : new Set();
  if (dataNames.some((name) => values[name] !== undefined && !allowedDataNames.has(name))) {
    throw new Error("Operation contains an unrelated market-data selection.");
  }
  return Object.freeze({
    baseCurrencyAddress: values["--base"],
    fromBlock: values["--from-block"],
    fromTimestamp: values["--from-timestamp"],
    month: values["--month"],
    operation,
    poolId: values["--pool-id"],
    repository: values["--repository"],
    resolution: values["--resolution"],
    root: values["--root"],
    store,
    untilBlock: values["--until-block"],
    untilTimestamp: values["--until-timestamp"],
  });
}

function createRpcClients(environment, profile, signal) {
  return selectRpcUrls(environment, profile).map((url) => new RpcClient({ ...marketDataRpcLimits, signal, url }));
}

function createCommandStore(options, environment, profile, signal) {
  const mutates = options.operation === "collect" || options.operation === "repair";
  if (options.store === "github" && mutates && (typeof environment.GITHUB_TOKEN !== "string" || environment.GITHUB_TOKEN.length === 0)) {
    throw new Error("GITHUB_TOKEN is required for GitHub storage mutation.");
  }
  return createStore({
    kind: options.store,
    maximumArtifactBytes: maximumMarketDataAssetBytes,
    minimumMutationIntervalMilliseconds: mutates ? 1_500 : 0,
    repository: options.repository,
    root: options.root,
    signal,
    token: mutates ? environment.GITHUB_TOKEN : undefined,
    userAgent: profile.userAgent,
  });
}

function endpointFailureLine(failure, environment) {
  if (environment.GITHUB_ACTIONS !== "true") return null;
  if (failure === null || typeof failure !== "object" || !Number.isSafeInteger(failure.endpointIndex) || typeof failure.reason !== "string") {
    throw new Error("RPC endpoint failure is invalid.");
  }
  const method = failure.rpcMethod === null ? "" : ` rpc_method=${failure.rpcMethod}`;
  const http = failure.httpStatus === null ? "" : ` http_status=${failure.httpStatus}`;
  const code = failure.rpcCode === null ? "" : ` rpc_code=${failure.rpcCode}`;
  return `market_data_rpc status=unavailable endpoint_source=${rpcEndpointSourceName(failure.endpointIndex)} reason=${failure.reason}${method}${http}${code}\n`;
}

function repairInput(options) {
  if (!isCanonicalAddress(options.baseCurrencyAddress) || !isCanonicalBytes32(options.poolId)) {
    throw new Error("Repair base currency or PoolId is invalid.");
  }
  return Object.freeze({
    baseCurrencyAddress: options.baseCurrencyAddress,
    fromBlock: options.fromBlock,
    fromTimestamp: options.fromTimestamp,
    poolId: options.poolId,
    untilBlock: options.untilBlock,
    untilTimestamp: options.untilTimestamp,
  });
}

export async function runCommand(options, admittedConfiguration, {
  environment,
  signal,
  store = createCommandStore(options, environment, admittedConfiguration.configuration.profile, signal),
  writeLog = (line) => process.stderr.write(line),
} = {}) {
  const onEndpointFailure = (failure) => {
    const line = endpointFailureLine(failure, environment);
    if (line !== null) writeLog(line);
  };
  if (options.operation === "verify") return verifyMarketDataRecording({ admittedConfiguration, store });
  if (options.operation === "read") {
    if (!admittedConfiguration.configuration.bases.some((base) => base.baseCurrencyAddress === options.baseCurrencyAddress)) {
      throw new Error("Read base currency is absent from configuration.");
    }
    return createMarketDataReader({
      configuration: admittedConfiguration.configuration,
      maximumBytes: maximumMarketDataAssetBytes,
      store,
    }).readResolution({
      baseCurrencyAddress: options.baseCurrencyAddress,
      month: options.month,
      resolution: options.resolution,
    });
  }
  const rpcClients = createRpcClients(environment, admittedConfiguration.configuration.profile, signal);
  if (options.operation === "collect") {
    return runMarketDataCollectOperation({ admittedConfiguration, onEndpointFailure, rpcClients, signal, store });
  }
  return runMarketDataRepairOperation({
    admittedConfiguration,
    onEndpointFailure,
    repair: repairInput(options),
    rpcClients,
    signal,
    store,
  });
}

export async function main(argv, {
  configurationPath,
  environment = process.env,
  profile = indexProfile,
  signal,
  writeLog = (line) => process.stderr.write(line),
  writeOutput = (line) => process.stdout.write(line),
} = {}) {
  const options = parseArguments(argv);
  const admittedConfiguration = await loadMarketDataConfiguration(configurationPath, profile);
  const result = await runCommand(options, admittedConfiguration, { environment, signal, writeLog });
  const envelope = Object.freeze({ ok: true, operation: options.operation, result });
  writeOutput(`${JSON.stringify(envelope)}\n`);
  return envelope;
}

// Stack frames name the failing code path. Only frame lines are kept; file paths are the checkout's own sources.
function stackFrames(error) {
  return typeof error?.stack === "string"
    ? error.stack.split("\n").filter((line) => line.trimStart().startsWith("at ")).slice(0, 20)
      .map((line) => line.trim().replaceAll(`file://${process.cwd()}/`, ""))
    : [];
}

async function runCli() {
  const controller = new AbortController();
  const abort = () => controller.abort(new Error("Operation cancelled."));
  const started = Date.now();
  setDiagnosticSink((line) => process.stderr.write(line));
  emitDiagnostic("command_started", { operation: process.argv[2] ?? null });
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    await main(process.argv.slice(2), { signal: controller.signal });
  } catch (error) {
    emitDiagnostic("command_failed", { error: diagnosticError(error), stack: stackFrames(error) });
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  } finally {
    emitDiagnostic("command_finished", { counters: diagnosticCounters(), durationMilliseconds: Date.now() - started, exitCode: process.exitCode ?? 0 });
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runCli();
