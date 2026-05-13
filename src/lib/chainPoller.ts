/**
 * Direct Chain Poller
 *
 * Polls blockchain directly for events using viem.
 * For projects with small collections that don't need a full indexer.
 * Bypasses Ponder and watches events directly.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { Address, Log } from 'viem';
import { decodeEventLog, formatEther, zeroAddress, parseAbi } from 'viem';
import { mainnet, sepolia } from 'viem/chains';
import { getClient, getBlockNumber, getBlockTimestamp } from './viemClient.js';
import { isMintTweeted, markMintTweeted, isBidTweeted, markBidTweeted, isSpreadCloseTweeted, markSpreadCloseTweeted, isSpreadChangeTweeted, markSpreadChangeTweeted, isDistributionAuctionTweeted, markDistributionAuctionTweeted, isDistributionBidTweeted, markDistributionBidTweeted, isDistributionSettlementTweeted, markDistributionSettlementTweeted, isRitualTweeted, markRitualTweeted, isBurnTweeted, markBurnTweeted, isPendingBurn, addPendingBurn, getPendingBurns, removePendingBurns, type PendingBurn } from './tweetedLog.js';
import { loadSpreadState, saveSpreadState, shouldTweetSpreadChange, generateSpreadGridImage } from './spreadTracker.js';
import { postTweet } from './twitterClient.js';
import { fetchImage, fetchValueDiscoveryMedia, fetchDistributionImage, fetchRipeTokenImage } from './imageService.js';
import { createGridComposite } from './gridComposite.js';
import { getDisplayNameNoTwitter } from './ensResolver.js';
import { getProject } from '../config/projects/index.js';
import {
  ERC721_TRANSFER_ABI,
  SPREAD_AUCTION_HOUSE_ABI,
  VALUE_DISCOVERY_MANAGER_ABI,
  UNISWAP_V4_SWAP_ABI,
  getAuctionHouseAddress,
  getManagerAddress,
  getPoolManagerAddress,
  getValuePoolIds,
} from '../config/projects/value-discovery.js';
import {
  DISTRIBUTION_AUCTION_ABI,
  DISTRIBUTOR_ABI,
  getDistributionAuctionAddress,
  getDistributorAddress,
  getRendererAddress,
} from '../config/projects/distributions.js';
import {
  FUNDING_WORKS_RIPE_ABI,
  getRipeContractAddress,
} from '../config/projects/ripe.js';
import {
  LAYER_BURN_ROUTER_ABI,
  getLayerBurnRouterAddress,
  getLayerTokenAddress,
} from '../config/projects/layer-burns.js';

const LAYER_TOKEN_ABI = parseAbi([
  'function totalSupply() view returns (uint256)',
]);

// Founding Patron hero image from the funding-works site intro.
const RIPE_HERO_IMAGE_URL =
  process.env.RIPE_HERO_IMAGE_URL || 'https://fund.ripe.wtf/founding-patron.jpg';

// Ripe SVGs are 5:7 portrait (viewBox 1000x1400). Pick tile dims that match
// that aspect (so no internal padding), scale down for larger batches to stay
// under Twitter's 4096×4096 pixel cap, and emit JPEG so even large grids fit
// the 5MB byte cap. SVGs are rasterized in fetchRipeTokenImage at 2400 long
// edge — tile sizes here stay ≤ that to avoid blurry upscaling.
function ripeGridOptions(count: number) {
  let tileWidth: number;
  if (count === 1) tileWidth = 1714;       // matches 2400 long-edge raster (5:7)
  else if (count <= 2) tileWidth = 1500;
  else if (count <= 4) tileWidth = 1100;   // 2×2 → ~2400×3300
  else if (count <= 6) tileWidth = 850;
  else if (count <= 9) tileWidth = 650;
  else if (count <= 16) tileWidth = 480;
  else tileWidth = 380;
  const tileHeight = Math.round(tileWidth * 1.4);
  return {
    tileWidth,
    tileHeight,
    gap: 24,
    padding: 80,
    background: { r: 232, g: 232, b: 232, alpha: 1 },
    tileFit: 'contain' as const,
    format: 'jpeg' as const,
    jpegQuality: 92,
  };
}

let ripeSupporterCache: { count: number; minters: Set<Address> } | null = null;
let ripeBurnedCache: { count: number; tokenIds: Set<string> } | null = null;
let ripeRemintedCache: { count: number; tokenIds: Set<string> } | null = null;

const RIPE_READ_ABI = parseAbi([
  'function totalMinted() view returns (uint256)',
  'function mintStartTime() view returns (uint256)',
  'function MINT_PERIOD() view returns (uint256)',
]);

// Topic0 hashes for the Burned and Reminted events. Used to filter logs in
// the same shape as event filters but lighter on type plumbing here.
const BURNED_EVENT = {
  type: 'event' as const,
  name: 'Burned',
  inputs: [
    { name: 'holder', type: 'address', indexed: true },
    { name: 'tokenId', type: 'uint256', indexed: true },
    { name: 'refundAmount', type: 'uint256', indexed: false },
  ],
} as const;
const REMINTED_EVENT = {
  type: 'event' as const,
  name: 'Reminted',
  inputs: [
    { name: 'minter', type: 'address', indexed: true },
    { name: 'tokenId', type: 'uint256', indexed: true },
    { name: 'vestedToOwner', type: 'uint256', indexed: false },
    { name: 'mintHash', type: 'bytes32', indexed: false },
  ],
} as const;

interface RipeStateUpdate {
  newMinter?: Address;
  newBurnTokenId?: bigint;
  newRemintTokenId?: bigint;
}

async function fetchRipeState(chainId: number, update?: RipeStateUpdate | Address) {
  const client = getClient(chainId);
  const address = getRipeContractAddress();
  const ripeProject = getProject('ripe');
  const deploymentBlock = ripeProject?.contracts[chainId]?.deploymentBlock ?? 0n;

  // Backwards-compat: callers may pass a bare Address as the minter to bump.
  const updateObj: RipeStateUpdate =
    typeof update === 'string' ? { newMinter: update } : (update ?? {});

  // One-time scan to seed each cache; afterwards we only append new entries.
  if (!ripeSupporterCache) {
    const logs = await client.getLogs({ address, event: FUNDING_WORKS_RIPE_ABI[0], fromBlock: deploymentBlock, toBlock: 'latest' });
    const minters = new Set<Address>(logs.map(log => log.args.minter).filter((m): m is Address => m !== undefined));
    ripeSupporterCache = { count: minters.size, minters };
  }
  if (!ripeBurnedCache) {
    const logs = await client.getLogs({ address, event: BURNED_EVENT, fromBlock: deploymentBlock, toBlock: 'latest' });
    const ids = new Set<string>(
      logs.map(l => (l.args.tokenId as bigint | undefined)?.toString()).filter((s): s is string => !!s)
    );
    ripeBurnedCache = { count: ids.size, tokenIds: ids };
  }
  if (!ripeRemintedCache) {
    const logs = await client.getLogs({ address, event: REMINTED_EVENT, fromBlock: deploymentBlock, toBlock: 'latest' });
    const ids = new Set<string>(
      logs.map(l => (l.args.tokenId as bigint | undefined)?.toString()).filter((s): s is string => !!s)
    );
    ripeRemintedCache = { count: ids.size, tokenIds: ids };
  }

  const supporters = ripeSupporterCache;
  if (updateObj.newMinter && !supporters.minters.has(updateObj.newMinter)) {
    supporters.minters.add(updateObj.newMinter);
    supporters.count += 1;
  }

  const burned = ripeBurnedCache;
  if (updateObj.newBurnTokenId !== undefined) {
    const k = updateObj.newBurnTokenId.toString();
    if (!burned.tokenIds.has(k)) {
      burned.tokenIds.add(k);
      burned.count += 1;
    }
  }

  const reminted = ripeRemintedCache;
  if (updateObj.newRemintTokenId !== undefined) {
    const k = updateObj.newRemintTokenId.toString();
    if (!reminted.tokenIds.has(k)) {
      reminted.tokenIds.add(k);
      reminted.count += 1;
    }
  }

  const [totalMinted, mintStartTime, mintPeriod] = await Promise.all([
    client.readContract({ address, abi: RIPE_READ_ABI, functionName: 'totalMinted' }) as Promise<bigint>,
    client.readContract({ address, abi: RIPE_READ_ABI, functionName: 'mintStartTime' }) as Promise<bigint>,
    client.readContract({ address, abi: RIPE_READ_ABI, functionName: 'MINT_PERIOD' }) as Promise<bigint>,
  ]);
  const endTimeSec = Number(mintStartTime) + Number(mintPeriod);
  const secondsRemaining = Math.max(0, endTimeSec - Math.floor(Date.now() / 1000));
  return {
    totalMinted: Number(totalMinted),
    secondsRemaining,
    supporterCount: supporters.count,
    burnedCount: burned.count,
    remintedCount: reminted.count,
  };
}

const DATA_DIR = process.env.DATA_DIR || './data';
const POLLING_INTERVAL = parseInt(process.env.VD_POLLING_INTERVAL || '60000', 10); // 1 minute default
const MAX_BLOCKS_PER_POLL = 1000; // Max blocks to scan per poll cycle

// ABI for reading SpreadAuctionHouse auction state
const GET_AUCTION_ABI = parseAbi([
  'function auctions(uint256 tokenId) view returns (uint256 tokenId, uint256 amount, uint256 startTime, uint256 endTime, uint256 createdAt, address bidder, bool settled, bool exists)',
]);

// ABI for reading SpreadNFT spread data (to get peak spread)
const GET_SPREAD_DATA_ABI = parseAbi([
  'function getSpreadData(uint256 tokenId) view returns (uint256 spread, uint256 midHue, uint256 spreadBps, uint256 spreadStartBlock, uint256 blockNumber, bytes32 blockHash)',
]);

// ABI for reading current spread state from ValueDiscoveryManager
const GET_MANAGER_STATE_ABI = parseAbi([
  'function getState() view returns (uint256 spread, uint256 midHue, uint256 spreadStartBlock, uint256 spreadBps, bool spreadExceeded, uint256 sqrtPriceA, uint256 sqrtPriceB)',
]);

// ABI for reading DistributionAuction state
const GET_DISTRIBUTION_AUCTION_ABI = parseAbi([
  'function getAuction(uint256 distributionId) view returns (uint256 distributionId, uint256 amount, uint256 duration, uint256 firstBidTime, uint256 reservePrice, address bidder, bool settled)',
]);

/**
 * Get auction end time from SpreadAuctionHouse contract
 */
async function getAuctionEndTime(
  auctionHouseAddress: Address,
  tokenId: bigint,
  chainId: number
): Promise<number | null> {
  try {
    const client = getClient(chainId);
    const result = await client.readContract({
      address: auctionHouseAddress,
      abi: GET_AUCTION_ABI,
      functionName: 'auctions',
      args: [tokenId],
    });

    // result: [tokenId, amount, startTime, endTime, createdAt, bidder, settled, exists]
    const endTime = Number(result[3]);
    const exists = result[7];

    if (exists && endTime > 0) {
      return endTime;
    }
    return null;
  } catch (error) {
    console.error(`[ChainPoller] Failed to read auction state:`, error);
    return null;
  }
}

/**
 * Get auction end time from DistributionAuction contract
 * End time = firstBidTime + duration (computed, not stored)
 */
async function getDistributionAuctionEndTime(
  auctionAddress: Address,
  distributionId: bigint,
  chainId: number
): Promise<number | null> {
  try {
    const client = getClient(chainId);
    const result = await client.readContract({
      address: auctionAddress,
      abi: GET_DISTRIBUTION_AUCTION_ABI,
      functionName: 'getAuction',
      args: [distributionId],
    });

    // result: [distributionId, amount, duration, firstBidTime, reservePrice, bidder, settled]
    const duration = Number(result[2]);
    const firstBidTime = Number(result[3]);

    if (firstBidTime > 0 && duration > 0) {
      return firstBidTime + duration;
    }
    return null;
  } catch (error) {
    console.error(`[ChainPoller] Failed to read distribution auction state:`, error);
    return null;
  }
}

/**
 * Refresh distribution auction high bid from contract
 */
async function refreshDistributionAuctionHighBid(auction: ActiveAuction): Promise<void> {
  try {
    const auctionAddress = getDistributionAuctionAddress();
    const client = getClient(auction.chainId);

    // Read auction state
    const result = await client.readContract({
      address: auctionAddress,
      abi: GET_DISTRIBUTION_AUCTION_ABI,
      functionName: 'getAuction',
      args: [BigInt(auction.tokenId)],
    });

    // result: [distributionId, amount, duration, firstBidTime, reservePrice, bidder, settled]
    const amount = result[1] as bigint;
    const duration = Number(result[2]);
    const firstBidTime = Number(result[3]);
    const bidder = result[5] as Address;

    // Update end time (may have been extended)
    if (firstBidTime > 0 && duration > 0) {
      const endTime = firstBidTime + duration;
      if (endTime !== auction.endTime) {
        console.log(`[ChainPoller] Distribution auction ${auction.tokenId} end time updated: ${new Date(endTime * 1000).toISOString()}`);
        auction.endTime = endTime;
      }
    }

    // Update high bid - format as RIPE amount
    const { formatRipeAmount } = await import('../templates/tweetTemplates.js');
    const newAmount = formatRipeAmount(amount);

    if (bidder !== auction.highBidder || newAmount !== auction.highBidAmount) {
      console.log(`[ChainPoller] Distribution auction ${auction.tokenId} high bid updated: ${newAmount} $ripe by ${bidder}`);
      auction.highBidder = bidder;
      auction.highBidAmount = newAmount;
    }
  } catch (error) {
    console.error(`[ChainPoller] Failed to refresh distribution auction high bid:`, error);
  }
}

/**
 * Refresh auction high bid from contract (fetches latest bid event)
 */
async function refreshAuctionHighBid(auction: ActiveAuction): Promise<void> {
  const project = getProject(auction.projectId);
  if (!project) return;

  const auctionHouseAddress = getAuctionHouseAddress(auction.chainId);
  if (auctionHouseAddress === zeroAddress) return;

  try {
    const client = getClient(auction.chainId);

    // Also refresh end time in case of extensions
    const endTime = await getAuctionEndTime(
      auctionHouseAddress,
      BigInt(auction.tokenId),
      auction.chainId
    );
    if (endTime && endTime !== auction.endTime) {
      console.log(`[ChainPoller] Auction ${auction.tokenId} end time updated: ${new Date(endTime * 1000).toISOString()}`);
      auction.endTime = endTime;
    }

    // Fetch recent bid events to get latest high bid
    const currentBlock = await getBlockNumber(auction.chainId);
    const fromBlock = currentBlock - 1000n; // Look back ~1000 blocks

    const bidLogs = await client.getLogs({
      address: auctionHouseAddress,
      event: {
        type: 'event',
        name: 'AuctionBid',
        inputs: [
          { name: 'tokenId', type: 'uint256', indexed: true },
          { name: 'bidder', type: 'address', indexed: true },
          { name: 'amount', type: 'uint256', indexed: false },
          { name: 'extended', type: 'bool', indexed: false },
        ],
      },
      args: {
        tokenId: BigInt(auction.tokenId),
      },
      fromBlock,
      toBlock: 'latest',
    });

    if (bidLogs.length > 0) {
      const lastBid = bidLogs[bidLogs.length - 1]!;
      const decoded = decodeEventLog({
        abi: SPREAD_AUCTION_HOUSE_ABI,
        data: lastBid.data,
        topics: lastBid.topics,
      });
      const args = decoded.args as { bidder: Address; amount: bigint };
      const newAmount = formatEther(args.amount).replace(/\.?0+$/, '');

      if (args.bidder !== auction.highBidder || newAmount !== auction.highBidAmount) {
        console.log(`[ChainPoller] Auction ${auction.tokenId} high bid updated: ${newAmount} ETH by ${args.bidder}`);
        auction.highBidder = args.bidder;
        auction.highBidAmount = newAmount;
      }
    }
  } catch (error) {
    console.error(`[ChainPoller] Failed to refresh auction high bid:`, error);
  }
}

// State management
interface ChainPollerState {
  projectId: string;
  chainId: number;
  lastProcessedBlock: string; // bigint as string for JSON
  updatedAt: string;
}

// Active pollers
const activePollers: Map<string, NodeJS.Timeout> = new Map();
const pollerStates: Map<string, ChainPollerState> = new Map();

// Auction tracking for reminders and ended posts
interface ActiveAuction {
  projectId: string;
  chainId: number;
  tokenId: string;
  endTime: number; // Unix timestamp
  highBidAmount: string; // Formatted amount (ETH or RIPE)
  highBidder: Address;
  reminderPosted: boolean;
  tenMinReminderPosted: boolean;
  endedPosted: boolean;
  lastBidTweetTime: number; // Unix timestamp of last bid tweet
  currency: 'eth' | 'ripe'; // Token denomination
}

const activeAuctions: Map<string, ActiveAuction> = new Map(); // key: projectId-chainId-tokenId
const REMINDER_CHECK_INTERVAL = 15 * 60 * 1000; // Check every 15 minutes
const FINAL_HOUR_CHECK_INTERVAL = 60 * 1000; // Check every minute in final hour
const REMINDER_THRESHOLD = 2 * 60 * 60; // 2 hours in seconds
const FINAL_HOUR_THRESHOLD = 60 * 60; // 1 hour in seconds
const TEN_MIN_THRESHOLD = 10 * 60; // 10 minutes in seconds
let reminderTimer: NodeJS.Timeout | null = null;
let finalHourTimer: NodeJS.Timeout | null = null;

/**
 * Get state file path for a project/chain combo
 */
function getStateFilePath(projectId: string, chainId: number): string {
  return path.join(DATA_DIR, `${projectId}-${chainId}-poller-state.json`);
}

/**
 * Load state from disk
 */
function loadState(projectId: string, chainId: number): ChainPollerState {
  const stateKey = `${projectId}-${chainId}`;
  const cached = pollerStates.get(stateKey);
  if (cached) return cached;

  const filePath = getStateFilePath(projectId, chainId);

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  const project = getProject(projectId);
  const deploymentBlock = project?.contracts[chainId]?.deploymentBlock || 0n;

  if (fs.existsSync(filePath)) {
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const state = JSON.parse(raw) as ChainPollerState;
      // Use deployment block as floor to prevent re-scanning old blocks
      if (BigInt(state.lastProcessedBlock) < deploymentBlock) {
        state.lastProcessedBlock = deploymentBlock.toString();
      }
      pollerStates.set(stateKey, state);
      return state;
    } catch (error) {
      console.error(`[ChainPoller] Failed to load state for ${stateKey}:`, error);
    }
  }

  const state: ChainPollerState = {
    projectId,
    chainId,
    lastProcessedBlock: deploymentBlock.toString(),
    updatedAt: new Date().toISOString(),
  };
  pollerStates.set(stateKey, state);
  return state;
}

/**
 * Save state to disk
 */
function saveState(state: ChainPollerState): void {
  const stateKey = `${state.projectId}-${state.chainId}`;
  pollerStates.set(stateKey, state);

  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  const filePath = getStateFilePath(state.projectId, state.chainId);
  const tmpFile = `${filePath}.tmp`;

  try {
    state.updatedAt = new Date().toISOString();
    fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2));
    fs.renameSync(tmpFile, filePath);
  } catch (error) {
    console.error(`[ChainPoller] Failed to save state for ${stateKey}:`, error);
  }
}

/**
 * Process Transfer events (mints)
 */
async function processTransferEvent(
  log: Log,
  projectId: string,
  chainId: number
): Promise<void> {
  const project = getProject(projectId);
  if (!project) return;

  try {
    const decoded = decodeEventLog({
      abi: ERC721_TRANSFER_ABI,
      data: log.data,
      topics: log.topics,
    });

    if (decoded.eventName !== 'Transfer') return;

    const { from, to, tokenId } = decoded.args as {
      from: Address;
      to: Address;
      tokenId: bigint;
    };

    // Only process mints (from zero address)
    if (from !== zeroAddress) return;

    const tokenIdStr = tokenId.toString();
    const mintId = `${projectId}-${chainId}-${tokenIdStr}`;

    // Skip if already tweeted
    if (isMintTweeted(mintId)) {
      return;
    }

    console.log(`[ChainPoller] Spread closed detected: ${project.name} #${tokenIdStr}`);

    // Resolve collector name
    const collectorName = await getDisplayNameNoTwitter(to);

    // Format spread number (Token 2 = Spread 1, etc.)
    const spreadNumber = Number(tokenId) - 1;
    const tokenUrl = `${project.display.baseUrl}${project.display.tokenPath.replace('{tokenId}', tokenIdStr)}`;

    // Build tweet text - spread closed with NFT minted
    const tweetText = `Spread ${spreadNumber} closed by ${collectorName}

NFT 1/1 minted

${tokenUrl}`;

    // Fetch video or render still as fallback
    const imageUrl = `${project.imageApi.baseUrl}${project.imageApi.tokenEndpoint.replace('{tokenId}', tokenIdStr)}`;
    const imageBuffer = await fetchValueDiscoveryMedia(tokenIdStr, imageUrl);

    // Post tweet
    const result = await postTweet({
      text: tweetText,
      mediaBuffer: imageBuffer || undefined,
      altText: `Value Discovery Spread ${spreadNumber}`,
    });

    if (result.success) {
      markMintTweeted(mintId, result.tweetId);
      console.log(`[ChainPoller] Tweeted spread closed: ${mintId}`);
    } else {
      console.error(`[ChainPoller] Failed to tweet spread closed ${mintId}:`, result.error);
    }
  } catch (error) {
    console.error(`[ChainPoller] Error processing transfer event:`, error);
  }
}

/**
 * Process SpreadClosed events from ValueDiscoveryManager
 */
async function processSpreadClosedEvent(
  log: Log,
  projectId: string,
  chainId: number
): Promise<void> {
  const project = getProject(projectId);
  if (!project) return;

  try {
    const decoded = decodeEventLog({
      abi: VALUE_DISCOVERY_MANAGER_ABI,
      data: log.data,
      topics: log.topics,
    });

    if (decoded.eventName !== 'SpreadClosed') return;

    const { spread, spreadBps, closer } = decoded.args as {
      spread: bigint;
      spreadBps: bigint;
      newMidHue: bigint;
      closer: Address;
    };

    const spreadNumber = Number(spread);
    const spreadBpsNum = Number(spreadBps);
    const tokenId = spreadNumber + 1; // Token ID is spread + 1
    const closeId = `${projectId}-${chainId}-${spreadNumber}-${log.transactionHash}`;

    // Skip if already tweeted
    if (isSpreadCloseTweeted(closeId)) {
      return;
    }

    console.log(`[ChainPoller] Spread ${spreadNumber} closed at ${spreadBpsNum / 100}% detected: ${project.name}`);

    // Resolve closer name
    const closerName = await getDisplayNameNoTwitter(closer);

    // Read peak spread from NFT contract (stored when spread closed)
    let peakSpreadBps: number | undefined;
    const nftAddress = project.contracts[chainId]?.address;
    if (nftAddress) {
      try {
        const client = getClient(chainId);
        const spreadData = await client.readContract({
          address: nftAddress,
          abi: GET_SPREAD_DATA_ABI,
          functionName: 'getSpreadData',
          args: [BigInt(tokenId)],
        });
        // spreadData: [spread, midHue, spreadBps, spreadStartBlock, blockNumber, blockHash]
        peakSpreadBps = Number(spreadData[2]);
        console.log(`[ChainPoller] Peak spread for token ${tokenId}: ${peakSpreadBps / 100}%`);
      } catch (error) {
        console.warn(`[ChainPoller] Could not read peak spread for token ${tokenId}:`, error);
      }
    }

    // Build tweet text
    const { formatValueDiscoveryEpochClosed } = await import('../templates/tweetTemplates.js');
    const tweetText = formatValueDiscoveryEpochClosed(spreadNumber, closerName, spreadBpsNum, peakSpreadBps);

    // Fetch video or render still as fallback
    const imageUrl = `${project.imageApi.baseUrl}${project.imageApi.tokenEndpoint.replace('{tokenId}', tokenId.toString())}`;
    const imageBuffer = await fetchValueDiscoveryMedia(tokenId.toString(), imageUrl);

    // Post tweet
    const result = await postTweet({
      text: tweetText,
      mediaBuffer: imageBuffer || undefined,
      altText: `Value Discovery Spread ${spreadNumber}`,
    });

    if (result.success) {
      markSpreadCloseTweeted(closeId, result.tweetId);
      console.log(`[ChainPoller] Tweeted spread closed: ${closeId}`);
    } else {
      console.error(`[ChainPoller] Failed to tweet spread closed ${closeId}:`, result.error);
    }
  } catch (error) {
    console.error(`[ChainPoller] Error processing spread closed event:`, error);
  }
}

/**
 * Process AuctionBid events from SpreadAuctionHouse
 */
async function processAuctionBidEvent(
  log: Log,
  projectId: string,
  chainId: number
): Promise<void> {
  const project = getProject(projectId);
  if (!project) return;

  try {
    const decoded = decodeEventLog({
      abi: SPREAD_AUCTION_HOUSE_ABI,
      data: log.data,
      topics: log.topics,
    });

    if (decoded.eventName !== 'AuctionBid') return;

    const {
      tokenId,
      bidder,
      amount,
    } = decoded.args as {
      tokenId: bigint;
      bidder: Address;
      amount: bigint;
      extended: boolean;
    };

    const tokenIdStr = tokenId.toString();
    const bidId = `${projectId}-${chainId}-${tokenIdStr}-${log.transactionHash}-${log.logIndex}`;

    // Skip if already tweeted
    if (isBidTweeted(bidId)) {
      return;
    }

    console.log(`[ChainPoller] New auction bid detected: ${project.name} #${tokenIdStr}`);

    // Resolve bidder name
    const bidderName = await getDisplayNameNoTwitter(bidder);

    // Format ETH amount (remove trailing zeros)
    const ethAmount = formatEther(amount).replace(/\.?0+$/, '');

    // Get auction end time from contract state
    const auctionHouseAddress = getAuctionHouseAddress(chainId);
    const auctionEndTime = await getAuctionEndTime(
      auctionHouseAddress,
      tokenId,
      chainId
    );

    // Build tweet text using template
    const { formatValueDiscoveryBid } = await import('../templates/tweetTemplates.js');
    const tweetText = formatValueDiscoveryBid(
      tokenIdStr,
      bidderName,
      ethAmount,
      auctionEndTime
    );

    // Fetch video or render still as fallback
    const imageUrl = `${project.imageApi.baseUrl}${project.imageApi.tokenEndpoint.replace('{tokenId}', tokenIdStr)}`;
    const imageBuffer = await fetchValueDiscoveryMedia(tokenIdStr, imageUrl);

    // Post tweet
    const spreadNumber = Number(tokenId) - 1;
    const result = await postTweet({
      text: tweetText,
      mediaBuffer: imageBuffer || undefined,
      altText: `Value Discovery Spread ${spreadNumber}`,
    });

    if (result.success) {
      markBidTweeted(bidId, result.tweetId);
      console.log(`[ChainPoller] Tweeted bid: ${bidId}`);
    } else {
      console.error(`[ChainPoller] Failed to tweet bid ${bidId}:`, result.error);
    }

    // Update auction tracking for reminder
    if (auctionEndTime) {
      const auctionKey = `${projectId}-${chainId}-${tokenIdStr}`;
      const existing = activeAuctions.get(auctionKey);
      activeAuctions.set(auctionKey, {
        projectId,
        chainId,
        tokenId: tokenIdStr,
        endTime: auctionEndTime,
        highBidAmount: ethAmount,
        highBidder: bidder,
        reminderPosted: existing?.reminderPosted ?? false,
        tenMinReminderPosted: existing?.tenMinReminderPosted ?? false,
        endedPosted: false,
        lastBidTweetTime: Math.floor(Date.now() / 1000),
        currency: 'eth',
      });
      console.log(`[ChainPoller] Tracking auction ${auctionKey}, ends at ${new Date(auctionEndTime * 1000).toISOString()}`);
    }
  } catch (error) {
    console.error(`[ChainPoller] Error processing auction bid event:`, error);
  }
}

/**
 * Check active auctions and post 2-hour reminders and ended posts
 */
async function checkAuctionReminders(): Promise<void> {
  const now = Math.floor(Date.now() / 1000);

  for (const [key, auction] of activeAuctions) {
    // Check if auction has ended
    if (auction.endTime <= now) {
      // Post ended tweet if not already posted
      if (!auction.endedPosted) {
        await postAuctionEndedTweet(auction);
        auction.endedPosted = true;
      }
      // Keep for a bit then clean up (give time for any final processing)
      if (now - auction.endTime > 3600) { // 1 hour after end
        activeAuctions.delete(key);
      }
      continue;
    }

    // Skip reminder if already posted
    if (auction.reminderPosted) continue;

    const timeRemaining = auction.endTime - now;

    // Post reminder when 2 hours or less remaining
    if (timeRemaining <= REMINDER_THRESHOLD) {
      console.log(`[ChainPoller] Posting 2-hour reminder for auction ${key}`);

      try {
        const project = getProject(auction.projectId);
        if (!project) continue;

        // Resolve high bidder name
        const bidderName = await getDisplayNameNoTwitter(auction.highBidder);

        let tweetText: string;
        let imageBuffer: Buffer | null = null;
        let altText: string;

        if (auction.projectId === 'distributions') {
          const { formatDistributionAuctionReminder } = await import('../templates/tweetTemplates.js');
          tweetText = formatDistributionAuctionReminder(
            auction.tokenId,
            auction.endTime,
            auction.highBidAmount,
            bidderName
          );
          imageBuffer = await getDistributionImage(auction.chainId);
          altText = `Distributions NFT`;
        } else {
          const { formatValueDiscoveryAuctionReminder } = await import('../templates/tweetTemplates.js');
          tweetText = formatValueDiscoveryAuctionReminder(
            auction.tokenId,
            auction.endTime,
            auction.highBidAmount,
            bidderName
          );
          const imageUrl = `${project.imageApi.baseUrl}${project.imageApi.tokenEndpoint.replace('{tokenId}', auction.tokenId)}`;
          imageBuffer = await fetchValueDiscoveryMedia(auction.tokenId, imageUrl);
          const spreadNumber = Number(auction.tokenId) - 1;
          altText = `Value Discovery Spread ${spreadNumber}`;
        }

        const result = await postTweet({
          text: tweetText,
          mediaBuffer: imageBuffer || undefined,
          altText,
        });

        if (result.success) {
          auction.reminderPosted = true;
          console.log(`[ChainPoller] Posted 2-hour reminder for ${key}`);
        } else {
          console.error(`[ChainPoller] Failed to post reminder for ${key}:`, result.error);
        }
      } catch (error) {
        console.error(`[ChainPoller] Error posting reminder for ${key}:`, error);
      }
    }
  }
}

/**
 * Check auctions in final hour - runs every minute
 * Refreshes high bid from contract and checks for ended auctions
 */
async function checkFinalHourAuctions(): Promise<void> {
  const now = Math.floor(Date.now() / 1000);

  for (const [key, auction] of activeAuctions) {
    const timeRemaining = auction.endTime - now;

    // Check if auction has ended
    if (timeRemaining <= 0) {
      if (!auction.endedPosted) {
        // Refresh high bid one last time before posting ended tweet
        if (auction.projectId === 'distributions') {
          await refreshDistributionAuctionHighBid(auction);
        } else {
          await refreshAuctionHighBid(auction);
        }
        await postAuctionEndedTweet(auction);
        auction.endedPosted = true;
      }
      continue;
    }

    // Only process auctions in final hour
    if (timeRemaining > FINAL_HOUR_THRESHOLD) continue;

    console.log(`[ChainPoller] Final hour check for auction ${key}, ${Math.floor(timeRemaining / 60)}m remaining`);

    // Refresh high bid from contract
    if (auction.projectId === 'distributions') {
      await refreshDistributionAuctionHighBid(auction);
    } else {
      await refreshAuctionHighBid(auction);
    }

    // Post 10-minute reminder if not already posted
    // Skip if a bid was posted recently (within last 15 min) - no need to remind
    const timeSinceLastBid = now - (auction.lastBidTweetTime || 0);
    const skipReminder = timeSinceLastBid < 15 * 60; // 15 minutes

    if (!auction.tenMinReminderPosted && timeRemaining <= TEN_MIN_THRESHOLD) {
      if (skipReminder) {
        console.log(`[ChainPoller] Skipping 10-minute reminder for ${key} - bid posted ${Math.floor(timeSinceLastBid / 60)}m ago`);
        auction.tenMinReminderPosted = true; // Mark as posted to avoid checking again
      } else {
        console.log(`[ChainPoller] Posting 10-minute reminder for auction ${key}`);
        await postAuctionReminder(auction, '10 minutes');
        auction.tenMinReminderPosted = true;
      }
    }
  }
}

/**
 * Post auction reminder tweet (used for 10-min reminder)
 */
async function postAuctionReminder(auction: ActiveAuction, timeLabel: string): Promise<void> {
  const key = `${auction.projectId}-${auction.chainId}-${auction.tokenId}`;

  try {
    const project = getProject(auction.projectId);
    if (!project) return;

    // Resolve high bidder name
    const bidderName = await getDisplayNameNoTwitter(auction.highBidder);

    let tweetText: string;
    let imageBuffer: Buffer | null = null;
    let altText: string;

    if (auction.projectId === 'distributions') {
      const { formatDistributionAuctionReminder } = await import('../templates/tweetTemplates.js');
      tweetText = formatDistributionAuctionReminder(
        auction.tokenId,
        auction.endTime,
        auction.highBidAmount,
        bidderName
      );
      imageBuffer = await getDistributionImage(auction.chainId);
      altText = `Distributions NFT`;
    } else {
      const { formatValueDiscoveryAuctionReminder } = await import('../templates/tweetTemplates.js');
      tweetText = formatValueDiscoveryAuctionReminder(
        auction.tokenId,
        auction.endTime,
        auction.highBidAmount,
        bidderName
      );
      const imageUrl = `${project.imageApi.baseUrl}${project.imageApi.tokenEndpoint.replace('{tokenId}', auction.tokenId)}`;
      imageBuffer = await fetchValueDiscoveryMedia(auction.tokenId, imageUrl);
      const spreadNumber = Number(auction.tokenId) - 1;
      altText = `Value Discovery Spread ${spreadNumber}`;
    }

    const result = await postTweet({
      text: tweetText,
      mediaBuffer: imageBuffer || undefined,
      altText,
    });

    if (result.success) {
      console.log(`[ChainPoller] Posted ${timeLabel} reminder for ${key}`);
    } else {
      console.error(`[ChainPoller] Failed to post ${timeLabel} reminder for ${key}:`, result.error);
    }
  } catch (error) {
    console.error(`[ChainPoller] Error posting ${timeLabel} reminder for ${key}:`, error);
  }
}

/**
 * Post auction ended tweet
 */
async function postAuctionEndedTweet(auction: ActiveAuction): Promise<void> {
  const key = `${auction.projectId}-${auction.chainId}-${auction.tokenId}`;
  console.log(`[ChainPoller] Posting auction ended for ${key}`);

  try {
    const project = getProject(auction.projectId);
    if (!project) return;

    // Resolve winner name
    const winnerName = await getDisplayNameNoTwitter(auction.highBidder);

    let tweetText: string;
    let imageBuffer: Buffer | null = null;
    let altText: string;

    if (auction.projectId === 'distributions') {
      const { formatDistributionAuctionEnded } = await import('../templates/tweetTemplates.js');
      tweetText = formatDistributionAuctionEnded(
        auction.tokenId,
        auction.highBidAmount,
        winnerName
      );
      imageBuffer = await getDistributionImage(auction.chainId);
      altText = `Distributions NFT`;
    } else {
      const { formatValueDiscoveryAuctionEnded } = await import('../templates/tweetTemplates.js');
      tweetText = formatValueDiscoveryAuctionEnded(
        auction.tokenId,
        auction.highBidAmount,
        winnerName
      );
      const imageUrl = `${project.imageApi.baseUrl}${project.imageApi.tokenEndpoint.replace('{tokenId}', auction.tokenId)}`;
      imageBuffer = await fetchValueDiscoveryMedia(auction.tokenId, imageUrl);
      const spreadNumber = Number(auction.tokenId) - 1;
      altText = `Value Discovery Spread ${spreadNumber}`;
    }

    const result = await postTweet({
      text: tweetText,
      mediaBuffer: imageBuffer || undefined,
      altText,
    });

    if (result.success) {
      console.log(`[ChainPoller] Posted auction ended for ${key}`);
    } else {
      console.error(`[ChainPoller] Failed to post auction ended for ${key}:`, result.error);
    }
  } catch (error) {
    console.error(`[ChainPoller] Error posting auction ended for ${key}:`, error);
  }
}

/**
 * Manually trigger an auction status post for a specific token
 * Can be called via API or CLI to post auction status on demand
 */
export async function postAuctionStatus(
  projectId: string,
  chainId: number,
  tokenId: string
): Promise<{ success: boolean; error?: string }> {
  const project = getProject(projectId);
  if (!project) {
    return { success: false, error: `Project not found: ${projectId}` };
  }

  const nftContractAddress = project.contracts[chainId]?.address;
  if (!nftContractAddress) {
    return { success: false, error: `No contract config for chain ${chainId}` };
  }

  // Check if we have this auction tracked
  const auctionKey = `${projectId}-${chainId}-${tokenId}`;
  const auction = activeAuctions.get(auctionKey);

  if (!auction) {
    return { success: false, error: `No active auction found for token ${tokenId}. A bid must be placed first.` };
  }

  try {
    console.log(`[ChainPoller] Manually posting auction status for ${auctionKey}`);

    // Refresh high bid before posting
    if (auction.projectId === 'distributions') {
      await refreshDistributionAuctionHighBid(auction);
    } else {
      await refreshAuctionHighBid(auction);
    }

    // Resolve high bidder name
    const bidderName = await getDisplayNameNoTwitter(auction.highBidder);

    let tweetText: string;
    let imageBuffer: Buffer | null = null;
    let altText: string;

    if (auction.projectId === 'distributions') {
      const { formatDistributionAuctionReminder } = await import('../templates/tweetTemplates.js');
      tweetText = formatDistributionAuctionReminder(
        auction.tokenId,
        auction.endTime,
        auction.highBidAmount,
        bidderName
      );
      imageBuffer = await getDistributionImage(auction.chainId);
      altText = `Distributions NFT`;
    } else {
      const { formatValueDiscoveryAuctionReminder } = await import('../templates/tweetTemplates.js');
      tweetText = formatValueDiscoveryAuctionReminder(
        auction.tokenId,
        auction.endTime,
        auction.highBidAmount,
        bidderName
      );
      const imageUrl = `${project.imageApi.baseUrl}${project.imageApi.tokenEndpoint.replace('{tokenId}', auction.tokenId)}`;
      imageBuffer = await fetchValueDiscoveryMedia(auction.tokenId, imageUrl);
      const spreadNumber = Number(auction.tokenId) - 1;
      altText = `Value Discovery Spread ${spreadNumber}`;
    }

    const result = await postTweet({
      text: tweetText,
      mediaBuffer: imageBuffer || undefined,
      altText,
    });

    if (result.success) {
      console.log(`[ChainPoller] Posted auction status for ${auctionKey}`);
      return { success: true };
    } else {
      return { success: false, error: result.error };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`[ChainPoller] Error posting auction status for ${auctionKey}:`, error);
    return { success: false, error: message };
  }
}

/**
 * Get list of active auctions (for debugging/API)
 */
export function getActiveAuctions(): Array<{
  key: string;
  tokenId: string;
  endTime: number;
  highBidAmount: string;
  reminderPosted: boolean;
}> {
  return Array.from(activeAuctions.entries()).map(([key, auction]) => ({
    key,
    tokenId: auction.tokenId,
    endTime: auction.endTime,
    highBidAmount: auction.highBidAmount,
    reminderPosted: auction.reminderPosted,
  }));
}

/**
 * Manually register an auction for tracking (reads current state from contract)
 */
export async function registerAuction(
  projectId: string,
  chainId: number,
  tokenId: string
): Promise<{ success: boolean; error?: string; endTime?: number }> {
  const project = getProject(projectId);
  if (!project) {
    return { success: false, error: `Project not found: ${projectId}` };
  }

  const auctionKey = `${projectId}-${chainId}-${tokenId}`;

  // Check if already tracked
  if (activeAuctions.has(auctionKey)) {
    const existing = activeAuctions.get(auctionKey)!;
    return { success: true, endTime: existing.endTime };
  }

  try {
    const client = getClient(chainId);
    let endTime: number;
    let highBidAmount: string;
    let highBidder: Address;
    let settled: boolean;
    let currency: 'eth' | 'ripe';

    if (projectId === 'distributions') {
      // Read from DistributionAuction
      const auctionAddress = getDistributionAuctionAddress();
      const result = await client.readContract({
        address: auctionAddress,
        abi: GET_DISTRIBUTION_AUCTION_ABI,
        functionName: 'getAuction',
        args: [BigInt(tokenId)],
      });

      // result: [distributionId, amount, duration, firstBidTime, reservePrice, bidder, settled]
      const duration = Number(result[2]);
      const firstBidTime = Number(result[3]);
      highBidder = result[5] as Address;
      settled = result[6] as boolean;

      if (firstBidTime === 0) {
        return { success: false, error: 'No bids placed yet on this auction' };
      }

      endTime = firstBidTime + duration;

      const { formatRipeAmount } = await import('../templates/tweetTemplates.js');
      highBidAmount = formatRipeAmount(result[1] as bigint);
      currency = 'ripe';
    } else {
      // Read from SpreadAuctionHouse
      const auctionHouseAddress = getAuctionHouseAddress(chainId);
      if (auctionHouseAddress === zeroAddress) {
        return { success: false, error: `No auction house address for chain ${chainId}` };
      }

      const result = await client.readContract({
        address: auctionHouseAddress,
        abi: GET_AUCTION_ABI,
        functionName: 'auctions',
        args: [BigInt(tokenId)],
      });

      // result: [tokenId, amount, startTime, endTime, createdAt, bidder, settled, exists]
      endTime = Number(result[3]);
      highBidder = result[5] as Address;
      settled = result[6] as boolean;
      const exists = result[7];

      if (!exists) {
        return { success: false, error: 'No auction found for this token' };
      }

      highBidAmount = formatEther(result[1]).replace(/\.?0+$/, '');
      currency = 'eth';
    }

    if (settled) {
      return { success: false, error: 'Auction has already been settled' };
    }

    const now = Math.floor(Date.now() / 1000);
    if (endTime <= now) {
      return { success: false, error: 'Auction has already ended' };
    }

    activeAuctions.set(auctionKey, {
      projectId,
      chainId,
      tokenId,
      endTime,
      highBidAmount,
      highBidder,
      reminderPosted: false,
      tenMinReminderPosted: false,
      endedPosted: false,
      lastBidTweetTime: 0,
      currency,
    });

    console.log(`[ChainPoller] Manually registered auction ${auctionKey}, ends at ${new Date(endTime * 1000).toISOString()}`);
    return { success: true, endTime };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return { success: false, error: message };
  }
}

/**
 * Start the reminder check timer
 */
function startReminderTimer(): void {
  if (reminderTimer) return;

  reminderTimer = setInterval(() => {
    checkAuctionReminders().catch((error) => {
      console.error('[ChainPoller] Reminder check failed:', error);
    });
  }, REMINDER_CHECK_INTERVAL);

  console.log('[ChainPoller] Started auction reminder timer (every 15 min)');
}

/**
 * Start the final hour check timer (every minute)
 */
function startFinalHourTimer(): void {
  if (finalHourTimer) return;

  finalHourTimer = setInterval(() => {
    checkFinalHourAuctions().catch((error) => {
      console.error('[ChainPoller] Final hour check failed:', error);
    });
  }, FINAL_HOUR_CHECK_INTERVAL);

  console.log('[ChainPoller] Started final hour timer (every 1 min)');
}

/**
 * Stop the reminder check timer
 */
function stopReminderTimer(): void {
  if (reminderTimer) {
    clearInterval(reminderTimer);
    reminderTimer = null;
    console.log('[ChainPoller] Stopped auction reminder timer');
  }
}

/**
 * Stop the final hour check timer
 */
function stopFinalHourTimer(): void {
  if (finalHourTimer) {
    clearInterval(finalHourTimer);
    finalHourTimer = null;
    console.log('[ChainPoller] Stopped final hour timer');
  }
}

/**
 * Check for significant spread changes and tweet if needed
 * Only posts when a VALUE swap was detected, or when the threshold
 * is hit without a swap (notable: external price movement alone moved the spread)
 */
async function checkSpreadChange(chainId: number, swapDetected: boolean = false): Promise<void> {
  const state = loadSpreadState();
  const managerAddress = getManagerAddress(chainId);

  // Skip if no manager address configured
  if (managerAddress === zeroAddress) {
    return;
  }

  try {
    const client = getClient(chainId);

    // Read current spread from manager contract
    const managerState = await client.readContract({
      address: managerAddress,
      abi: GET_MANAGER_STATE_ABI,
      functionName: 'getState',
    });

    // managerState: [spread, midHue, spreadStartBlock, spreadBps, spreadExceeded, sqrtPriceA, sqrtPriceB]
    const spreadNum = Number(managerState[0]);
    const midHue = Number(managerState[1]);
    const spreadStartBlock = Number(managerState[2]);
    const currentBps = Number(managerState[3]);
    const spreadExceeded = Boolean(managerState[4]);

    // Use last tweeted spread as reference (not just last polled)
    // This ensures we tweet for cumulative changes
    const prevBps = state.lastTweetedSpreadBps || state.lastSpreadBps;

    // Determine if we should post:
    // - Swap detected: use the 100 bps change threshold + cooldown
    // - No swap but spreadExceeded just transitioned false→true: notable, post it
    // - No swap and spread already exceeded or not exceeded: skip
    const changeThresholdMet = shouldTweetSpreadChange(prevBps, currentBps, state.lastTweetTimestamp);
    const spreadJustExceeded = spreadExceeded && !state.lastSpreadExceeded;
    const cooldownElapsed = Date.now() - state.lastTweetTimestamp > (parseInt(process.env.VD_SPREAD_TWEET_COOLDOWN || '300', 10) * 1000);
    const shouldPost = (swapDetected && changeThresholdMet) || (!swapDetected && spreadJustExceeded && cooldownElapsed);

    // Always track spreadExceeded state
    state.lastSpreadExceeded = spreadExceeded;

    if (!shouldPost) {
      // Not posting — just update state
      state.lastSpreadBps = currentBps;
      saveSpreadState(state);
      return;
    }

    // Post spread change tweet
    {
      const deltaBps = Math.abs(currentBps - prevBps);
      const trigger = swapDetected ? 'triggered by swap' : 'spread exceeded 0.69% without swap (external price movement)';
      console.log(`[SpreadTracker] Spread changed ${prevBps} -> ${currentBps} (${deltaBps} bps) — ${trigger}`);

      // Check if already tweeted (dedup across restarts)
      if (isSpreadChangeTweeted(prevBps, currentBps)) {
        console.log(`[SpreadTracker] Already tweeted this spread change, skipping`);
        state.lastSpreadBps = currentBps;
        saveSpreadState(state);
        return;
      }

      // Generate image showing before/after via Modal
      const imageBuffer = await generateSpreadGridImage(
        prevBps,
        currentBps,
        midHue,
        spreadNum,
        spreadStartBlock
      );

      // Format and post tweet
      const { formatSpreadChangeTweet } = await import('../templates/tweetTemplates.js');
      const tweetText = formatSpreadChangeTweet(prevBps, currentBps);

      const result = await postTweet({
        text: tweetText,
        mediaBuffer: imageBuffer || undefined,
        altText: `Spread visualization: ${(prevBps / 100).toFixed(1)}% to ${(currentBps / 100).toFixed(1)}%`,
      });

      if (result.success) {
        state.lastTweetedSpreadBps = currentBps;
        state.lastTweetTimestamp = Date.now();
        markSpreadChangeTweeted(prevBps, currentBps, result.tweetId);
        console.log(`[SpreadTracker] Posted spread change tweet`);
      } else {
        console.error(`[SpreadTracker] Failed to post tweet:`, result.error);
      }
    }

    // Always update last spread
    state.lastSpreadBps = currentBps;
    saveSpreadState(state);
  } catch (error) {
    console.error(`[SpreadTracker] Error checking spread:`, error);
  }
}

/**
 * Fetch distribution NFT image (on-chain SVG → PNG)
 */
async function getDistributionImage(chainId: number): Promise<Buffer | null> {
  try {
    return await fetchDistributionImage(
      getRendererAddress(),
      getDistributorAddress(),
      chainId
    );
  } catch (error) {
    console.error(`[ChainPoller] Failed to fetch distribution image:`, error);
    return null;
  }
}

// ============================================================================
// Distribution Auction Event Processors
// ============================================================================

/**
 * Process AuctionCreated events from DistributionAuction
 */
async function processDistAuctionCreatedEvent(
  log: Log,
  projectId: string,
  chainId: number
): Promise<void> {
  try {
    const decoded = decodeEventLog({
      abi: DISTRIBUTION_AUCTION_ABI,
      data: log.data,
      topics: log.topics,
    });

    if (decoded.eventName !== 'AuctionCreated') return;

    const { distributionId, reservePrice } = decoded.args as {
      distributionId: bigint;
      duration: bigint;
      reservePrice: bigint;
    };

    const distIdStr = distributionId.toString();
    const auctionId = `${projectId}-${chainId}-created-${distIdStr}-${log.transactionHash}`;

    if (isDistributionAuctionTweeted(auctionId)) return;

    console.log(`[ChainPoller] Distribution auction created: Distribution ${distIdStr}`);

    const { formatDistributionAuctionCreated } = await import('../templates/tweetTemplates.js');
    const tweetText = formatDistributionAuctionCreated(distIdStr, reservePrice);

    const imageBuffer = await getDistributionImage(chainId);

    const result = await postTweet({
      text: tweetText,
      mediaBuffer: imageBuffer || undefined,
      altText: `Distributions NFT`,
    });

    if (result.success) {
      markDistributionAuctionTweeted(auctionId, result.tweetId);
      console.log(`[ChainPoller] Tweeted distribution auction created: ${auctionId}`);
    } else {
      console.error(`[ChainPoller] Failed to tweet distribution auction created ${auctionId}:`, result.error);
    }
  } catch (error) {
    console.error(`[ChainPoller] Error processing distribution auction created event:`, error);
  }
}

/**
 * Process AuctionBid events from DistributionAuction
 */
async function processDistAuctionBidEvent(
  log: Log,
  projectId: string,
  chainId: number
): Promise<void> {
  try {
    const decoded = decodeEventLog({
      abi: DISTRIBUTION_AUCTION_ABI,
      data: log.data,
      topics: log.topics,
    });

    if (decoded.eventName !== 'AuctionBid') return;

    const { distributionId, bidder, amount } = decoded.args as {
      distributionId: bigint;
      bidder: Address;
      amount: bigint;
      firstBid: boolean;
      extended: boolean;
    };

    const distIdStr = distributionId.toString();
    const bidId = `${projectId}-${chainId}-${distIdStr}-${log.transactionHash}-${log.logIndex}`;

    if (isDistributionBidTweeted(bidId)) return;

    console.log(`[ChainPoller] Distribution auction bid: Distribution ${distIdStr}`);

    const bidderName = await getDisplayNameNoTwitter(bidder);

    const { formatDistributionBid, formatRipeAmount } = await import('../templates/tweetTemplates.js');
    const ripeAmount = formatRipeAmount(amount);

    // Get auction end time
    const auctionAddress = getDistributionAuctionAddress();
    const auctionEndTime = await getDistributionAuctionEndTime(
      auctionAddress,
      distributionId,
      chainId
    );

    const tweetText = formatDistributionBid(distIdStr, bidderName, ripeAmount, auctionEndTime);

    const imageBuffer = await getDistributionImage(chainId);

    const result = await postTweet({
      text: tweetText,
      mediaBuffer: imageBuffer || undefined,
      altText: `Distributions NFT`,
    });

    if (result.success) {
      markDistributionBidTweeted(bidId, result.tweetId);
      console.log(`[ChainPoller] Tweeted distribution bid: ${bidId}`);
    } else {
      console.error(`[ChainPoller] Failed to tweet distribution bid ${bidId}:`, result.error);
    }

    // Track auction for reminders
    if (auctionEndTime) {
      const auctionKey = `${projectId}-${chainId}-${distIdStr}`;
      const existing = activeAuctions.get(auctionKey);
      activeAuctions.set(auctionKey, {
        projectId,
        chainId,
        tokenId: distIdStr,
        endTime: auctionEndTime,
        highBidAmount: ripeAmount,
        highBidder: bidder,
        reminderPosted: existing?.reminderPosted ?? false,
        tenMinReminderPosted: existing?.tenMinReminderPosted ?? false,
        endedPosted: false,
        lastBidTweetTime: Math.floor(Date.now() / 1000),
        currency: 'ripe',
      });
      console.log(`[ChainPoller] Tracking distribution auction ${auctionKey}, ends at ${new Date(auctionEndTime * 1000).toISOString()}`);
    }
  } catch (error) {
    console.error(`[ChainPoller] Error processing distribution auction bid event:`, error);
  }
}

/**
 * Process AuctionSettled events from DistributionAuction
 */
async function processDistAuctionSettledEvent(
  log: Log,
  projectId: string,
  chainId: number
): Promise<void> {
  try {
    const decoded = decodeEventLog({
      abi: DISTRIBUTION_AUCTION_ABI,
      data: log.data,
      topics: log.topics,
    });

    if (decoded.eventName !== 'AuctionSettled') return;

    const { distributionId, winner, amount } = decoded.args as {
      distributionId: bigint;
      winner: Address;
      amount: bigint;
    };

    const distIdStr = distributionId.toString();
    const settlementId = `${projectId}-${chainId}-${distIdStr}-${log.transactionHash}`;

    if (isDistributionSettlementTweeted(settlementId)) return;

    console.log(`[ChainPoller] Distribution auction settled: Distribution ${distIdStr}`);

    const winnerName = await getDisplayNameNoTwitter(winner);

    const { formatDistributionAuctionSettled, formatRipeAmount } = await import('../templates/tweetTemplates.js');
    const ripeAmount = formatRipeAmount(amount);

    const tweetText = formatDistributionAuctionSettled(distIdStr, winnerName, ripeAmount);

    const imageBuffer = await getDistributionImage(chainId);

    const result = await postTweet({
      text: tweetText,
      mediaBuffer: imageBuffer || undefined,
      altText: `Distributions NFT`,
    });

    if (result.success) {
      markDistributionSettlementTweeted(settlementId, result.tweetId);
      console.log(`[ChainPoller] Tweeted distribution settlement: ${settlementId}`);
    } else {
      console.error(`[ChainPoller] Failed to tweet distribution settlement ${settlementId}:`, result.error);
    }

    // Clean up auction tracking
    const auctionKey = `${projectId}-${chainId}-${distIdStr}`;
    activeAuctions.delete(auctionKey);
  } catch (error) {
    console.error(`[ChainPoller] Error processing distribution auction settled event:`, error);
  }
}

/**
 * Process RitualComplete events from Distributor
 */
async function processRitualCompleteEvent(
  log: Log,
  projectId: string,
  chainId: number
): Promise<void> {
  try {
    const decoded = decodeEventLog({
      abi: DISTRIBUTOR_ABI,
      data: log.data,
      topics: log.topics,
    });

    if (decoded.eventName !== 'RitualComplete') return;

    const { ritualNumber, participant, amountReleased } = decoded.args as {
      ritualNumber: bigint;
      participant: Address;
      voidRecipient: Address;
      amountReleased: bigint;
      timestamp: bigint;
      totalDistributionsCompleted: bigint;
    };

    const ritualIdStr = ritualNumber.toString();
    const ritualId = `${projectId}-${chainId}-${ritualIdStr}-${log.transactionHash}`;

    if (isRitualTweeted(ritualId)) return;

    console.log(`[ChainPoller] Ritual complete: Distribution ${ritualIdStr}`);

    const participantName = await getDisplayNameNoTwitter(participant);

    const { formatRitualComplete } = await import('../templates/tweetTemplates.js');
    const tweetText = formatRitualComplete(ritualIdStr, participantName, amountReleased);

    // Invalidate cache since a distribution just completed (new zorb in the grid)
    const imageBuffer = await getDistributionImage(chainId);

    const result = await postTweet({
      text: tweetText,
      mediaBuffer: imageBuffer || undefined,
      altText: `Distributions NFT`,
    });

    if (result.success) {
      markRitualTweeted(ritualId, result.tweetId);
      console.log(`[ChainPoller] Tweeted ritual complete: ${ritualId}`);
    } else {
      console.error(`[ChainPoller] Failed to tweet ritual complete ${ritualId}:`, result.error);
    }
  } catch (error) {
    console.error(`[ChainPoller] Error processing ritual complete event:`, error);
  }
}

/**
 * Process a TokenMinted event from FundingWorksRipe.
 * Each event corresponds to a single supporter card mint.
 */
async function processRipeMintEvent(
  log: Log,
  projectId: string,
  chainId: number
): Promise<void> {
  const project = getProject(projectId);
  if (!project) return;

  try {
    const decoded = decodeEventLog({
      abi: FUNDING_WORKS_RIPE_ABI,
      data: log.data,
      topics: log.topics,
    });

    if (decoded.eventName !== 'TokenMinted') return;

    const { minter, tokenId } = decoded.args as {
      minter: Address;
      tokenId: bigint;
      mintHash: `0x${string}`;
    };

    const tokenIdStr = tokenId.toString();
    const mintId = `${projectId}-${chainId}-${tokenIdStr}`;

    if (isMintTweeted(mintId)) return;

    console.log(`[ChainPoller] Ripe mint detected: token #${tokenIdStr} by ${minter}`);

    const [minterName, ripeState] = await Promise.all([
      getDisplayNameNoTwitter(minter),
      fetchRipeState(chainId, minter),
    ]);

    const { formatRipeMintTweet } = await import('../templates/tweetTemplates.js');
    const tweetText = formatRipeMintTweet(
      1,
      minterName,
      ripeState.secondsRemaining,
      ripeState.totalMinted,
      ripeState.supporterCount,
    );

    const tokenImage = await fetchRipeTokenImage(getRipeContractAddress(), tokenId, chainId);
    let imageBuffer: Buffer | null = null;
    if (tokenImage) {
      try {
        imageBuffer = await createGridComposite([tokenImage], ripeGridOptions(1));
      } catch (err) {
        console.error(`[ChainPoller] Failed to wrap ripe mint image:`, err);
        imageBuffer = tokenImage;
      }
    } else {
      imageBuffer = await fetchImage(RIPE_HERO_IMAGE_URL);
    }
    const altText = imageBuffer
      ? tokenImage
        ? `Funding Works Ripe — token #${tokenIdStr}`
        : 'Founding Patron — Artist owned infrastructure by ripe'
      : undefined;

    const result = await postTweet({
      text: tweetText,
      mediaBuffer: imageBuffer || undefined,
      altText,
    });

    if (result.success) {
      markMintTweeted(mintId, result.tweetId);
      console.log(`[ChainPoller] Tweeted ripe mint: ${mintId}`);
    } else {
      console.error(`[ChainPoller] Failed to tweet ripe mint ${mintId}:`, result.error);
    }
  } catch (error) {
    console.error(`[ChainPoller] Error processing ripe mint event:`, error);
  }
}

/**
 * Process a batch of TokenMinted events from a single tx (mint(quantity)).
 * Posts one tweet covering all the new token IDs.
 */
async function processRipeBatchMintEvent(
  logs: Log[],
  projectId: string,
  chainId: number
): Promise<void> {
  if (logs.length === 0) return;

  try {
    const decoded = logs.map((log) => {
      const d = decodeEventLog({
        abi: FUNDING_WORKS_RIPE_ABI,
        data: log.data,
        topics: log.topics,
      });
      if (d.eventName !== 'TokenMinted') return null;
      const args = d.args as { minter: Address; tokenId: bigint };
      return { tokenId: args.tokenId, minter: args.minter };
    }).filter((d): d is { tokenId: bigint; minter: Address } => d !== null);

    if (decoded.length === 0) return;

    // All TokenMinted events in one tx come from the same minter (msg.sender).
    const minter = decoded[0]!.minter;

    // Drop any tokenIds that were already tweeted (e.g. partial retry).
    const newDecoded = decoded.filter(
      (d) => !isMintTweeted(`${projectId}-${chainId}-${d.tokenId.toString()}`)
    );
    if (newDecoded.length === 0) return;

    // Edge: if only one is genuinely new, fall through to the single-mint
    // formatter so the tweet copy reads naturally.
    if (newDecoded.length === 1) {
      const only = logs.find(
        (l) =>
          (decodeEventLog({ abi: FUNDING_WORKS_RIPE_ABI, data: l.data, topics: l.topics })
            .args as { tokenId: bigint }).tokenId === newDecoded[0]!.tokenId
      );
      if (only) {
        await processRipeMintEvent(only, projectId, chainId);
      }
      return;
    }

    const tokenIds = newDecoded.map((d) => d.tokenId.toString());
    console.log(
      `[ChainPoller] Ripe batch mint detected: ${tokenIds.length} tokens by ${minter} (${tokenIds.join(', ')})`
    );

    const [minterName, ripeState] = await Promise.all([
      getDisplayNameNoTwitter(minter),
      fetchRipeState(chainId, minter),
    ]);

    const { formatRipeMintTweet } = await import('../templates/tweetTemplates.js');
    const tweetText = formatRipeMintTweet(
      tokenIds.length,
      minterName,
      ripeState.secondsRemaining,
      ripeState.totalMinted,
      ripeState.supporterCount,
    );

    const ripeAddress = getRipeContractAddress();
    const fetchedImages = await Promise.all(
      newDecoded.map((d) => fetchRipeTokenImage(ripeAddress, d.tokenId, chainId))
    );
    // Chain logs come in ascending tokenId order; reverse so the highest
    // (newest) token appears first in the grid.
    const validImages = fetchedImages.filter((b): b is Buffer => b !== null).reverse();

    let imageBuffer: Buffer | null = null;
    let usedTokenArt = false;
    if (validImages.length > 0) {
      try {
        imageBuffer = await createGridComposite(validImages, ripeGridOptions(validImages.length));
        usedTokenArt = true;
      } catch (err) {
        console.error(`[ChainPoller] Failed to composite ripe batch grid:`, err);
      }
    }
    if (!imageBuffer) {
      imageBuffer = await fetchImage(RIPE_HERO_IMAGE_URL);
    }
    const altText = imageBuffer
      ? usedTokenArt
        ? `Funding Works Ripe — ${tokenIds.length} new tokens`
        : 'Founding Patron — Artist owned infrastructure by ripe'
      : undefined;

    const result = await postTweet({
      text: tweetText,
      mediaBuffer: imageBuffer || undefined,
      altText,
    });

    if (result.success) {
      for (const tokenId of tokenIds) {
        markMintTweeted(`${projectId}-${chainId}-${tokenId}`, result.tweetId);
      }
      console.log(`[ChainPoller] Tweeted ripe batch mint: ${tokenIds.length} tokens`);
    } else {
      console.error(`[ChainPoller] Failed to tweet ripe batch mint:`, result.error);
    }
  } catch (error) {
    console.error(`[ChainPoller] Error processing ripe batch mint:`, error);
  }
}

/**
 * Process a Reminted event from FundingWorksRipe.
 * A remint creates a new tokenId after a holder burned their slot during
 * the vesting window; we tweet it as a separate event from primary mints.
 */
async function processRipeRemintEvent(
  log: Log,
  projectId: string,
  chainId: number
): Promise<void> {
  const project = getProject(projectId);
  if (!project) return;

  try {
    const decoded = decodeEventLog({
      abi: FUNDING_WORKS_RIPE_ABI,
      data: log.data,
      topics: log.topics,
    });

    if (decoded.eventName !== 'Reminted') return;

    const { minter, tokenId } = decoded.args as {
      minter: Address;
      tokenId: bigint;
      vestedToOwner: bigint;
      mintHash: `0x${string}`;
    };

    const tokenIdStr = tokenId.toString();
    // Use a remint-prefixed dedup key so it can't collide with the primary
    // mint ID for the same tokenId (the contract assigns a fresh tokenId on
    // remint, but the prefix keeps the namespace clean).
    const remintId = `${projectId}-${chainId}-remint-${tokenIdStr}`;

    if (isMintTweeted(remintId)) return;

    console.log(`[ChainPoller] Ripe remint detected: token #${tokenIdStr} by ${minter}`);

    const [minterName, ripeState] = await Promise.all([
      getDisplayNameNoTwitter(minter),
      fetchRipeState(chainId, { newMinter: minter, newRemintTokenId: tokenId }),
    ]);

    const { formatRipeRemintTweet } = await import('../templates/tweetTemplates.js');
    const tweetText = formatRipeRemintTweet(
      minterName,
      ripeState.secondsRemaining,
      ripeState.totalMinted,
      ripeState.supporterCount,
    );

    const tokenImage = await fetchRipeTokenImage(getRipeContractAddress(), tokenId, chainId);
    let imageBuffer: Buffer | null = null;
    if (tokenImage) {
      try {
        imageBuffer = await createGridComposite([tokenImage], ripeGridOptions(1));
      } catch (err) {
        console.error(`[ChainPoller] Failed to wrap ripe remint image:`, err);
        imageBuffer = tokenImage;
      }
    } else {
      imageBuffer = await fetchImage(RIPE_HERO_IMAGE_URL);
    }
    const altText = imageBuffer
      ? tokenImage
        ? `Funding Works Ripe — reminted token #${tokenIdStr}`
        : 'Founding Patron — Artist owned infrastructure by ripe'
      : undefined;

    const result = await postTweet({
      text: tweetText,
      mediaBuffer: imageBuffer || undefined,
      altText,
    });

    if (result.success) {
      markMintTweeted(remintId, result.tweetId);
      console.log(`[ChainPoller] Tweeted ripe remint: ${remintId}`);
    } else {
      console.error(`[ChainPoller] Failed to tweet ripe remint ${remintId}:`, result.error);
    }
  } catch (error) {
    console.error(`[ChainPoller] Error processing ripe remint event:`, error);
  }
}

/**
 * Process a Burned event from FundingWorksRipe.
 * A holder destroys their token outright (separate from Reminted, which
 * burns a slot to claim a new one). The contract refunds them in ETH; the
 * tweet shows the refund amount.
 */
async function processRipeBurnEvent(
  log: Log,
  projectId: string,
  chainId: number
): Promise<void> {
  const project = getProject(projectId);
  if (!project) return;

  try {
    const decoded = decodeEventLog({
      abi: FUNDING_WORKS_RIPE_ABI,
      data: log.data,
      topics: log.topics,
    });

    if (decoded.eventName !== 'Burned') return;

    const { holder, tokenId, refundAmount } = decoded.args as {
      holder: Address;
      tokenId: bigint;
      refundAmount: bigint;
    };

    const tokenIdStr = tokenId.toString();
    const burnId = `${projectId}-${chainId}-burn-${tokenIdStr}`;

    if (isMintTweeted(burnId)) return;

    console.log(`[ChainPoller] Ripe burn detected: token #${tokenIdStr} by ${holder} (refund ${refundAmount} wei)`);

    const [holderName, ripeState] = await Promise.all([
      getDisplayNameNoTwitter(holder),
      fetchRipeState(chainId, { newBurnTokenId: tokenId }),
    ]);

    const { formatRipeBurnTweet } = await import('../templates/tweetTemplates.js');
    const tweetText = formatRipeBurnTweet(
      holderName,
      tokenId,
      refundAmount,
      ripeState.totalMinted,
      ripeState.burnedCount,
      ripeState.remintedCount,
    );

    // tokenURI(tokenId) reverts at HEAD post-burn (ERC721NonexistentToken),
    // so read it from the block BEFORE the burn — the on-chain art still
    // resolves there. log.blockNumber is the burn's mined block.
    const preburnBlock = log.blockNumber !== null ? log.blockNumber - 1n : undefined;
    let tokenImage: Buffer | null = null;
    try {
      tokenImage = await fetchRipeTokenImage(
        getRipeContractAddress(),
        tokenId,
        chainId,
        preburnBlock,
      );
    } catch (err) {
      console.error(`[ChainPoller] Failed to fetch burned token #${tokenIdStr} image at pre-burn block ${preburnBlock}:`, err);
    }

    let imageBuffer: Buffer | null = null;
    if (tokenImage) {
      try {
        imageBuffer = await createGridComposite([tokenImage], ripeGridOptions(1));
      } catch (err) {
        console.error(`[ChainPoller] Failed to wrap ripe burn image:`, err);
        imageBuffer = tokenImage;
      }
    } else {
      // Last-resort fallback. The historical-block read should make this
      // very rare, but keep it so a single bad RPC response doesn't drop
      // the post entirely.
      imageBuffer = await fetchImage(RIPE_HERO_IMAGE_URL);
    }
    const altText = imageBuffer
      ? tokenImage
        ? `Funding Works Ripe — burned token #${tokenIdStr}`
        : 'Founding Patron — Artist owned infrastructure by ripe'
      : undefined;

    const result = await postTweet({
      text: tweetText,
      mediaBuffer: imageBuffer || undefined,
      altText,
    });

    if (result.success) {
      markMintTweeted(burnId, result.tweetId);
      console.log(`[ChainPoller] Tweeted ripe burn: ${burnId}`);
    } else {
      console.error(`[ChainPoller] Failed to tweet ripe burn ${burnId}:`, result.error);
    }
  } catch (error) {
    console.error(`[ChainPoller] Error processing ripe burn event:`, error);
  }
}

/**
 * Read LAYER.totalSupply() at the burn's block, so the tweet reflects supply
 * AFTER the burn rather than racing with subsequent blocks.
 */
async function fetchLayerTotalSupplyAt(
  chainId: number,
  blockNumber: bigint,
): Promise<bigint> {
  const client = getClient(chainId);
  const supply = await client.readContract({
    address: getLayerTokenAddress(),
    abi: LAYER_TOKEN_ABI,
    functionName: 'totalSupply',
    blockNumber,
  });
  return supply as bigint;
}

// Group window: events whose block timestamps are within this many seconds of
// each other are combined into a single tweet. The pending buffer is flushed
// once wall-clock time has moved this far past the latest event in the group,
// so a lone burn posts ~window-seconds late but never splits a quick pair.
const LAYER_BURN_GROUP_WINDOW_SEC = 120;

// Minimum LAYER (whole tokens) below which we skip the burn entirely — too
// small to be worth a tweet. Applies to direct burn `amount` and swap burn
// `layerOut`. Configurable via env so the threshold can be tuned without a
// redeploy.
const LAYER_BURN_MIN_WHOLE = BigInt(
  process.env.LAYER_BURN_MIN_WHOLE || '100000',
);
const LAYER_BURN_MIN_WEI = LAYER_BURN_MIN_WHOLE * 10n ** 18n;

/**
 * Buffer a LayerBurnedDirectly(amount) event for delayed (possibly grouped) post.
 */
async function processLayerDirectBurnEvent(
  log: Log,
  projectId: string,
  chainId: number,
): Promise<void> {
  try {
    const decoded = decodeEventLog({
      abi: LAYER_BURN_ROUTER_ABI,
      data: log.data,
      topics: log.topics,
    });
    if (decoded.eventName !== 'LayerBurnedDirectly') return;

    // Skip pending logs — we only tweet on confirmed events.
    if (log.blockNumber === null || log.transactionHash === null) return;
    const blockNumber: bigint = log.blockNumber;
    const txHash: string = log.transactionHash;

    const { amount } = decoded.args as { amount: bigint };
    const burnId = `${projectId}-${chainId}-${txHash}-${log.logIndex}`;
    if (isBurnTweeted(burnId) || isPendingBurn(burnId)) return;

    if (amount < LAYER_BURN_MIN_WEI) {
      console.log(`[ChainPoller] LAYER direct burn skipped: ${amount} wei < min ${LAYER_BURN_MIN_WHOLE} LAYER (tx ${txHash})`);
      return;
    }

    const blockTimestamp = Number(await getBlockTimestamp(chainId, blockNumber));

    console.log(`[ChainPoller] LAYER direct burn detected: ${amount} wei in tx ${txHash} (block ${blockNumber}, ts=${blockTimestamp})`);

    addPendingBurn({
      projectId,
      chainId,
      burnId,
      kind: 'direct',
      txHash,
      blockNumber: blockNumber.toString(),
      logIndex: log.logIndex ?? 0,
      blockTimestamp,
      detectedAt: new Date().toISOString(),
      amount: amount.toString(),
    });
  } catch (error) {
    console.error(`[ChainPoller] Error processing LAYER direct burn event:`, error);
  }
}

/**
 * Buffer a WethProcessedForLayerBurn(wethIn, layerOut) event for delayed post.
 */
async function processLayerSwapBurnEvent(
  log: Log,
  projectId: string,
  chainId: number,
): Promise<void> {
  try {
    const decoded = decodeEventLog({
      abi: LAYER_BURN_ROUTER_ABI,
      data: log.data,
      topics: log.topics,
    });
    if (decoded.eventName !== 'WethProcessedForLayerBurn') return;

    // Skip pending logs — we only tweet on confirmed events.
    if (log.blockNumber === null || log.transactionHash === null) return;
    const blockNumber: bigint = log.blockNumber;
    const txHash: string = log.transactionHash;

    const { wethIn, layerOut } = decoded.args as { wethIn: bigint; layerOut: bigint };
    const burnId = `${projectId}-${chainId}-${txHash}-${log.logIndex}`;
    if (isBurnTweeted(burnId) || isPendingBurn(burnId)) return;

    if (layerOut < LAYER_BURN_MIN_WEI) {
      console.log(`[ChainPoller] LAYER swap-burn skipped: ${layerOut} wei layerOut < min ${LAYER_BURN_MIN_WHOLE} LAYER (tx ${txHash})`);
      return;
    }

    const blockTimestamp = Number(await getBlockTimestamp(chainId, blockNumber));

    console.log(
      `[ChainPoller] LAYER swap-burn detected: ${wethIn} wethWei → ${layerOut} layerWei in tx ${txHash} (block ${blockNumber}, ts=${blockTimestamp})`,
    );

    addPendingBurn({
      projectId,
      chainId,
      burnId,
      kind: 'swap',
      txHash,
      blockNumber: blockNumber.toString(),
      logIndex: log.logIndex ?? 0,
      blockTimestamp,
      detectedAt: new Date().toISOString(),
      wethIn: wethIn.toString(),
      layerOut: layerOut.toString(),
    });
  } catch (error) {
    console.error(`[ChainPoller] Error processing LAYER swap-burn event:`, error);
  }
}

/**
 * Walk the pending-burn buffer and post any group whose latest event is
 * older than LAYER_BURN_GROUP_WINDOW_SEC (so no further events are likely
 * to join). A "group" is a run of pending burns where each consecutive
 * pair is within the window of each other (chain time). Single events
 * use the existing per-kind formatters; groups of 2+ use the group format.
 */
async function flushReadyBurnGroups(
  projectId: string,
  chainId: number,
): Promise<void> {
  const pending = getPendingBurns(projectId, chainId);
  if (pending.length === 0) return;

  // Form groups: consecutive events within window of each other join.
  const groups: PendingBurn[][] = [];
  let current: PendingBurn[] = [];
  for (const p of pending) {
    if (current.length === 0) {
      current.push(p);
      continue;
    }
    const prev = current[current.length - 1]!;
    if (p.blockTimestamp - prev.blockTimestamp <= LAYER_BURN_GROUP_WINDOW_SEC) {
      current.push(p);
    } else {
      groups.push(current);
      current = [p];
    }
  }
  if (current.length > 0) groups.push(current);

  const nowSec = Math.floor(Date.now() / 1000);

  for (const group of groups) {
    const latestTs = group[group.length - 1]!.blockTimestamp;
    if (nowSec - latestTs < LAYER_BURN_GROUP_WINDOW_SEC) {
      // Group could still grow; wait for next poll.
      continue;
    }

    const latestBlock = BigInt(group[group.length - 1]!.blockNumber);
    let totalSupply: bigint;
    try {
      totalSupply = await fetchLayerTotalSupplyAt(chainId, latestBlock);
    } catch (error) {
      console.error(`[ChainPoller] Failed to read totalSupply at block ${latestBlock}, will retry next poll:`, error);
      continue;
    }

    const {
      formatLayerDirectBurnTweet,
      formatLayerSwapBurnTweet,
      formatLayerBurnGroupTweet,
    } = await import('../templates/tweetTemplates.js');

    let tweetText: string;
    if (group.length === 1) {
      const p = group[0]!;
      tweetText = p.kind === 'direct'
        ? formatLayerDirectBurnTweet(BigInt(p.amount!), totalSupply)
        : formatLayerSwapBurnTweet(BigInt(p.wethIn!), BigInt(p.layerOut!), totalSupply);
    } else {
      const items = group.map((p) =>
        p.kind === 'direct'
          ? { kind: 'direct' as const, amount: BigInt(p.amount!) }
          : { kind: 'swap' as const, wethIn: BigInt(p.wethIn!), layerOut: BigInt(p.layerOut!) },
      );
      tweetText = formatLayerBurnGroupTweet(items, totalSupply);
    }

    console.log(`[ChainPoller] Flushing LAYER burn group of ${group.length} (latestTs=${latestTs}, age=${nowSec - latestTs}s)`);

    const result = await postTweet({ text: tweetText });

    if (result.success) {
      for (const p of group) {
        markBurnTweeted(p.burnId, result.tweetId);
      }
      removePendingBurns(group.map((p) => p.burnId));
      console.log(`[ChainPoller] Tweeted LAYER burn group of ${group.length}`);
    } else {
      console.error(`[ChainPoller] Failed to tweet LAYER burn group:`, result.error);
      // Leave in buffer so next poll retries.
    }
  }
}

/**
 * Poll cycles in flight per (projectId, chainId). Prevents the next setInterval
 * tick from starting a parallel cycle while the previous is still processing —
 * which used to re-detect the same events (because lastProcessedBlock only
 * advances at the end of a cycle) and double-post them.
 */
const pollChainInFlight = new Set<string>();

/**
 * Poll for events on a specific chain
 */
async function pollChain(projectId: string, chainId: number): Promise<void> {
  const inFlightKey = `${projectId}-${chainId}`;
  if (pollChainInFlight.has(inFlightKey)) {
    console.log(`[ChainPoller] Skipping ${inFlightKey} — previous cycle still in progress`);
    return;
  }
  pollChainInFlight.add(inFlightKey);

  const project = getProject(projectId);
  if (!project) {
    console.error(`[ChainPoller] Project not found: ${projectId}`);
    pollChainInFlight.delete(inFlightKey);
    return;
  }

  const contractConfig = project.contracts[chainId];
  if (!contractConfig) {
    console.error(`[ChainPoller] No contract config for chain ${chainId}`);
    pollChainInFlight.delete(inFlightKey);
    return;
  }

  const state = loadState(projectId, chainId);
  const client = getClient(chainId);

  try {
    const currentBlock = await getBlockNumber(chainId);
    const fromBlock = BigInt(state.lastProcessedBlock) + 1n;

    // Don't poll if we're already at the current block
    if (fromBlock > currentBlock) {
      return;
    }

    // Limit blocks per poll to avoid RPC timeouts
    const toBlock = fromBlock + BigInt(MAX_BLOCKS_PER_POLL) > currentBlock
      ? currentBlock
      : fromBlock + BigInt(MAX_BLOCKS_PER_POLL);

    console.log(`[ChainPoller] Polling ${project.name} on chain ${chainId}: blocks ${fromBlock} to ${toBlock}`);

    // Fetch Transfer events (mints)
    if (project.events.trackMints) {
      const transferLogs = await client.getLogs({
        address: contractConfig.address,
        event: {
          type: 'event',
          name: 'Transfer',
          inputs: [
            { name: 'from', type: 'address', indexed: true },
            { name: 'to', type: 'address', indexed: true },
            { name: 'tokenId', type: 'uint256', indexed: true },
          ],
        },
        fromBlock,
        toBlock,
      });

      for (const log of transferLogs) {
        await processTransferEvent(log, projectId, chainId);
      }
    }

    // Fetch AuctionBid events from SpreadAuctionHouse
    if (project.events.trackAuctionBids && project.auction) {
      const auctionHouseAddress = getAuctionHouseAddress(chainId);

      // Skip if no auction house address configured
      if (auctionHouseAddress !== zeroAddress) {
        const bidLogs = await client.getLogs({
          address: auctionHouseAddress,
          event: {
            type: 'event',
            name: 'AuctionBid',
            inputs: [
              { name: 'tokenId', type: 'uint256', indexed: true },
              { name: 'bidder', type: 'address', indexed: true },
              { name: 'amount', type: 'uint256', indexed: false },
              { name: 'extended', type: 'bool', indexed: false },
            ],
          },
          fromBlock,
          toBlock,
        });

        for (const log of bidLogs) {
          await processAuctionBidEvent(log, projectId, chainId);
        }
      }
    }

    // Fetch SpreadClosed events from ValueDiscoveryManager
    // Only for value-discovery project
    if (projectId === 'value-discovery') {
      const managerAddress = getManagerAddress(chainId);

      // Skip if no manager address configured
      if (managerAddress !== zeroAddress) {
        const spreadClosedLogs = await client.getLogs({
          address: managerAddress,
          event: {
            type: 'event',
            name: 'SpreadClosed',
            inputs: [
              { name: 'spread', type: 'uint256', indexed: true },
              { name: 'spreadBps', type: 'uint256', indexed: false },
              { name: 'newMidHue', type: 'uint256', indexed: false },
              { name: 'closer', type: 'address', indexed: true },
            ],
          },
          fromBlock,
          toBlock,
        });

        for (const log of spreadClosedLogs) {
          await processSpreadClosedEvent(log, projectId, chainId);
        }
      }

      // Check for VALUE swaps in Uniswap V4 pools
      let swapDetected = false;
      const poolManagerAddress = getPoolManagerAddress();
      const poolIds = getValuePoolIds();

      try {
        const swapLogs = await client.getLogs({
          address: poolManagerAddress,
          event: UNISWAP_V4_SWAP_ABI[0],
          fromBlock,
          toBlock,
        });

        // Filter for our VALUE pool IDs
        swapDetected = swapLogs.some(
          (log) => log.args.id === poolIds.valueRare || log.args.id === poolIds.valueWeth
        );

        if (swapDetected) {
          console.log(`[ChainPoller] VALUE swap detected in block range ${fromBlock}-${toBlock}`);
        }
      } catch (error) {
        console.error(`[ChainPoller] Error fetching swap events:`, error);
      }

      // Check for spread changes (event-driven: only after swaps, or if threshold hit without swap)
      await checkSpreadChange(chainId, swapDetected);
    }

    // Fetch Distribution Auction events
    if (projectId === 'distributions') {
      const distAuctionAddress = getDistributionAuctionAddress();
      const distributorAddress = getDistributorAddress();

      // AuctionCreated events
      if (project.events.trackAuctionCreated) {
        const createdLogs = await client.getLogs({
          address: distAuctionAddress,
          event: {
            type: 'event',
            name: 'AuctionCreated',
            inputs: [
              { name: 'distributionId', type: 'uint256', indexed: true },
              { name: 'duration', type: 'uint256', indexed: false },
              { name: 'reservePrice', type: 'uint256', indexed: false },
            ],
          },
          fromBlock,
          toBlock,
        });

        for (const log of createdLogs) {
          await processDistAuctionCreatedEvent(log, projectId, chainId);
        }
      }

      // AuctionBid events
      if (project.events.trackAuctionBids) {
        const bidLogs = await client.getLogs({
          address: distAuctionAddress,
          event: {
            type: 'event',
            name: 'AuctionBid',
            inputs: [
              { name: 'distributionId', type: 'uint256', indexed: true },
              { name: 'bidder', type: 'address', indexed: true },
              { name: 'amount', type: 'uint256', indexed: false },
              { name: 'firstBid', type: 'bool', indexed: false },
              { name: 'extended', type: 'bool', indexed: false },
            ],
          },
          fromBlock,
          toBlock,
        });

        for (const log of bidLogs) {
          await processDistAuctionBidEvent(log, projectId, chainId);
        }
      }

      // AuctionSettled events
      const settledLogs = await client.getLogs({
        address: distAuctionAddress,
        event: {
          type: 'event',
          name: 'AuctionSettled',
          inputs: [
            { name: 'distributionId', type: 'uint256', indexed: true },
            { name: 'winner', type: 'address', indexed: true },
            { name: 'amount', type: 'uint256', indexed: false },
          ],
        },
        fromBlock,
        toBlock,
      });

      for (const log of settledLogs) {
        await processDistAuctionSettledEvent(log, projectId, chainId);
      }

      // RitualComplete events from Distributor
      if (project.events.trackRitualComplete) {
        const ritualLogs = await client.getLogs({
          address: distributorAddress,
          event: {
            type: 'event',
            name: 'RitualComplete',
            inputs: [
              { name: 'ritualNumber', type: 'uint256', indexed: true },
              { name: 'participant', type: 'address', indexed: true },
              { name: 'voidRecipient', type: 'address', indexed: true },
              { name: 'amountReleased', type: 'uint256', indexed: false },
              { name: 'timestamp', type: 'uint256', indexed: false },
              { name: 'totalDistributionsCompleted', type: 'uint256', indexed: false },
            ],
          },
          fromBlock,
          toBlock,
        });

        for (const log of ritualLogs) {
          await processRitualCompleteEvent(log, projectId, chainId);
        }
      }
    }

    // Fetch FundingWorksRipe TokenMinted / Reminted events
    if (projectId === 'ripe') {
      const ripeAddress = getRipeContractAddress();

      const mintLogs = await client.getLogs({
        address: ripeAddress,
        event: {
          type: 'event',
          name: 'TokenMinted',
          inputs: [
            { name: 'minter', type: 'address', indexed: true },
            { name: 'tokenId', type: 'uint256', indexed: true },
            { name: 'mintHash', type: 'bytes32', indexed: false },
          ],
        },
        fromBlock,
        toBlock,
      });

      // Group by tx hash so a single mint(quantity) call posts one tweet
      // instead of N. The contract emits one TokenMinted per token.
      const byTx = new Map<string, typeof mintLogs>();
      for (const log of mintLogs) {
        const arr = byTx.get(log.transactionHash) ?? [];
        arr.push(log);
        byTx.set(log.transactionHash, arr);
      }

      for (const group of byTx.values()) {
        if (group.length === 1) {
          await processRipeMintEvent(group[0]!, projectId, chainId);
        } else {
          await processRipeBatchMintEvent(group, projectId, chainId);
        }
      }

      const remintLogs = await client.getLogs({
        address: ripeAddress,
        event: {
          type: 'event',
          name: 'Reminted',
          inputs: [
            { name: 'minter', type: 'address', indexed: true },
            { name: 'tokenId', type: 'uint256', indexed: true },
            { name: 'vestedToOwner', type: 'uint256', indexed: false },
            { name: 'mintHash', type: 'bytes32', indexed: false },
          ],
        },
        fromBlock,
        toBlock,
      });

      for (const log of remintLogs) {
        await processRipeRemintEvent(log, projectId, chainId);
      }

      const burnLogs = await client.getLogs({
        address: ripeAddress,
        event: {
          type: 'event',
          name: 'Burned',
          inputs: [
            { name: 'holder', type: 'address', indexed: true },
            { name: 'tokenId', type: 'uint256', indexed: true },
            { name: 'refundAmount', type: 'uint256', indexed: false },
          ],
        },
        fromBlock,
        toBlock,
      });

      for (const log of burnLogs) {
        await processRipeBurnEvent(log, projectId, chainId);
      }
    }

    // Fetch LAYER BurnRouter events
    if (projectId === 'layer-burns') {
      const burnRouter = getLayerBurnRouterAddress();

      const directBurnLogs = await client.getLogs({
        address: burnRouter,
        event: {
          type: 'event',
          name: 'LayerBurnedDirectly',
          inputs: [
            { name: 'amount', type: 'uint256', indexed: false },
          ],
        },
        fromBlock,
        toBlock,
      });

      for (const log of directBurnLogs) {
        await processLayerDirectBurnEvent(log, projectId, chainId);
      }

      const swapBurnLogs = await client.getLogs({
        address: burnRouter,
        event: {
          type: 'event',
          name: 'WethProcessedForLayerBurn',
          inputs: [
            { name: 'wethIn', type: 'uint256', indexed: false },
            { name: 'layerOut', type: 'uint256', indexed: false },
          ],
        },
        fromBlock,
        toBlock,
      });

      for (const log of swapBurnLogs) {
        await processLayerSwapBurnEvent(log, projectId, chainId);
      }

      // Flush any pending burn groups whose window has fully elapsed. This
      // also catches groups left over from prior polls (or a prior process
      // that crashed between buffering and posting).
      await flushReadyBurnGroups(projectId, chainId);
    }

    // Update state
    state.lastProcessedBlock = toBlock.toString();
    saveState(state);
  } catch (error) {
    console.error(`[ChainPoller] Error polling chain ${chainId}:`, error);
  } finally {
    pollChainInFlight.delete(inFlightKey);
  }
}

/**
 * Poll for events across all chains for a project
 */
async function poll(projectId: string): Promise<void> {
  const project = getProject(projectId);
  if (!project) {
    console.error(`[ChainPoller] Project not found: ${projectId}`);
    return;
  }

  // Poll each chain
  for (const chainId of project.chains) {
    try {
      await pollChain(projectId, chainId);
    } catch (error) {
      console.error(`[ChainPoller] Error polling ${projectId} on chain ${chainId}:`, error);
    }
  }
}

/**
 * Start polling for a project
 */
export function startChainPoller(projectId: string): void {
  if (activePollers.has(projectId)) {
    console.log(`[ChainPoller] Poller already running for ${projectId}`);
    return;
  }

  const project = getProject(projectId);
  if (!project) {
    console.error(`[ChainPoller] Project not found: ${projectId}`);
    return;
  }

  if (!project.useDirectPolling) {
    console.log(`[ChainPoller] Project ${projectId} does not use direct polling`);
    return;
  }

  console.log(`[ChainPoller] Starting poller for ${project.name}`);

  // Run initial poll
  poll(projectId).catch((error) => {
    console.error(`[ChainPoller] Initial poll failed for ${projectId}:`, error);
  });

  // Set up interval
  const timer = setInterval(() => {
    poll(projectId).catch((error) => {
      console.error(`[ChainPoller] Poll failed for ${projectId}:`, error);
    });
  }, POLLING_INTERVAL);

  activePollers.set(projectId, timer);

  // Start timers if not already running
  startReminderTimer();
  startFinalHourTimer();
}

/**
 * Stop polling for a project
 */
export function stopChainPoller(projectId: string): void {
  const timer = activePollers.get(projectId);
  if (timer) {
    clearInterval(timer);
    activePollers.delete(projectId);
    console.log(`[ChainPoller] Stopped poller for ${projectId}`);
  }
}

/**
 * Stop all active pollers
 */
export function stopAllChainPollers(): void {
  for (const [projectId, timer] of activePollers) {
    clearInterval(timer);
    console.log(`[ChainPoller] Stopped poller for ${projectId}`);
  }
  activePollers.clear();
  stopReminderTimer();
  stopFinalHourTimer();
}

/**
 * Get status of chain pollers
 */
export function getChainPollerStats(): Record<string, { lastBlock: string; updatedAt: string }> {
  const stats: Record<string, { lastBlock: string; updatedAt: string }> = {};

  for (const [key, state] of pollerStates) {
    stats[key] = {
      lastBlock: state.lastProcessedBlock,
      updatedAt: state.updatedAt,
    };
  }

  return stats;
}

/**
 * Start all chain pollers for projects that use direct polling.
 *
 * Two env vars control which projects run, useful for splitting work
 * across hosts (e.g. one machine handles 'ripe', another handles the rest):
 *   - DISABLED_PROJECTS: comma-separated project IDs to skip
 *   - ENABLED_PROJECTS:  comma-separated project IDs to allow (when set,
 *                        anything not listed is skipped, even if enabled by
 *                        config). Takes precedence over DISABLED_PROJECTS.
 */
export async function startAllChainPollers(): Promise<void> {
  const { getAllProjects } = await import('../config/projects/index.js');
  const projects = getAllProjects();

  const disabled = new Set(
    (process.env.DISABLED_PROJECTS ?? '')
      .split(',').map((s) => s.trim()).filter(Boolean)
  );
  const enabledRaw = (process.env.ENABLED_PROJECTS ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const enabled = enabledRaw.length > 0 ? new Set(enabledRaw) : null;

  for (const project of projects) {
    if (!project.useDirectPolling) continue;
    if (enabled && !enabled.has(project.id)) {
      console.log(`[ChainPoller] Skipping ${project.id} — not in ENABLED_PROJECTS`);
      continue;
    }
    if (disabled.has(project.id)) {
      console.log(`[ChainPoller] Skipping ${project.id} — listed in DISABLED_PROJECTS`);
      continue;
    }
    startChainPoller(project.id);
  }
}
