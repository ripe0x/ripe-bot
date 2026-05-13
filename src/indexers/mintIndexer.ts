/**
 * Mint indexer.
 *
 * Watches the ERC-721 `Transfer(address(0) -> to, tokenId)` event on each
 * configured contract and emits one `MintEvent` per token. Honours the
 * project's `deploymentBlock` as a starting point so first-run backfill
 * doesn't try to scan from genesis.
 */
import { parseAbiItem, type Address } from 'viem';
import { BaseIndexer, type IndexerConfig } from './baseIndexer.js';
import { getClient } from '../lib/viemClient.js';
import { saveState, isMintProcessed } from '../lib/stateManager.js';
import type { MintEvent } from '../types.js';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as Address;

// ERC721 Transfer event signature
const TRANSFER_EVENT = parseAbiItem(
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)'
);

// Type for parsed Transfer log
interface TransferLog {
  args: {
    from?: Address;
    to?: Address;
    tokenId?: bigint;
  };
  transactionHash: `0x${string}`;
  blockNumber: bigint;
  logIndex: number;
}

// Index in chunks to avoid RPC limits
const CHUNK_SIZE = 10000n;

/**
 * Mint Indexer
 * Watches for ERC721 Transfer events from the zero address (mints)
 */
export class MintIndexer extends BaseIndexer {
  private contractAddress: Address;
  private deploymentBlock: bigint;
  private isIndexing = false;

  constructor(config: IndexerConfig) {
    super(config);

    const contractConfig = config.project.contracts[config.chainId];
    if (!contractConfig) {
      throw new Error(`No contract config for chain ${config.chainId} in project ${config.project.id}`);
    }

    this.contractAddress = contractConfig.address;
    this.deploymentBlock = contractConfig.deploymentBlock;
  }

  get name(): string {
    return `MintIndexer[${this.config.project.id}/${this.config.chainId}]`;
  }

  protected async index(): Promise<void> {
    if (this.isIndexing) return;
    this.isIndexing = true;

    try {
      const client = getClient(this.config.chainId);
      const currentBlock = await client.getBlockNumber();

      // Start from last indexed block + 1, or deployment block
      const startBlock =
        this.state.lastIndexedBlock > 0n
          ? this.state.lastIndexedBlock + 1n
          : this.deploymentBlock;

      if (startBlock > currentBlock) {
        this.isIndexing = false;
        return;
      }

      const blocksToIndex = Number(currentBlock - startBlock) + 1;
      if (blocksToIndex > 100) {
        console.log(`[${this.name}] Indexing ${blocksToIndex} blocks (${startBlock} to ${currentBlock})...`);
      }

      // Fetch Transfer events from 0x0 (mints) in chunks
      for (let fromBlock = startBlock; fromBlock <= currentBlock; fromBlock += CHUNK_SIZE) {
        const toBlock =
          fromBlock + CHUNK_SIZE - 1n > currentBlock ? currentBlock : fromBlock + CHUNK_SIZE - 1n;

        try {
          const logs = await client.getLogs({
            address: this.contractAddress,
            event: TRANSFER_EVENT,
            args: { from: ZERO_ADDRESS },
            fromBlock,
            toBlock,
          });

          for (const log of logs) {
            await this.processLog(log);
          }

          this.state.lastIndexedBlock = toBlock;
          saveState(this.state);
        } catch (error) {
          console.error(`[${this.name}] Error fetching logs for blocks ${fromBlock}-${toBlock}:`, error);
        }
      }
    } finally {
      this.isIndexing = false;
    }
  }

  private async processLog(log: TransferLog): Promise<void> {
    const tokenId = log.args.tokenId?.toString();
    const to = log.args.to;

    if (!tokenId || !to) {
      console.warn(`[${this.name}] Missing args in Transfer log:`, log);
      return;
    }

    // Skip if already processed
    if (isMintProcessed(this.state, tokenId)) {
      return;
    }

    // Get block timestamp
    const client = getClient(this.config.chainId);
    const block = await client.getBlock({ blockNumber: log.blockNumber });

    const event: MintEvent = {
      type: 'mint',
      projectId: this.config.project.id,
      chainId: this.config.chainId,
      tokenId,
      timestamp: Number(block.timestamp),
      transactionHash: log.transactionHash,
      blockNumber: log.blockNumber,
      minter: ZERO_ADDRESS, // We don't have the actual minter from Transfer event
      to,
    };

    console.log(`[${this.name}] New mint: Token #${tokenId} to ${to.slice(0, 10)}...`);
    this.emitEvent(event);
  }
}
