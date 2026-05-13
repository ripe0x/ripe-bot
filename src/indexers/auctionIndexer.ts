/**
 * Auction indexer.
 *
 * Watches a project's auction house contract for `AuctionBid` events and
 * adapts its polling cadence based on auction state: fast (every few
 * seconds) when an auction is near its end (so the winning bid lands in
 * the tweet feed promptly), slow (every minute) when nothing's active.
 */
import { parseAbiItem, type Address } from 'viem';
import { BaseIndexer, type IndexerConfig } from './baseIndexer.js';
import { getClient } from '../lib/viemClient.js';
import { saveState, isAuctionBidProcessed } from '../lib/stateManager.js';
import type { AuctionBidEvent, AuctionData } from '../types.js';

// Polling intervals for dynamic adjustment
const POLLING_SLOW = 60_000; // 1 minute - normal state
const POLLING_MEDIUM = 12_000; // 12 seconds - final 15 minutes
const POLLING_FAST = 4_000; // 4 seconds - final minute

// AuctionBid event signature
const AUCTION_BID_EVENT = parseAbiItem(
  'event AuctionBid(uint256 indexed auctionId, uint256 indexed tokenId, address indexed tokenContract, address sender, uint256 value, bool firstBid, bool extended, bytes32 calibrationSeed)'
);

// Type for parsed AuctionBid log
interface AuctionBidLog {
  args: {
    auctionId?: bigint;
    tokenId?: bigint;
    tokenContract?: Address;
    sender?: Address;
    value?: bigint;
    firstBid?: boolean;
    extended?: boolean;
    calibrationSeed?: `0x${string}`;
  };
  transactionHash: `0x${string}`;
  blockNumber: bigint;
  logIndex: number;
}

// Auction struct reader
const AUCTION_READ_ABI = [
  {
    type: 'function',
    name: 'auctions',
    inputs: [{ name: 'auctionId', type: 'uint256' }],
    outputs: [
      { name: 'tokenId', type: 'uint256' },
      { name: 'tokenContract', type: 'address' },
      { name: 'approved', type: 'bool' },
      { name: 'amount', type: 'uint256' },
      { name: 'duration', type: 'uint256' },
      { name: 'firstBidTime', type: 'uint256' },
      { name: 'reservePrice', type: 'uint256' },
      { name: 'curatorFeePercentage', type: 'uint8' },
      { name: 'tokenOwner', type: 'address' },
      { name: 'bidder', type: 'address' },
      { name: 'curator', type: 'address' },
      { name: 'auctionCurrency', type: 'address' },
    ],
    stateMutability: 'view',
  },
] as const;

export interface AuctionIndexerConfig extends IndexerConfig {
  auctionHouseAddress: Address;
  watchAuctionId?: bigint; // Specific auction to watch (for dynamic polling)
}

/**
 * Auction Indexer
 * Watches for AuctionBid events and implements dynamic polling based on auction end time
 */
export class AuctionIndexer extends BaseIndexer {
  private auctionHouseAddress: Address;
  private watchAuctionId?: bigint;
  private activeAuction: AuctionData | null = null;
  private isIndexing = false;

  constructor(config: AuctionIndexerConfig) {
    super(config);

    if (!config.auctionHouseAddress) {
      throw new Error(`No auction house address for project ${config.project.id}`);
    }

    this.auctionHouseAddress = config.auctionHouseAddress;
    this.watchAuctionId = config.watchAuctionId;
  }

  get name(): string {
    return `AuctionIndexer[${this.config.project.id}/${this.config.chainId}]`;
  }

  /**
   * Dynamic polling interval based on auction end time
   */
  protected getPollingInterval(): number {
    if (!this.activeAuction?.endTime) {
      return POLLING_SLOW;
    }

    const now = Math.floor(Date.now() / 1000);
    const secondsRemaining = this.activeAuction.endTime - now;

    if (secondsRemaining <= 0) return POLLING_SLOW;
    if (secondsRemaining <= 60) return POLLING_FAST;
    if (secondsRemaining <= 15 * 60) return POLLING_MEDIUM;

    return POLLING_SLOW;
  }

  protected async index(): Promise<void> {
    if (this.isIndexing) return;
    this.isIndexing = true;

    try {
      const client = getClient(this.config.chainId);
      const currentBlock = await client.getBlockNumber();

      // Start from recent blocks for bid events (we care about recent activity)
      const lookbackBlocks = 1000n;
      const startBlock =
        this.state.lastIndexedBlock > 0n
          ? this.state.lastIndexedBlock + 1n
          : currentBlock - lookbackBlocks;

      if (startBlock > currentBlock) {
        this.isIndexing = false;
        return;
      }

      // Fetch AuctionBid events
      const logs = await client.getLogs({
        address: this.auctionHouseAddress,
        event: AUCTION_BID_EVENT,
        fromBlock: startBlock,
        toBlock: currentBlock,
      });

      for (const log of logs) {
        await this.processLog(log);
      }

      this.state.lastIndexedBlock = currentBlock;
      saveState(this.state);

      // Update active auction data if we're watching a specific auction
      if (this.watchAuctionId) {
        await this.updateActiveAuction();
      }
    } catch (error) {
      console.error(`[${this.name}] Error during indexing:`, error);
    } finally {
      this.isIndexing = false;
    }
  }

  private async processLog(log: AuctionBidLog): Promise<void> {
    const { auctionId, tokenId, sender, value, firstBid, extended } = log.args;

    if (!auctionId || !tokenId || !sender || value === undefined) {
      console.warn(`[${this.name}] Missing args in AuctionBid log:`, log);
      return;
    }

    // Create unique ID for this bid
    const bidId = `${log.transactionHash}-${log.logIndex}`;

    // Skip if already processed
    if (isAuctionBidProcessed(this.state, bidId)) {
      return;
    }

    // Fetch auction data to get end time
    const auctionData = await this.fetchAuctionData(auctionId);

    // Get block timestamp
    const client = getClient(this.config.chainId);
    const block = await client.getBlock({ blockNumber: log.blockNumber });

    const event: AuctionBidEvent = {
      type: 'auction_bid',
      projectId: this.config.project.id,
      chainId: this.config.chainId,
      tokenId: tokenId.toString(),
      timestamp: Number(block.timestamp),
      transactionHash: log.transactionHash,
      blockNumber: log.blockNumber,
      auctionId: auctionId.toString(),
      bidder: sender,
      amount: value,
      firstBid: firstBid ?? false,
      extended: extended ?? false,
      endTime: auctionData?.endTime ?? null,
    };

    console.log(
      `[${this.name}] New bid: ${(Number(value) / 1e18).toFixed(4)} ETH on Token #${tokenId} by ${sender.slice(0, 10)}...`
    );

    this.emitEvent(event);
  }

  private async fetchAuctionData(auctionId: bigint): Promise<AuctionData | null> {
    try {
      const client = getClient(this.config.chainId);

      const result = await client.readContract({
        address: this.auctionHouseAddress,
        abi: AUCTION_READ_ABI,
        functionName: 'auctions',
        args: [auctionId],
      });

      const [
        tokenId,
        tokenContract,
        approved,
        amount,
        duration,
        firstBidTime,
        reservePrice,
        _curatorFeePercentage,
        _tokenOwner,
        bidder,
        _curator,
        _auctionCurrency,
      ] = result;

      const endTime = firstBidTime > 0n ? Number(firstBidTime + duration) : null;

      const block = await client.getBlock({ blockTag: 'latest' });

      let state: AuctionData['state'] = 'not_found';
      if (approved && firstBidTime === 0n) {
        state = 'waiting_for_bid';
      } else if (approved && firstBidTime > 0n) {
        if (endTime && Number(block.timestamp) >= endTime) {
          state = 'ended';
        } else {
          state = 'active';
        }
      }

      return {
        auctionId: auctionId.toString(),
        tokenId: tokenId.toString(),
        tokenContract,
        approved,
        amount,
        duration,
        firstBidTime,
        reservePrice,
        bidder,
        endTime,
        state,
        blockTimestamp: Number(block.timestamp),
        lastUpdated: Date.now(),
      };
    } catch (error) {
      console.error(`[${this.name}] Error fetching auction ${auctionId}:`, error);
      return null;
    }
  }

  private async updateActiveAuction(): Promise<void> {
    if (!this.watchAuctionId) return;
    this.activeAuction = await this.fetchAuctionData(this.watchAuctionId);
  }

  /**
   * Set the auction ID to watch for dynamic polling
   */
  setWatchAuctionId(auctionId: bigint | null): void {
    this.watchAuctionId = auctionId ?? undefined;
    if (auctionId) {
      this.updateActiveAuction().catch(console.error);
    } else {
      this.activeAuction = null;
    }
  }

  /**
   * Get the currently active auction data
   */
  getActiveAuction(): AuctionData | null {
    return this.activeAuction;
  }
}
