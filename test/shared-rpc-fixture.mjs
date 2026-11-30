import { RpcEndpointUnavailableError, RpcResponseRejectedError, rpcMethods } from "../collector/rpc-endpoint.mjs";
import { marketDataBlockHash } from "./market-data-fixtures.mjs";

export class FakeSharedRpc {
  constructor({
    configuration,
    configurationStartAnchorBoundaries = true,
    originBlock,
    originTimestamp,
    finalizedNumber,
    secondsPerBlock,
    logs = [],
    maximumPoolIds,
    unavailableLogRequest,
    returnLogsOutsideFilter = false,
  }) {
    this.configuration = configuration;
    this.originBlock = BigInt(originBlock);
    this.originSeconds = Math.floor(Date.parse(originTimestamp) / 1_000);
    this.finalizedNumber = BigInt(finalizedNumber);
    this.secondsPerBlock = secondsPerBlock;
    this.logs = logs;
    this.maximumPoolIds = maximumPoolIds;
    this.unavailableLogRequest = unavailableLogRequest;
    this.returnLogsOutsideFilter = returnLogsOutsideFilter;
    this.logRequests = [];
    this.startAnchorBlocksByTimestamp = new Map();
    this.startAnchorTimestampsByBlock = new Map();
    if (configurationStartAnchorBoundaries) {
      for (const base of configuration.bases) {
        const timestamp = Math.floor(Date.parse(base.startAnchor.timestamp) / 60_000) * 60;
        const block = BigInt(base.startAnchor.blockNumber);
        const previous = this.startAnchorBlocksByTimestamp.get(timestamp);
        if (previous === undefined || block < previous) this.startAnchorBlocksByTimestamp.set(timestamp, block);
        this.startAnchorTimestampsByBlock.set(block.toString(), timestamp);
      }
    }
  }

  block(number) {
    const candidate = BigInt(number);
    const exactTimestamp = this.startAnchorTimestampsByBlock.get(candidate.toString());
    return Object.freeze({
      number: candidate,
      hash: marketDataBlockHash(candidate),
      timestampSeconds: exactTimestamp ?? this.originSeconds
        + Math.floor(Number(candidate - this.originBlock) * this.secondsPerBlock),
    });
  }

  blockAt(timestamp) {
    const seconds = Math.floor(Date.parse(timestamp) / 1_000);
    const offset = Math.ceil((seconds - this.originSeconds) / this.secondsPerBlock);
    return this.originBlock + BigInt(offset);
  }

  async verifyChain(value) {
    if (value !== this.configuration.numericChainId) throw new Error("Fixture chain mismatch.");
  }

  async getBlock(selector) {
    const number = selector === "finalized" ? this.finalizedNumber : BigInt(selector);
    if (number > this.finalizedNumber) throw new Error("Fixture block exceeds finality.");
    return this.block(number);
  }

  async findFirstBlockAtOrAfterTimestamp(timestamp, minimumBlock, maximumBlock, { maximumBlockHeader } = {}) {
    let low = BigInt(minimumBlock);
    let high = BigInt(maximumBlock);
    if (maximumBlockHeader !== undefined && maximumBlockHeader.number !== high) {
      throw new Error("Fixture maximum block header is invalid.");
    }
    const exact = this.startAnchorBlocksByTimestamp.get(timestamp);
    if (exact !== undefined && exact >= low && exact <= high) return exact;
    if (this.block(high).timestampSeconds < timestamp) return high + 1n;
    while (low < high) {
      const middle = (low + high) >> 1n;
      if (this.block(middle).timestampSeconds < timestamp) low = middle + 1n;
      else high = middle;
    }
    return low;
  }

  async getLogs({ address, poolIds, swapTopic, fromBlock, toBlock }) {
    if (address !== this.configuration.poolManager || swapTopic !== this.configuration.swapTopic) {
      throw new Error("Fixture log source is invalid.");
    }
    this.logRequests.push({ fromBlock: BigInt(fromBlock), toBlock: BigInt(toBlock), poolIds: [...poolIds] });
    if (this.logRequests.length === this.unavailableLogRequest) {
      throw new RpcEndpointUnavailableError("required_resource_unavailable", { rpcMethod: rpcMethods.getLogs });
    }
    if (this.maximumPoolIds !== undefined && poolIds.length > this.maximumPoolIds) {
      throw new RpcResponseRejectedError("response_too_large", { rpcMethod: rpcMethods.getLogs });
    }
    const selected = new Set(poolIds);
    return this.logs.filter((log) => {
      const number = BigInt(log.blockNumber);
      return number >= fromBlock && number <= toBlock
        && (this.returnLogsOutsideFilter || selected.has(log.topics[1]));
    });
  }

  async getBlockHeaders(expectations, _batchSize, { minimumTimestampSeconds, maximumTimestampSeconds }) {
    const output = new Map();
    for (const expectation of expectations) {
      const block = this.block(expectation.number);
      if (
        block.hash !== expectation.hash
        || block.timestampSeconds < minimumTimestampSeconds
        || block.timestampSeconds >= maximumTimestampSeconds
      ) throw new Error("Fixture header is outside its expected range.");
      output.set(block.number.toString(), block);
    }
    return output;
  }
}
