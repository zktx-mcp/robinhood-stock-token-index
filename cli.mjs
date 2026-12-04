#!/usr/bin/env node

import { pathToFileURL } from "node:url";

import { isCanonicalAddress, isCanonicalBytes32 } from "./collector/hex-data.mjs";
import { requireIndexProfile } from "./collector/index-profile.mjs";
import { indexProfile } from "./collector/index-settings.mjs";
import { maximumMarketDataAssetBytes } from "./collector/market-data-assets.mjs";
import { loadMarketDataConfiguration, MarketDataConfigurationError } from "./collector/market-data-configuration.mjs";
import {
  runMarketDataCollectOperation,
  runMarketDataRepairOperation,
} from "./collector/market-data-operation.mjs";
import { createMarketDataReader } from "./collector/market-data-reader.mjs";
import { PendingPublicationMismatchError } from "./collector/market-data-publication.mjs";
import { verifyMarketDataRecording } from "./collector/market-data-verifier.mjs";
import { RpcClient } from "./collector/rpc-client.mjs";
import {
  describeRpcError,
  marketDataRpcLimits,
  maximumRpcEndpointCount,
  primaryRpcEnvironmentName,
  rpcFallbackEnvironmentNames,
  validateRpcUrl,
} from "./collector/rpc-endpoint.mjs";
import { SharedCollectionCapacityError, SharedCollectionUnavailableError } from "./collector/shared-collection.mjs";
import { SharedCollectionPlanError } from "./collector/shared-collection-plan.mjs";
import { createStore } from "./storage/create-store.mjs";
import { describeGitHubStorageError } from "./storage/github-release-store.mjs";
import { diagnosticCounters, diagnosticError, emitDiagnostic, setDiagnosticSink } from "./collector/diagnostics.mjs";

const operations = new Set(["collect", "read", "repair", "verify"]);
const flags = new Set([
  "--base", "--from-block", "--from-timestamp", "--month", "--pool-id",
  "--repository", "--resolution", "--root", "--store", "--until-block", "--until-timestamp",
]);
const rpcEndpointSourceNames = Object.freeze(["primary", ...rpcFallbackEnvironmentNames]);
if (rpcEndpointSourceNames.length !== maximumRpcEndpointCount) throw new Error("RPC endpoint inputs are inconsistent.");

class CommandInputError extends Error {}

export function rpcEndpointSourceName(index) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= rpcEndpointSourceNames.length) {
    throw new Error("RPC endpoint selection is invalid.");
  }
  return rpcEndpointSourceNames[index];
}

export function selectRpcUrls(environment, profile = indexProfile) {
  requireIndexProfile(profile);
  if (environment === null || typeof environment !== "object" || Array.isArray(environment)) throw new CommandInputError("RPC environment is invalid.");
  const allowed = new Set(rpcFallbackEnvironmentNames);
  if (profile.allowPrimaryRpcOverride) allowed.add(primaryRpcEnvironmentName);
  for (const [name, value] of Object.entries(environment)) {
    if (name.startsWith("INDEX_RPC_") && value !== undefined && value !== "" && !allowed.has(name)) {
      throw new CommandInputError("RPC environment contains an unsupported setting.");
    }
  }
  const configuredPrimary = environment[primaryRpcEnvironmentName];
  const primary = profile.allowPrimaryRpcOverride && configuredPrimary !== undefined && configuredPrimary !== ""
    ? validateRpcUrl(configuredPrimary, primaryRpcEnvironmentName)
    : profile.primaryRpcUrl;
  if (primary === null) {
    throw new CommandInputError("INDEX_RPC_URL is required for Ethereum collection.");
  }
  const values = [primary];
  let missing = false;
  for (const name of rpcFallbackEnvironmentNames) {
    const value = environment[name];
    if (value === undefined || value === "") {
      missing = true;
      continue;
    }
    if (missing) throw new CommandInputError("RPC fallback endpoint positions must be contiguous.");
    values.push(validateRpcUrl(value, name));
  }
  if (new Set(values).size !== values.length) throw new CommandInputError("RPC endpoint URLs must be unique.");
  return Object.freeze(values);
}

function optionValues(rest) {
  if (rest.length % 2 !== 0) throw new CommandInputError("Every command option requires one value.");
  const values = {};
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    const value = rest[index + 1];
    if (!flags.has(flag)) throw new CommandInputError("Invalid command option.");
    if (typeof value !== "string" || value.length === 0 || Object.hasOwn(values, flag)) {
      throw new CommandInputError(`Invalid command option: ${flag}`);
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
  if (!operations.has(operation)) throw new CommandInputError("Operation must be collect, read, repair, or verify.");
  const values = optionValues(rest);
  const store = values["--store"];
  if (store !== "directory" && store !== "github") throw new CommandInputError("--store must be directory or github.");
  if (store === "directory" && values["--root"] === undefined) throw new CommandInputError("Directory storage requires --root.");
  if (store === "github" && values["--repository"] === undefined) throw new CommandInputError("GitHub storage requires --repository.");
  if (store === "directory" && values["--repository"] !== undefined || store === "github" && values["--root"] !== undefined) {
    throw new CommandInputError("Storage options cannot cross adapter boundaries.");
  }
  const readNames = ["--base", "--month", "--resolution"];
  const repairNames = ["--base", "--from-block", "--from-timestamp", "--pool-id", "--until-block", "--until-timestamp"];
  const dataNames = [...new Set([...readNames, ...repairNames])];
  if (operation === "read" && selectedOptions(values, readNames).length !== readNames.length) {
    throw new CommandInputError("Read requires --base, --month, and --resolution.");
  }
  if (operation === "repair" && selectedOptions(values, repairNames).length !== repairNames.length) {
    throw new CommandInputError("Repair requires one exact base currency, PoolId, block range, and time range.");
  }
  const allowedDataNames = operation === "read" ? new Set(readNames) : operation === "repair" ? new Set(repairNames) : new Set();
  if (dataNames.some((name) => values[name] !== undefined && !allowedDataNames.has(name))) {
    throw new CommandInputError("Operation contains an unrelated market-data selection.");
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
  return selectRpcUrls(environment, profile).map((url, endpointIndex) => (
    new RpcClient({ ...marketDataRpcLimits, endpointIndex, signal, url })
  ));
}

function createCommandStore(options, environment, profile, signal) {
  const mutates = options.operation === "collect" || options.operation === "repair";
  if (options.store === "github" && mutates && (typeof environment.GITHUB_TOKEN !== "string" || environment.GITHUB_TOKEN.length === 0)) {
    throw new CommandInputError("GITHUB_TOKEN is required for GitHub storage mutation.");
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
    throw new CommandInputError("Repair base currency or PoolId is invalid.");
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
      throw new CommandInputError("Read base currency is absent from configuration.");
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
    repairRunId: options.store === "github" && environment.GITHUB_ACTIONS === "true" ? environment.GITHUB_RUN_ID : null,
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

const commandErrorTypes = [
  MarketDataConfigurationError,
  PendingPublicationMismatchError,
  SharedCollectionCapacityError,
  SharedCollectionPlanError,
  SharedCollectionUnavailableError,
];

function describeCommandError(error) {
  if (error instanceof CommandInputError) return { name: "Error", message: error.message };
  const type = commandErrorTypes.find((candidate) => error instanceof candidate);
  if (type !== undefined) return { name: type.name, message: error.message, reason: error.reason };
  return describeRpcError(error) ?? describeGitHubStorageError(error);
}

const checkoutUrl = new URL("./", import.meta.url).href;

function stackFrames(error) {
  try {
    const { stack } = error ?? {};
    if (typeof stack !== "string") return [];
    return stack.split("\n").flatMap((line) => {
      const location = /^\s+at (?:.* \()?((?:file:\/\/)[^\s)]+)\)?$/u.exec(line)?.[1];
      if (location === undefined || !location.startsWith(checkoutUrl)) return [];
      const relative = location.slice(checkoutUrl.length);
      return /^(?:cli\.mjs|(?:collector|storage)\/[a-z0-9-]+\.mjs):[0-9]+:[0-9]+$/iu.test(relative) ? [relative] : [];
    }).slice(0, 20);
  } catch {
    return [];
  }
}

async function runCli() {
  const controller = new AbortController();
  const abort = () => controller.abort(new CommandInputError("Operation cancelled."));
  const started = Date.now();
  const argv = process.argv.slice(2);
  setDiagnosticSink((line) => process.stderr.write(line), describeCommandError);
  emitDiagnostic("command_started", { operation: operations.has(argv[0]) ? argv[0] : null });
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    await main(argv, { signal: controller.signal });
  } catch (error) {
    const diagnostic = diagnosticError(error);
    emitDiagnostic("command_failed", { error: diagnostic, stack: stackFrames(error) });
    process.exitCode = 1;
    process.stderr.write(`${diagnostic.message}\n`);
  } finally {
    emitDiagnostic("command_finished", { counters: diagnosticCounters(), durationMilliseconds: Date.now() - started, exitCode: process.exitCode ?? 0 });
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runCli();
