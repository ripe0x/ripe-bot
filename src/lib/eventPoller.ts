/**
 * Event Poller
 *
 * Polls Ponder for new events and tweets them.
 * Uses the tweeted log to prevent duplicates.
 */

import { getAllTokens, getRecentTokens, getAllBids, getRecentBids, getAuction, isPonderHealthy, getAllEditions, getAllEditionMints, getAllAuctions, getEdition, getTokenCountByOwner } from './ponderClient.js';
import { isMintTweeted, markMintTweeted, isBidTweeted, markBidTweeted, isEditionTweeted, markEditionTweeted, isEditionMintTweeted, markEditionMintTweeted, isAuctionSettlementTweeted, markAuctionSettlementTweeted, isWindowOpenTweeted, markWindowOpenTweeted, isSaleTweeted, markSaleTweeted, isMachineWindowEndedTweeted, markMachineWindowEndedTweeted, isMachineWindowOpenedTweeted, markMachineWindowOpenedTweeted, getLastMachineWindowState, setLastMachineWindowState, loadLog, getLogStats } from './tweetedLog.js';
import { postTweet } from './twitterClient.js';
import { fetchImage, fetchMintTweetImage } from './imageService.js';
import { getDisplayNameNoTwitter } from './ensResolver.js';
import { formatEditionCreatedTweet, formatExhibitSettledTweet, formatEditionMintTweet, formatBatchMintTweet, formatAuctionSettledTweet, formatWindowOpenTweet, formatSaleTweet, formatMachineWindowEndedTweet, formatMachineWindowOpenedTweet } from '../templates/tweetTemplates.js';
import { getProject } from '../config/projects/index.js';
import { addPendingMint, getReadyBatches, getSingleMintBatches, markBatchProcessed, aggregateMintsByEdition, getUniqueEditions, getBatchStats, isMintProcessed, type PendingMint, type MinterBatch } from './editionMintBatcher.js';
import { createGridComposite } from './gridComposite.js';
import { type Address, parseAbiItem } from 'viem';
import { getClient } from './viemClient.js';
import type { EnrichedEditionCreatedEvent, EnrichedEditionMintEvent, EnrichedMintEvent, EnrichedAuctionSettledEvent, EnrichedSaleEvent, OpenSeaSale, ProjectConfig } from '../types.js';
import type { PonderToken, PonderEdition } from './ponderClient.js';

const POLLING_INTERVAL = parseInt(process.env.POLLING_INTERVAL || '30000', 10); // 30 seconds
const IMAGE_API_URL = process.env.TBAM_IMAGE_API_URL || 'https://tbam-api.fly.dev';
const DISPLAY_BASE_URL = 'https://tbam.ripe.wtf';
const MAX_IMAGE_RETRIES = 10; // After this many failed attempts, post without image
const RECENT_THRESHOLD_SECONDS = parseInt(process.env.RECENT_THRESHOLD_SECONDS || '900', 10); // 15 minutes default
const BACKLOG_PER_POLL = parseInt(process.env.BACKLOG_PER_POLL || '1', 10); // Max backlog items per poll
const MAX_TWEETS_PER_POLL = parseInt(process.env.MAX_TWEETS_PER_POLL || '5', 10); // Limit tweets per poll to avoid spam detection
const MIN_TWEET_DELAY_MS = 30000; // Minimum 30s between tweets
const MAX_TWEET_DELAY_MS = 90000; // Maximum 90s between tweets

// OpenSea API config
const OPENSEA_API_BASE = 'https://api.opensea.io/api/v2';
const OPENSEA_API_KEY = process.env.OPENSEA_API_KEY || '';
const TBAM_COLLECTION_SLUG = process.env.TBAM_COLLECTION_SLUG || 'to-be-a-machine';
const CHAIN_ID = parseInt(process.env.PONDER_CHAIN_ID || '1', 10);

// Track last sales fetch timestamp
// Use a 2-hour lookback to account for OpenSea API indexing delays
const SALES_LOOKBACK_SECONDS = 7200; // 2 hours
let lastSalesTimestamp = Math.floor(Date.now() / 1000) - SALES_LOOKBACK_SECONDS;

let isPolling = false;
let pollTimer: NodeJS.Timeout | null = null;
let lastPollTime = 0;
let tweetCountThisPoll = 0; // Track tweets per poll to limit rate

// Track image fetch retry counts per event (cleared on successful tweet)
const imageRetryCount = new Map<string, number>();

/**
 * Get a random delay between tweets to avoid spam detection patterns
 */
function getRandomTweetDelay(): number {
  return Math.floor(Math.random() * (MAX_TWEET_DELAY_MS - MIN_TWEET_DELAY_MS)) + MIN_TWEET_DELAY_MS;
}

/**
 * Check if we've hit the tweet limit for this poll cycle
 */
function canTweetThisPoll(): boolean {
  return tweetCountThisPoll < MAX_TWEETS_PER_POLL;
}

/**
 * Increment tweet count for this poll
 */
function incrementTweetCount(): void {
  tweetCountThisPoll++;
}

/**
 * Get retry count for an event, incrementing it
 */
function getAndIncrementRetryCount(eventId: string): number {
  const count = imageRetryCount.get(eventId) || 0;
  imageRetryCount.set(eventId, count + 1);
  return count;
}

/**
 * Clear retry count for an event (after successful tweet)
 */
function clearRetryCount(eventId: string): void {
  imageRetryCount.delete(eventId);
}

/**
 * Format ETH amount - removes trailing zeros
 * 1.00 -> "1 ETH", 0.50 -> "0.5 ETH"
 */
function formatEth(wei: string): string {
  const eth = Number(wei) / 1e18;
  let decimals = 4;
  if (eth >= 1) decimals = 2;
  else if (eth >= 0.01) decimals = 3;

  const formatted = eth.toFixed(decimals).replace(/\.?0+$/, '');
  return `${formatted} ETH`;
}

/**
 * Format time remaining
 */
function formatTimeRemaining(endTime: number): string {
  const now = Math.floor(Date.now() / 1000);
  const remaining = endTime - now;

  if (remaining <= 0) return 'ended';
  if (remaining < 60) return `${remaining}s`;
  if (remaining < 3600) return `${Math.floor(remaining / 60)}m`;
  if (remaining < 86400) return `${Math.floor(remaining / 3600)}h ${Math.floor((remaining % 3600) / 60)}m`;
  return `${Math.floor(remaining / 86400)}d`;
}

/**
 * Build tweet text for a mint
 */
export async function buildMintTweet(tokenId: string, owner: string): Promise<string> {
  const displayName = await getDisplayNameNoTwitter(owner as Address);
  const url = `${DISPLAY_BASE_URL}/machines/${tokenId}`;

  return `To Be A Machine #${tokenId} minted by ${displayName}\n\n${url}`;
}

/**
 * Build tweet text for a bid
 */
export async function buildBidTweet(
  tokenId: string,
  bidder: string,
  amount: string,
  endTime: number | null,
  firstBid: boolean
): Promise<string> {
  const displayName = await getDisplayNameNoTwitter(bidder as Address);
  const ethAmount = formatEth(amount);
  const url = `${DISPLAY_BASE_URL}/auction`;

  let text = firstBid
    ? `First bid on To Be A Machine #${tokenId}!\n\n`
    : `New bid on To Be A Machine #${tokenId}\n\n`;

  text += `${ethAmount} by ${displayName}`;

  if (endTime) {
    const remaining = formatTimeRemaining(endTime);
    if (remaining !== 'ended') {
      text += `\n${remaining} remaining`;
    }
  }

  text += `\n\n${url}`;

  return text;
}

/**
 * Process a mint event
 */
async function processMint(tokenId: string, owner: string): Promise<boolean> {
  if (!canTweetThisPoll()) {
    console.log(`[EventPoller] Skipping mint #${tokenId} - reached tweet limit for this poll`);
    return false;
  }

  const eventId = `mint:${tokenId}`;
  try {
    console.log(`[EventPoller] Processing mint #${tokenId}`);

    // Build tweet
    const text = await buildMintTweet(tokenId, owner);

    // Fetch animated GIF thumbnail (falls back to static PNG)
    const project = getProject('tbam')!;
    const imageBuffer = await fetchMintTweetImage(project, tokenId);

    // Track retry count for image fetches
    const retryCount = getAndIncrementRetryCount(eventId);

    // If no image and under retry limit, wait for next poll
    if (!imageBuffer && retryCount < MAX_IMAGE_RETRIES) {
      console.log(`[EventPoller] No image for mint #${tokenId}, retry ${retryCount + 1}/${MAX_IMAGE_RETRIES}`);
      return false;
    }

    // Log if posting without image after max retries
    if (!imageBuffer) {
      console.warn(`[EventPoller] Posting mint #${tokenId} without image after ${MAX_IMAGE_RETRIES} failed attempts`);
    }

    // Post tweet (with or without image)
    const result = await postTweet({
      text,
      mediaBuffer: imageBuffer || undefined,
      altText: imageBuffer ? `To Be A Machine #${tokenId} - animated artwork` : undefined,
    });

    if (result.success && !result.dryRun) {
      markMintTweeted(tokenId, result.tweetId);
      clearRetryCount(eventId);
      incrementTweetCount();
      console.log(`[EventPoller] Tweeted mint #${tokenId} (tweet: ${result.tweetId})`);
      return true;
    } else if (result.dryRun) {
      console.log(`[EventPoller] Dry run - not marking mint #${tokenId} as tweeted`);
      return false;
    } else {
      console.error(`[EventPoller] Failed to tweet mint #${tokenId}:`, result.error);
      return false;
    }
  } catch (error) {
    console.error(`[EventPoller] Error processing mint #${tokenId}:`, error);
    return false;
  }
}

/**
 * Process a batch of mints from the same transaction
 */
async function processBatchMint(tokens: PonderToken[]): Promise<boolean> {
  if (tokens.length === 0) return false;

  // If only 1 token, use single mint flow
  if (tokens.length === 1) {
    return processMint(tokens[0]!.id, tokens[0]!.owner);
  }

  if (!canTweetThisPoll()) {
    console.log(`[EventPoller] Skipping batch mint - reached tweet limit for this poll`);
    return false;
  }

  const tokenIds = tokens.map(t => t.id);
  const eventId = `batch-mint:${tokens[0]!.mintTxHash}`;

  try {
    console.log(`[EventPoller] Processing batch mint: tokens ${tokenIds.join(', ')} from tx ${tokens[0]!.mintTxHash}`);

    // Get project config
    const project = getProject('tbam');
    if (!project) {
      console.error('[EventPoller] TBAM project config not found');
      return false;
    }

    // Resolve display name for the minter (all tokens in batch have same owner)
    const owner = tokens[0]!.owner;
    const displayName = await getDisplayNameNoTwitter(owner as Address);

    // Build enriched events for the batch template
    const enrichedEvents: EnrichedMintEvent[] = tokens.map(token => ({
      type: 'mint' as const,
      projectId: 'tbam',
      chainId: project.chains[0] ?? 1,
      tokenId: token.id,
      timestamp: parseInt(token.mintTimestamp, 10),
      transactionHash: token.mintTxHash,
      blockNumber: BigInt(token.mintBlock),
      minter: owner as Address,
      to: owner as Address,
      minterResolved: {
        address: owner as Address,
        displayName,
      },
      toResolved: {
        address: owner as Address,
        displayName,
      },
      tokenUrl: `${DISPLAY_BASE_URL}/machines/${token.id}`,
    }));

    // Build batch tweet
    const text = formatBatchMintTweet(enrichedEvents, project);

    // Fetch thumbnails for up to 4 tokens (Twitter's image limit)
    // Use animated GIF with PNG fallback for each
    const maxImages = Math.min(tokens.length, 4);
    const imagePromises = tokens.slice(0, maxImages).map(async (token) => {
      return fetchMintTweetImage(project, token.id);
    });

    const imageResults = await Promise.all(imagePromises);
    const imageBuffers = imageResults.filter((buf): buf is Buffer => buf !== null);

    // Track retry count for image fetches
    const retryCount = getAndIncrementRetryCount(eventId);

    // If no images and under retry limit, wait for next poll
    if (imageBuffers.length === 0 && retryCount < MAX_IMAGE_RETRIES) {
      console.log(`[EventPoller] No images for batch mint, retry ${retryCount + 1}/${MAX_IMAGE_RETRIES}`);
      return false;
    }

    // Log if posting without images after max retries
    if (imageBuffers.length === 0) {
      console.warn(`[EventPoller] Posting batch mint without images after ${MAX_IMAGE_RETRIES} failed attempts`);
    } else {
      console.log(`[EventPoller] Fetched ${imageBuffers.length}/${maxImages} images for batch mint`);
    }

    // Build alt texts for each image
    const altTexts = tokens.slice(0, imageBuffers.length).map(
      (token) => `To Be A Machine #${token.id}`
    );

    // Post tweet with multiple images
    const result = await postTweet({
      text,
      mediaBuffers: imageBuffers.length > 0 ? imageBuffers : undefined,
      altTexts: imageBuffers.length > 0 ? altTexts : undefined,
    });

    if (result.success && !result.dryRun) {
      // Mark all tokens in batch as tweeted (all share the same tweet ID)
      for (const token of tokens) {
        markMintTweeted(token.id, result.tweetId);
      }
      clearRetryCount(eventId);
      incrementTweetCount();
      console.log(`[EventPoller] Tweeted batch mint: ${tokenIds.join(', ')} (tweet: ${result.tweetId})`);
      return true;
    } else if (result.dryRun) {
      console.log(`[EventPoller] Dry run - not marking batch mint as tweeted`);
      return false;
    } else {
      console.error(`[EventPoller] Failed to tweet batch mint:`, result.error);
      return false;
    }
  } catch (error) {
    console.error(`[EventPoller] Error processing batch mint:`, error);
    return false;
  }
}

/**
 * Process a bid event
 */
async function processBid(
  bidId: string,
  tokenId: string,
  bidder: string,
  amount: string,
  firstBid: boolean,
  auctionId: string,
  calibrationSeed: string | null
): Promise<boolean> {
  if (!canTweetThisPoll()) {
    console.log(`[EventPoller] Skipping bid ${bidId} - reached tweet limit for this poll`);
    return false;
  }

  const eventId = `bid:${bidId}`;
  try {
    console.log(`[EventPoller] Processing bid ${bidId}`);

    // Get auction end time
    const auction = await getAuction(auctionId);
    const endTime = auction?.endTime ? parseInt(auction.endTime, 10) : null;

    // Build tweet
    const text = await buildBidTweet(tokenId, bidder, amount, endTime, firstBid);

    // Fetch calibration image with the specific calibration seed from this bid
    // This ensures we get the exact image for this bid, not a cached version from another bid
    const imageUrl = calibrationSeed
      ? `${IMAGE_API_URL}/api/calibration?seed=${calibrationSeed}`
      : `${IMAGE_API_URL}/api/token/${tokenId}`;
    console.log(`[EventPoller] Fetching bid image: ${imageUrl.slice(0, 80)}...`);
    const imageBuffer = await fetchImage(imageUrl);

    // Track retry count for image fetches
    const retryCount = getAndIncrementRetryCount(eventId);

    // If no image and under retry limit, wait for next poll
    if (!imageBuffer && retryCount < MAX_IMAGE_RETRIES) {
      console.log(`[EventPoller] No image for bid ${bidId}, retry ${retryCount + 1}/${MAX_IMAGE_RETRIES}`);
      return false;
    }

    // Log if posting without image after max retries
    if (!imageBuffer) {
      console.warn(`[EventPoller] Posting bid ${bidId} without image after ${MAX_IMAGE_RETRIES} failed attempts`);
    }

    // Post tweet (with or without image)
    const result = await postTweet({
      text,
      mediaBuffer: imageBuffer || undefined,
      altText: imageBuffer ? `To Be A Machine #${tokenId} auction bid` : undefined,
    });

    if (result.success && !result.dryRun) {
      markBidTweeted(bidId, result.tweetId);
      clearRetryCount(eventId);
      incrementTweetCount();
      console.log(`[EventPoller] Tweeted bid ${bidId} (tweet: ${result.tweetId})`);
      return true;
    } else if (result.dryRun) {
      console.log(`[EventPoller] Dry run - not marking bid ${bidId} as tweeted`);
      return false;
    } else {
      console.error(`[EventPoller] Failed to tweet bid ${bidId}:`, result.error);
      return false;
    }
  } catch (error) {
    console.error(`[EventPoller] Error processing bid ${bidId}:`, error);
    return false;
  }
}

/**
 * Process an auction settlement event
 */
async function processAuctionSettlement(
  auctionId: string,
  tokenId: string,
  winner: string,
  amount: string
): Promise<boolean> {
  if (!canTweetThisPoll()) {
    console.log(`[EventPoller] Skipping auction settlement ${auctionId} - reached tweet limit for this poll`);
    return false;
  }

  const eventId = `auctionSettlement:${auctionId}`;
  try {
    console.log(`[EventPoller] Processing auction settlement ${auctionId}`);

    // Get project config
    const project = getProject('tbam');
    if (!project) {
      console.error('[EventPoller] TBAM project config not found');
      return false;
    }

    // Resolve winner display name
    const displayName = await getDisplayNameNoTwitter(winner as Address);

    // Format amount
    const eth = Number(amount) / 1e18;
    const formattedAmount = eth >= 1 ? eth.toFixed(2) : eth >= 0.01 ? eth.toFixed(3) : eth.toFixed(4);

    // Build enriched event
    const enrichedEvent: EnrichedAuctionSettledEvent = {
      type: 'auction_settled',
      projectId: 'tbam',
      chainId: project.chains[0] ?? 1,
      tokenId,
      auctionId,
      winner: winner as Address,
      amount: BigInt(amount),
      timestamp: Math.floor(Date.now() / 1000),
      transactionHash: '0x',
      blockNumber: 0n,
      winnerResolved: {
        address: winner as Address,
        displayName,
      },
      tokenUrl: `${DISPLAY_BASE_URL}/machines/${tokenId}`,
      formattedAmount,
    };

    // Build tweet
    const text = formatAuctionSettledTweet(enrichedEvent, project);

    // Fetch image - use the token endpoint for the settled token
    const imageUrl = `${IMAGE_API_URL}/api/token/${tokenId}`;
    const imageBuffer = await fetchImage(imageUrl);

    // Track retry count
    const retryCount = getAndIncrementRetryCount(eventId);

    // If no image and under retry limit, wait for next poll
    if (!imageBuffer && retryCount < MAX_IMAGE_RETRIES) {
      console.log(`[EventPoller] No image for auction settlement ${auctionId}, retry ${retryCount + 1}/${MAX_IMAGE_RETRIES}`);
      return false;
    }

    // Post tweet
    const result = await postTweet({
      text,
      mediaBuffer: imageBuffer || undefined,
      altText: imageBuffer ? `To Be A Machine #${tokenId} - auction winner` : undefined,
    });

    if (result.success && !result.dryRun) {
      markAuctionSettlementTweeted(auctionId, result.tweetId);
      clearRetryCount(eventId);
      incrementTweetCount();
      console.log(`[EventPoller] Tweeted auction settlement ${auctionId} (tweet: ${result.tweetId})`);
      return true;
    } else if (result.dryRun) {
      console.log(`[EventPoller] Dry run - not marking auction settlement ${auctionId} as tweeted`);
      return false;
    } else {
      console.error(`[EventPoller] Failed to tweet auction settlement ${auctionId}:`, result.error);
      return false;
    }
  } catch (error) {
    console.error(`[EventPoller] Error processing auction settlement ${auctionId}:`, error);
    return false;
  }
}

/**
 * Process an edition created event
 */
async function processEdition(editionId: string, printer: string): Promise<boolean> {
  if (!canTweetThisPoll()) {
    console.log(`[EventPoller] Skipping edition #${editionId} - reached tweet limit for this poll`);
    return false;
  }

  const eventId = `edition:${editionId}`;
  const debugPrefix = `[DEBUG:edition:${editionId}]`;
  try {
    console.log(`[EventPoller] Processing edition #${editionId}`);
    console.log(`${debugPrefix} START - printer: ${printer}`);

    // Get project config and resolve display name
    const project = getProject('tbam');
    if (!project) {
      console.error('[EventPoller] TBAM project config not found');
      console.log(`${debugPrefix} FAILED - no project config`);
      return false;
    }
    console.log(`${debugPrefix} Got project config`);

    // Check if this is an exhibit settlement (printer is the exhibition contract)
    const exhibitionConfig = project.exhibition;
    const isExhibitSettlement = exhibitionConfig &&
      printer.toLowerCase() === exhibitionConfig.address.toLowerCase();

    let text: string;

    if (isExhibitSettlement) {
      // Exhibit settlement: resolve actual settler from exhibition contract's Settled event
      console.log(`${debugPrefix} Exhibit settlement detected - looking up actual settler`);
      let settlerAddress: Address = printer as Address;

      try {
        // Get edition data for startBlock
        const edition = await getEdition(editionId);
        if (edition?.startBlock) {
          const chainId = project.chains[0] ?? 1;
          const client = getClient(chainId);
          const blockNumber = BigInt(edition.startBlock);

          const logs = await client.getLogs({
            address: exhibitionConfig.address,
            event: parseAbiItem('event Settled(uint256 indexed tokenId, address indexed settler, uint256 blockNumber, uint256 nodeId)'),
            args: { tokenId: BigInt(editionId) },
            fromBlock: blockNumber,
            toBlock: blockNumber,
          });

          if (logs.length > 0 && logs[0]!.args.settler) {
            settlerAddress = logs[0]!.args.settler;
            console.log(`${debugPrefix} Found actual settler: ${settlerAddress}`);
          } else {
            console.warn(`${debugPrefix} No Settled event found at block ${blockNumber}, using printer address`);
          }
        }
      } catch (err) {
        console.error(`${debugPrefix} Error looking up exhibit settler:`, err);
      }

      const settlerDisplayName = await getDisplayNameNoTwitter(settlerAddress);
      console.log(`${debugPrefix} Resolved settler display name: ${settlerDisplayName}`);

      const editionUrl = `${DISPLAY_BASE_URL}/editions/${editionId}`;
      text = formatExhibitSettledTweet(editionId, settlerDisplayName, editionUrl, project);
    } else {
      // Regular settlement
      const displayName = await getDisplayNameNoTwitter(printer as Address);
      console.log(`${debugPrefix} Resolved display name: ${displayName}`);

      const enrichedEvent: EnrichedEditionCreatedEvent = {
        type: 'edition_created',
        projectId: 'tbam',
        chainId: project.chains[0] ?? 1,
        tokenId: editionId,
        editionId,
        printer: printer as Address,
        duration: 86400, // 24 hours
        timestamp: Math.floor(Date.now() / 1000),
        transactionHash: '0x',
        blockNumber: 0n,
        printerResolved: {
          address: printer as Address,
          displayName,
        },
        editionUrl: `${DISPLAY_BASE_URL}/editions/${editionId}`,
        formattedDuration: '24 hours',
      };

      text = formatEditionCreatedTweet(enrichedEvent, project);
    }
    console.log(`${debugPrefix} Built tweet text (${text.length} chars): "${text.replace(/\n/g, '\\n')}"`);

    // Fetch BOTH images in parallel:
    // 1. Locked token image (static PNG)
    // 2. Edition grid image (noWait: true - don't block if still rendering)
    console.log(`${debugPrefix} Fetching images...`);
    const [lockedTokenBuffer, editionGridBuffer] = await Promise.all([
      fetchImage(`${IMAGE_API_URL}/api/token/${editionId}`),
      fetchImage(`${IMAGE_API_URL}/api/token/edition/${editionId}`, { noWait: true }),
    ]);
    console.log(`${debugPrefix} Image fetch complete - token: ${lockedTokenBuffer?.length ?? 0} bytes, grid: ${editionGridBuffer?.length ?? 0} bytes`);

    // Build media arrays (only include successfully fetched images)
    const mediaBuffers: Buffer[] = [];
    const altTexts: string[] = [];

    if (lockedTokenBuffer) {
      mediaBuffers.push(lockedTokenBuffer);
      altTexts.push(`To Be A Machine #${editionId} - locked artwork`);
    }
    if (editionGridBuffer) {
      mediaBuffers.push(editionGridBuffer);
      altTexts.push(`To Be A Machine #${editionId} - edition grid`);
    }

    // Track retry count for image fetches
    const retryCount = getAndIncrementRetryCount(eventId);

    // Edition grids can take up to 20 minutes to render.
    // If we have the token image but not the grid, defer and try again next poll.
    // This doesn't block other tweets - we just skip this edition for now.
    const MAX_GRID_RETRIES = 40; // 40 * 30s poll interval = 20 minutes
    if (lockedTokenBuffer && !editionGridBuffer && retryCount < MAX_GRID_RETRIES) {
      console.log(`[EventPoller] Edition #${editionId} grid still rendering, deferring (attempt ${retryCount + 1}/${MAX_GRID_RETRIES})`);
      console.log(`${debugPrefix} DEFERRED - grid not ready (attempt ${retryCount + 1})`);
      return false;
    }

    // If no images at all and under retry limit, wait for next poll
    if (mediaBuffers.length === 0 && retryCount < MAX_IMAGE_RETRIES) {
      console.log(`[EventPoller] No images for edition #${editionId}, retry ${retryCount + 1}/${MAX_IMAGE_RETRIES}`);
      console.log(`${debugPrefix} DEFERRED - waiting for images (retry ${retryCount + 1})`);
      return false;
    }

    // Log if posting without grid after max retries
    if (lockedTokenBuffer && !editionGridBuffer) {
      console.warn(`[EventPoller] Posting edition #${editionId} without grid after ${MAX_GRID_RETRIES} attempts`);
    }

    // Log if posting without any images after max retries
    if (mediaBuffers.length === 0) {
      console.warn(`[EventPoller] Posting edition #${editionId} without images after ${MAX_IMAGE_RETRIES} failed attempts`);
    }

    // Post tweet with multiple images
    console.log(`${debugPrefix} Calling postTweet with ${mediaBuffers.length} images...`);
    const result = await postTweet({
      text,
      mediaBuffers: mediaBuffers.length > 0 ? mediaBuffers : undefined,
      altTexts: altTexts.length > 0 ? altTexts : undefined,
    });
    console.log(`${debugPrefix} postTweet returned: success=${result.success}, dryRun=${result.dryRun}, tweetId=${result.tweetId}, error=${result.error}`);

    if (result.success && !result.dryRun) {
      markEditionTweeted(editionId, result.tweetId);
      clearRetryCount(eventId);
      incrementTweetCount();
      console.log(`[EventPoller] Tweeted edition #${editionId} with ${mediaBuffers.length} images`);
      console.log(`${debugPrefix} SUCCESS - tweet ID: ${result.tweetId}`);
      return true;
    } else if (result.dryRun) {
      console.log(`[EventPoller] Dry run - not marking edition #${editionId} as tweeted`);
      console.log(`${debugPrefix} DRY RUN - not marking as tweeted`);
      return false;
    } else {
      console.error(`[EventPoller] Failed to tweet edition #${editionId}:`, result.error);
      console.log(`${debugPrefix} FAILED - error: ${result.error}`);
      return false;
    }
  } catch (error) {
    console.error(`[EventPoller] Error processing edition #${editionId}:`, error);
    console.log(`${debugPrefix} EXCEPTION:`, error);
    return false;
  }
}

/**
 * Process a window open event (queued mint window becomes active)
 */
async function processWindowOpen(editionId: string, printer: string, startTimestamp: number, openUntil: number): Promise<boolean> {
  if (!canTweetThisPoll()) {
    console.log(`[EventPoller] Skipping window open #${editionId} - reached tweet limit for this poll`);
    return false;
  }

  const eventId = `windowOpen:${editionId}`;
  try {
    console.log(`[EventPoller] Processing window open for edition #${editionId}`);

    // Get project config
    const project = getProject('tbam');
    if (!project) {
      console.error('[EventPoller] TBAM project config not found');
      return false;
    }

    const displayName = await getDisplayNameNoTwitter(printer as Address);
    const editionUrl = `${DISPLAY_BASE_URL}/editions/${editionId}`;
    const durationSeconds = openUntil - startTimestamp;

    // Build tweet using template
    const text = formatWindowOpenTweet(editionId, displayName, editionUrl, durationSeconds, project);

    // Fetch locked token image
    const imageBuffer = await fetchImage(`${IMAGE_API_URL}/api/token/${editionId}`);

    // Track retry count for image fetches
    const retryCount = getAndIncrementRetryCount(eventId);

    // If no image and under retry limit, wait for next poll
    if (!imageBuffer && retryCount < MAX_IMAGE_RETRIES) {
      console.log(`[EventPoller] No image for window open ${editionId}, retry ${retryCount + 1}/${MAX_IMAGE_RETRIES}`);
      return false;
    }

    // Post tweet
    const result = await postTweet({
      text,
      mediaBuffer: imageBuffer || undefined,
      altText: imageBuffer ? `To Be A Machine #${editionId} - mint window now open` : undefined,
    });

    if (result.success && !result.dryRun) {
      markWindowOpenTweeted(editionId, result.tweetId);
      clearRetryCount(eventId);
      incrementTweetCount();
      console.log(`[EventPoller] Tweeted window open for edition #${editionId} (tweet: ${result.tweetId})`);
      return true;
    } else if (result.dryRun) {
      console.log(`[EventPoller] Dry run - not marking window open #${editionId} as tweeted`);
      return false;
    } else {
      console.error(`[EventPoller] Failed to tweet window open #${editionId}:`, result.error);
      return false;
    }
  } catch (error) {
    console.error(`[EventPoller] Error processing window open #${editionId}:`, error);
    return false;
  }
}

/**
 * Process an edition mint event
 */
async function processEditionMint(
  mintId: string,
  editionId: string,
  minter: string,
  amount: string
): Promise<boolean> {
  if (!canTweetThisPoll()) {
    console.log(`[EventPoller] Skipping edition mint ${mintId} - reached tweet limit for this poll`);
    return false;
  }

  const eventId = `editionMint:${mintId}`;
  try {
    console.log(`[EventPoller] Processing edition mint ${mintId}`);

    // Get project config
    const project = getProject('tbam');
    if (!project) {
      console.error('[EventPoller] TBAM project config not found');
      return false;
    }

    // Fetch edition to get printer (creator) address and mint window end time
    const edition = await getEdition(editionId);
    if (!edition) {
      console.error(`[EventPoller] Edition ${editionId} not found`);
      return false;
    }

    // Resolve display names for minter (with Twitter) and printer (NO Twitter - just ENS/addr)
    const [minterDisplayName, printerDisplayName] = await Promise.all([
      getDisplayNameNoTwitter(minter as Address),
      getDisplayNameNoTwitter(edition.printer as Address),
    ]);

    // Calculate time remaining in mint window
    const openUntil = parseInt(edition.openUntil, 10);
    const now = Math.floor(Date.now() / 1000);
    const secondsRemaining = openUntil - now;
    let timeRemainingStr = '';
    if (secondsRemaining > 0) {
      if (secondsRemaining < 60) {
        timeRemainingStr = `${secondsRemaining}s left to mint`;
      } else if (secondsRemaining < 3600) {
        timeRemainingStr = `${Math.floor(secondsRemaining / 60)}m left to mint`;
      } else if (secondsRemaining < 86400) {
        const hours = Math.floor(secondsRemaining / 3600);
        const mins = Math.floor((secondsRemaining % 3600) / 60);
        timeRemainingStr = mins > 0 ? `${hours}h ${mins}m left to mint` : `${hours}h left to mint`;
      } else {
        const days = Math.floor(secondsRemaining / 86400);
        const hours = Math.floor((secondsRemaining % 86400) / 3600);
        timeRemainingStr = hours > 0 ? `${days}d ${hours}h left to mint` : `${days}d left to mint`;
      }
    }

    // Build tweet text directly (not using template to customize printer display)
    const amountNum = parseInt(amount, 10);
    const plural = amountNum > 1 ? 's' : '';
    const editionUrl = `${DISPLAY_BASE_URL}/editions/${editionId}`;
    let text = `${minterDisplayName} minted ${amountNum} edition${plural} of TBAM ${editionId}`;
    text += `\nby ${printerDisplayName}`;
    if (timeRemainingStr) {
      text += `\n\n${timeRemainingStr}`;
    }
    text += `\n\n${editionUrl}`;

    // Fetch image (edition grid)
    const imageUrl = `${IMAGE_API_URL}/api/token/edition/${editionId}`;
    const imageBuffer = await fetchImage(imageUrl);

    // Track retry count for image fetches
    const retryCount = getAndIncrementRetryCount(eventId);

    // If no image and under retry limit, wait for next poll
    if (!imageBuffer && retryCount < MAX_IMAGE_RETRIES) {
      console.log(`[EventPoller] No image for edition mint ${mintId}, retry ${retryCount + 1}/${MAX_IMAGE_RETRIES}`);
      return false;
    }

    // Log if posting without image after max retries
    if (!imageBuffer) {
      console.warn(`[EventPoller] Posting edition mint ${mintId} without image after ${MAX_IMAGE_RETRIES} failed attempts`);
    }

    // Log tweet text for debugging
    console.log(`[EventPoller] Edition mint tweet text: "${text.replace(/\n/g, '\\n')}"`);

    // Post tweet (with or without image)
    const result = await postTweet({
      text,
      mediaBuffer: imageBuffer || undefined,
      altText: imageBuffer ? `To Be A Machine #${editionId} edition mint` : undefined,
    });

    if (result.success && !result.dryRun) {
      markEditionMintTweeted(mintId, result.tweetId);
      clearRetryCount(eventId);
      incrementTweetCount();
      console.log(`[EventPoller] Tweeted edition mint ${mintId} (tweet: ${result.tweetId})`);
      return true;
    } else if (result.dryRun) {
      console.log(`[EventPoller] Dry run - not marking edition mint ${mintId} as tweeted`);
      return false;
    } else {
      console.error(`[EventPoller] Failed to tweet edition mint ${mintId}:`, result.error);
      return false;
    }
  } catch (error) {
    console.error(`[EventPoller] Error processing edition mint ${mintId}:`, error);
    return false;
  }
}

/**
 * Process a batched edition mint (multiple editions minted by same collector)
 * Creates a grid image showing all editions they collected
 */
async function processBatchedEditionMint(batch: MinterBatch): Promise<boolean> {
  if (!canTweetThisPoll()) {
    console.log(`[EventPoller] Skipping batched edition mint for ${batch.minter} - reached tweet limit for this poll`);
    return false;
  }

  const uniqueEditions = getUniqueEditions(batch.mints);
  const byEdition = aggregateMintsByEdition(batch.mints);
  const eventId = `batchEditionMint:${batch.minter}:${batch.mints.map(m => m.mintId).join(',')}`;

  try {
    console.log(`[EventPoller] Processing batched edition mint: ${batch.minter} collected ${uniqueEditions.length} different editions`);

    // Resolve display name for minter
    const minterDisplayName = await getDisplayNameNoTwitter(batch.minter as Address);

    // Build tweet text with quantities
    // Format: "vitalik.eth collected 6 editions:\n• 3x TBAM 1\n• 2x TBAM 3\n• 1x TBAM 5"
    const totalEditions = Array.from(byEdition.values()).reduce((sum, n) => sum + n, 0);
    let text = `${minterDisplayName} collected ${totalEditions} edition${totalEditions > 1 ? 's' : ''}:\n`;

    const editionLines: string[] = [];
    for (const editionId of uniqueEditions) {
      const amount = byEdition.get(editionId) || 0;
      editionLines.push(`• ${amount}x TBAM ${editionId}`);
    }
    text += editionLines.join('\n');

    text += `\n\n${DISPLAY_BASE_URL}/editions`;

    // Fetch edition images for grid (up to 9 for 3x3 grid)
    const maxEditions = Math.min(uniqueEditions.length, 9);
    const editionsForGrid = uniqueEditions.slice(0, maxEditions);

    console.log(`[EventPoller] Fetching ${editionsForGrid.length} edition images for grid...`);
    const imagePromises = editionsForGrid.map(async (editionId) => {
      const imageUrl = `${IMAGE_API_URL}/api/token/edition/${editionId}`;
      return fetchImage(imageUrl);
    });

    const imageResults = await Promise.all(imagePromises);
    const validImages = imageResults.filter((buf): buf is Buffer => buf !== null);

    // Track retry count
    const retryCount = getAndIncrementRetryCount(eventId);

    // If no images and under retry limit, wait for next poll
    if (validImages.length === 0 && retryCount < MAX_IMAGE_RETRIES) {
      console.log(`[EventPoller] No images for batched edition mint, retry ${retryCount + 1}/${MAX_IMAGE_RETRIES}`);
      return false;
    }

    // Create grid composite if we have multiple images
    let finalImage: Buffer | undefined;
    if (validImages.length > 1) {
      console.log(`[EventPoller] Creating grid composite from ${validImages.length} images`);
      finalImage = await createGridComposite(validImages);
    } else if (validImages.length === 1) {
      finalImage = validImages[0];
    }

    if (!finalImage) {
      console.warn(`[EventPoller] Posting batched edition mint without image after ${MAX_IMAGE_RETRIES} failed attempts`);
    }

    // Post tweet
    const result = await postTweet({
      text,
      mediaBuffer: finalImage,
      altText: finalImage ? `${minterDisplayName} collected ${uniqueEditions.length} TBAM editions` : undefined,
    });

    if (result.success && !result.dryRun) {
      // Mark all mints in batch as tweeted
      for (const mint of batch.mints) {
        markEditionMintTweeted(mint.mintId, result.tweetId);
      }
      markBatchProcessed(batch.minter);
      clearRetryCount(eventId);
      incrementTweetCount();
      console.log(`[EventPoller] Tweeted batched edition mint: ${minterDisplayName} collected ${uniqueEditions.length} editions (tweet: ${result.tweetId})`);
      return true;
    } else if (result.dryRun) {
      console.log(`[EventPoller] Dry run - not marking batched edition mint as tweeted`);
      return false;
    } else {
      console.error(`[EventPoller] Failed to tweet batched edition mint:`, result.error);
      return false;
    }
  } catch (error) {
    console.error(`[EventPoller] Error processing batched edition mint:`, error);
    return false;
  }
}

/**
 * Fetch recent sales from OpenSea API
 */
async function fetchRecentSales(): Promise<OpenSeaSale[]> {
  if (!OPENSEA_API_KEY) {
    console.log('[EventPoller] Skipping sales: no OPENSEA_API_KEY');
    return [];
  }

  if (!TBAM_COLLECTION_SLUG) {
    console.log('[EventPoller] Skipping sales: no TBAM_COLLECTION_SLUG');
    return [];
  }

  // Skip for testnets
  if (CHAIN_ID === 11155111) {
    console.log('[EventPoller] Skipping sales: testnet');
    return [];
  }

  try {
    // Use collection slug endpoint (contract endpoint returns 404)
    const url = `${OPENSEA_API_BASE}/events/collection/${TBAM_COLLECTION_SLUG}?event_type=sale&after=${lastSalesTimestamp}`;
    console.log(`[EventPoller] Fetching sales: ${url}`);

    const response = await fetch(url, {
      headers: {
        'X-API-KEY': OPENSEA_API_KEY,
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      console.warn(`[EventPoller] OpenSea API error: ${response.status} ${response.statusText}`);
      return [];
    }

    const data = (await response.json()) as { asset_events?: OpenSeaSale[] };
    const sales = data.asset_events || [];
    console.log(`[EventPoller] Found ${sales.length} sales from OpenSea`);

    // Always look back 2 hours to catch delayed indexing
    // The tweeted log handles deduplication
    lastSalesTimestamp = Math.floor(Date.now() / 1000) - SALES_LOOKBACK_SECONDS;

    return sales;
  } catch (error) {
    console.error('[EventPoller] Error fetching OpenSea sales:', error);
    return [];
  }
}

/**
 * Process a batch of sales (multiple tokens bought by same buyer)
 */
async function processBatchSale(sales: OpenSeaSale[]): Promise<boolean> {
  if (sales.length === 0) return false;

  if (!canTweetThisPoll()) {
    console.log(`[EventPoller] Skipping batch sale - reached tweet limit for this poll`);
    return false;
  }

  // Use first sale for buyer info
  const firstSale = sales[0]!
  const buyer = firstSale.buyer;
  const saleIds = sales.map(s => s.order_hash || s.transaction).filter(Boolean) as string[];
  const tokenIds = sales.map(s => s.nft?.identifier).filter(Boolean) as string[];
  const eventId = `batch-sale:${saleIds[0]}`;

  try {
    console.log(`[EventPoller] Processing batch sale: Tokens ${tokenIds.join(', ')} by ${buyer}`);

    // Calculate total price
    let totalPriceWei = 0n;
    let symbol = 'ETH';
    let decimals = 18;
    for (const sale of sales) {
      decimals = sale.payment?.decimals || 18;
      symbol = sale.payment?.symbol || 'ETH';
      totalPriceWei += BigInt(sale.payment?.quantity || '0');
    }
    const totalPriceEth = Number(totalPriceWei) / Math.pow(10, decimals);

    // Resolve buyer display name and get their token count
    const [buyerDisplayName, buyerTokenCount] = await Promise.all([
      getDisplayNameNoTwitter(buyer as Address),
      getTokenCountByOwner(buyer),
    ]);

    // Format price
    const formattedPrice = `${totalPriceEth.toFixed(4).replace(/\.?0+$/, '')} ${symbol}`;

    // Build tweet
    // Format: "TBAM 42, 43, 44 acquired for 0.15 ETH by @buyer\n\nowns 5 TBAM"
    let text = `TBAM ${tokenIds.join(', ')} acquired for ${formattedPrice} by ${buyerDisplayName}`;
    if (buyerTokenCount > 0) {
      text += `\n\nowns ${buyerTokenCount} TBAM`;
    }

    // Fetch images for all transferred tokens (up to 9 for a 3x3 grid)
    const maxTokensInGrid = Math.min(tokenIds.length, 9);
    const tokensForGrid = tokenIds.slice(0, maxTokensInGrid);

    console.log(`[EventPoller] Fetching ${tokensForGrid.length} token images for batch sale grid...`);
    const imageResults = await Promise.all(
      tokensForGrid.map((tid) => fetchImage(`${IMAGE_API_URL}/api/token/${tid}`))
    );
    const validImages = imageResults.filter((buf): buf is Buffer => buf !== null);

    // Track retry count
    const retryCount = getAndIncrementRetryCount(eventId);

    // If no images fetched at all and under retry limit, wait for next poll
    if (validImages.length === 0 && retryCount < MAX_IMAGE_RETRIES) {
      console.log(`[EventPoller] No images for batch sale, retry ${retryCount + 1}/${MAX_IMAGE_RETRIES}`);
      return false;
    }

    // Composite into a grid when we have multiple images; use the single image as-is otherwise
    let finalImage: Buffer | undefined;
    if (validImages.length > 1) {
      console.log(`[EventPoller] Creating grid composite from ${validImages.length} images for batch sale`);
      finalImage = await createGridComposite(validImages);
    } else if (validImages.length === 1) {
      finalImage = validImages[0];
    }

    if (!finalImage) {
      console.warn(`[EventPoller] Posting batch sale without image after ${MAX_IMAGE_RETRIES} failed attempts`);
    }

    // Post tweet
    const result = await postTweet({
      text,
      mediaBuffer: finalImage,
      altText: finalImage ? `To Be A Machine batch sale - ${tokenIds.length} tokens` : undefined,
    });

    if (result.success && !result.dryRun) {
      // Mark all sales in batch as tweeted
      for (const saleId of saleIds) {
        markSaleTweeted(saleId, result.tweetId);
      }
      clearRetryCount(eventId);
      incrementTweetCount();
      console.log(`[EventPoller] Tweeted batch sale: Tokens ${tokenIds.join(', ')} for ${totalPriceEth.toFixed(4)} ${symbol} (tweet: ${result.tweetId})`);
      return true;
    } else if (result.dryRun) {
      console.log(`[EventPoller] Dry run - not marking batch sale as tweeted`);
      return false;
    } else {
      console.error(`[EventPoller] Failed to tweet batch sale:`, result.error);
      return false;
    }
  } catch (error) {
    console.error(`[EventPoller] Error processing batch sale:`, error);
    return false;
  }
}

/**
 * Process a single sale event
 */
async function processSale(sale: OpenSeaSale): Promise<boolean> {
  return processBatchSale([sale]);
}

// ============================================================================
// Machine Mint Window Transitions (69-min windows for the ERC-721 token)
// ============================================================================

interface MachineContractState {
  currentWindowId: string;
  isMachineOpen: boolean;
  isFirstRun: boolean;
  windowDuration: string;
  printRunOffset?: string;
  currentMintPrice?: string;
  mintPrice?: string;
}

/**
 * Fetch Machine contract state from tbam-api
 */
async function fetchMachineContractState(): Promise<MachineContractState | null> {
  try {
    const response = await fetch(`${IMAGE_API_URL}/api/contract/state`);
    if (!response.ok) return null;
    return response.json() as Promise<MachineContractState>;
  } catch (error) {
    console.warn('[EventPoller] Failed to fetch machine contract state:', error);
    return null;
  }
}

/**
 * Compute the display window ID (with printRunOffset applied)
 */
function getDisplayWindowId(state: MachineContractState): number {
  const windowId = parseInt(state.currentWindowId, 10);
  const offset = parseInt(state.printRunOffset || '0', 10);
  return windowId > offset ? windowId - offset : windowId;
}

/**
 * Detect Machine mint window transitions by diffing contract state against
 * last-seen state. Tweets "window ended" and "window opened" for all three
 * transition shapes: open→idle, idle→open, and chained open→open (where the
 * prior window's 69 min elapsed between polls and the next queued window
 * became active silently).
 */
export async function processMachineWindowTransitions(): Promise<void> {
  if (process.env.SKIP_MACHINE_WINDOWS === 'true') return;

  const state = await fetchMachineContractState();
  if (!state || state.isFirstRun) return;

  const prev = getLastMachineWindowState();
  const currentWindowId = state.currentWindowId;
  const isOpen = state.isMachineOpen;
  const nowSeconds = Math.floor(Date.now() / 1000);

  // First boot — record current state without tweeting
  if (!prev) {
    console.log(`[EventPoller] Machine window state initialized: window #${currentWindowId}, open=${isOpen}`);
    setLastMachineWindowState(currentWindowId, isOpen, isOpen ? nowSeconds : null);
    // Mark current window as already handled so we don't retroactively tweet
    if (isOpen) {
      markMachineWindowOpenedTweeted(currentWindowId);
    }
    return;
  }

  const prevOpen = prev.isOpen;
  const prevWindowId = prev.windowId;
  const prevOpenedAt = prev.openedAt ?? null;

  // Ended-tweet detection
  if (prevOpen && !isOpen) {
    // Window ended → idle
    if (!isMachineWindowEndedTweeted(prevWindowId)) {
      await tweetMachineWindowEnded(prevWindowId, state, prevOpenedAt, nowSeconds);
    }
  } else if (prevOpen && isOpen && prevWindowId !== currentWindowId) {
    // Chained transition: prev window closed and next window opened between polls.
    if (!isMachineWindowEndedTweeted(prevWindowId)) {
      await tweetMachineWindowEnded(prevWindowId, state, prevOpenedAt, nowSeconds);
    }
    console.log(`[EventPoller] Chained transition #${prevWindowId} → #${currentWindowId}`);
  }

  // Opened-tweet: any time the window is currently open and we haven't
  // successfully tweeted for it yet. Covers fresh idle→open transitions
  // AND retries from prior polls that deferred (e.g. image still rendering).
  if (isOpen && !isMachineWindowOpenedTweeted(currentWindowId)) {
    await tweetMachineWindowOpened(currentWindowId, state);
  }

  // Compute the openedAt to persist for the next poll. If the window is now
  // open but the prior state didn't have this window open (or had a
  // different windowId), this is a new open — stamp it. Otherwise preserve
  // prior openedAt. When closed, clear.
  let nextOpenedAt: number | null;
  if (!isOpen) {
    nextOpenedAt = null;
  } else if (!prevOpen || prevWindowId !== currentWindowId) {
    nextOpenedAt = nowSeconds;
  } else {
    nextOpenedAt = prevOpenedAt;
  }

  setLastMachineWindowState(currentWindowId, isOpen, nextOpenedAt);
}

/**
 * Collect tokens minted inside a given time window and resolve each minter's
 * display name. `openedAt`/`closedAt` are unix seconds. Returns tokens in
 * ascending tokenId order, with display names resolved in parallel.
 */
async function collectWindowMints(
  openedAt: number,
  closedAt: number
): Promise<Array<{ tokenId: string; minterDisplayName: string }>> {
  try {
    // getRecentTokens paginates via mintTimestamp — pad the upper bound by a
    // minute in case of poll-detection lag at window close.
    const recent = await getRecentTokens(openedAt);
    const inWindow = recent.filter(t => {
      const ts = parseInt(t.mintTimestamp, 10);
      return ts >= openedAt && ts <= closedAt + 60;
    });
    inWindow.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));

    const resolved = await Promise.all(
      inWindow.map(async t => ({
        tokenId: t.id,
        minterDisplayName: await getDisplayNameNoTwitter(t.owner as Address),
      }))
    );
    return resolved;
  } catch (err) {
    console.error('[EventPoller] collectWindowMints failed:', err);
    return [];
  }
}

/**
 * Tweet that a Machine mint window has ended.
 *
 * `windowOpenedAt` is the unix-seconds timestamp we recorded when the
 * window first became open. Used to scope the mints list. If null
 * (e.g. the bot first booted after the window was already open), fall
 * back to `closedAt - windowDuration` as a best-effort range.
 */
async function tweetMachineWindowEnded(
  windowId: string,
  state: MachineContractState,
  windowOpenedAt: number | null,
  closedAt: number
): Promise<void> {
  if (!canTweetThisPoll()) {
    console.log(`[EventPoller] Skipping machine window ended #${windowId} - reached tweet limit`);
    return;
  }

  const project = getProject('tbam');
  if (!project) return;

  const displayId = getDisplayWindowId({ ...state, currentWindowId: windowId });

  const windowDurationSeconds = parseInt(state.windowDuration, 10) || 0;
  const rangeStart = windowOpenedAt ?? (closedAt - windowDurationSeconds);
  const mints = await collectWindowMints(rangeStart, closedAt);

  const text = formatMachineWindowEndedTweet(displayId, project, mints);

  console.log(`[EventPoller] Tweeting machine window #${windowId} (display: #${displayId}) ended — ${mints.length} minted`);

  const result = await postTweet({ text });

  if (result.success && !result.dryRun) {
    markMachineWindowEndedTweeted(windowId, result.tweetId);
    incrementTweetCount();
    console.log(`[EventPoller] Tweeted machine window #${windowId} ended (tweet: ${result.tweetId})`);
  } else if (result.dryRun) {
    console.log(`[EventPoller] Dry run - machine window #${windowId} ended`);
  } else {
    console.error(`[EventPoller] Failed to tweet machine window #${windowId} ended:`, result.error);
  }
}

/**
 * Resolve the actual settler address for an Edition. For exhibit settlements
 * the `printer` field points at the Exhibition contract, so we look up the
 * real settler from the `Settled` event at the edition's startBlock.
 */
async function resolveSettler(edition: PonderEdition, project: ProjectConfig): Promise<Address> {
  const printer = edition.printer as Address;
  const exhibitionConfig = project.exhibition;

  const isExhibitSettlement = exhibitionConfig &&
    printer.toLowerCase() === exhibitionConfig.address.toLowerCase();
  if (!isExhibitSettlement || !edition.startBlock) {
    return printer;
  }

  try {
    const chainId = project.chains[0] ?? 1;
    const client = getClient(chainId);
    const blockNumber = BigInt(edition.startBlock);
    const logs = await client.getLogs({
      address: exhibitionConfig.address,
      event: parseAbiItem('event Settled(uint256 indexed tokenId, address indexed settler, uint256 blockNumber, uint256 nodeId)'),
      args: { tokenId: BigInt(edition.id) },
      fromBlock: blockNumber,
      toBlock: blockNumber,
    });
    if (logs.length > 0 && logs[0]!.args.settler) {
      return logs[0]!.args.settler;
    }
  } catch (err) {
    console.error(`[EventPoller] resolveSettler failed for edition ${edition.id}:`, err);
  }
  return printer;
}

/**
 * Return the edition corresponding to the most-recently-settled token, i.e.
 * the one with the largest `startBlock`. Edition `id` equals the locked
 * tokenId and is NOT monotonic in time (tokens settle in any order), so
 * sorting by id is wrong. `startBlock` is monotonic — the edition with the
 * highest startBlock is the one created most recently on-chain, which is
 * the settlement that opened this window.
 *
 * Intentionally does NOT filter by `isEditionTweeted` — that races with the
 * sibling edition-created tweet flow (if it runs first, or if our tweet
 * retries a later poll, the new edition may already be marked tweeted).
 */
function pickJustSettledEdition(editions: PonderEdition[]): PonderEdition | null {
  if (editions.length === 0) return null;
  let best = editions[0]!;
  for (const e of editions) {
    const eBlock = BigInt(e.startBlock || '0');
    const bestBlock = BigInt(best.startBlock || '0');
    if (eBlock > bestBlock) {
      best = e;
    } else if (eBlock === bestBlock) {
      // Tiebreak on startTimestamp, then id — deterministic
      const eTs = BigInt(e.startTimestamp || '0');
      const bestTs = BigInt(best.startTimestamp || '0');
      if (eTs > bestTs) best = e;
    }
  }
  return best;
}

/**
 * Tweet that a new Machine mint window has opened. Enriched with the most
 * recent settled token (the one whose settlement opened this window), its
 * 721 image, and the current mint price. Falls back to a text-only variant
 * if the settlement data can't be resolved, and retries across polls when
 * the image is still rendering.
 */
async function tweetMachineWindowOpened(windowId: string, state: MachineContractState): Promise<void> {
  if (!canTweetThisPoll()) {
    console.log(`[EventPoller] Skipping machine window opened #${windowId} - reached tweet limit`);
    return;
  }

  const project = getProject('tbam');
  if (!project) return;

  const eventId = `machineWindowOpened:${windowId}`;
  const displayId = getDisplayWindowId(state);
  const windowDurationSeconds = parseInt(state.windowDuration, 10);
  const mintPriceWei = BigInt(state.currentMintPrice || state.mintPrice || '0');
  const mintPriceEth = Number(mintPriceWei) / 1e18;

  // Try to enrich with settled-token context.
  let settled: { tokenId: string; settlerDisplayName: string } | undefined;
  let imageBuffer: Buffer | null = null;
  try {
    const editions = await getAllEditions();
    const latest = pickJustSettledEdition(editions);
    if (latest) {
      const settlerAddress = await resolveSettler(latest, project);
      const settlerDisplayName = await getDisplayNameNoTwitter(settlerAddress);
      settled = { tokenId: latest.id, settlerDisplayName };
      imageBuffer = await fetchImage(`${IMAGE_API_URL}/api/token/${latest.id}`);
    }
  } catch (err) {
    console.error(`[EventPoller] Failed to enrich window #${windowId} opened tweet:`, err);
  }

  // Cross-poll retry: if we have settlement data but the image isn't ready,
  // defer the tweet up to MAX_IMAGE_RETRIES poll cycles so the renderer has
  // time to finish. Do NOT mark as tweeted on this path.
  if (settled && !imageBuffer) {
    const retryCount = getAndIncrementRetryCount(eventId);
    if (retryCount < MAX_IMAGE_RETRIES) {
      console.log(`[EventPoller] Image not ready for window #${windowId} settled token #${settled.tokenId}, retry ${retryCount + 1}/${MAX_IMAGE_RETRIES}`);
      return;
    }
    console.warn(`[EventPoller] Image still not ready after ${MAX_IMAGE_RETRIES} retries for window #${windowId}, posting text-only`);
  }

  const text = formatMachineWindowOpenedTweet(displayId, windowDurationSeconds, mintPriceEth, project, settled);

  console.log(`[EventPoller] Tweeting machine window #${windowId} (display: #${displayId}) opened${settled ? ` — settled by ${settled.settlerDisplayName}, token #${settled.tokenId}` : ''}`);

  const result = await postTweet({
    text,
    mediaBuffer: imageBuffer || undefined,
    altText: imageBuffer && settled ? `To Be A Machine #${settled.tokenId}` : undefined,
  });

  if (result.success && !result.dryRun) {
    markMachineWindowOpenedTweeted(windowId, result.tweetId);
    clearRetryCount(eventId);
    incrementTweetCount();
    console.log(`[EventPoller] Tweeted machine window #${windowId} opened (tweet: ${result.tweetId})`);
  } else if (result.dryRun) {
    clearRetryCount(eventId);
    console.log(`[EventPoller] Dry run - machine window #${windowId} opened`);
  } else {
    console.error(`[EventPoller] Failed to tweet machine window #${windowId} opened:`, result.error);
  }
}

/**
 * Poll for new events and tweet them
 */
async function poll(): Promise<void> {
  if (isPolling) {
    console.log('[EventPoller] Already polling, skipping');
    return;
  }

  isPolling = true;
  tweetCountThisPoll = 0; // Reset tweet count for this poll cycle

  try {
    // Check Ponder health
    const healthy = await isPonderHealthy();
    if (!healthy) {
      console.warn('[EventPoller] Ponder is not healthy, skipping poll');
      return;
    }

    // Get all events from Ponder
    // MINTS_ONLY mode: skip bids, auctions, editions to focus on token mints
    const mintsOnly = process.env.MINTS_ONLY === 'true' || process.env.SKIP_EDITIONS === 'true';
    const [tokens, bids, auctions, editions, editionMints] = await Promise.all([
      getAllTokens(),
      mintsOnly ? Promise.resolve([]) : getAllBids(),
      mintsOnly ? Promise.resolve([]) : getAllAuctions(),
      mintsOnly ? Promise.resolve([]) : getAllEditions(),
      mintsOnly ? Promise.resolve([]) : getAllEditionMints(),
    ]);

    console.log(`[EventPoller] Found ${tokens.length} tokens, ${bids.length} bids, ${auctions.length} auctions, ${editions.length} editions, ${editionMints.length} edition mints in Ponder`);

    // Process mints - prioritize recent mints, slowly process backlog
    const untweetedTokens = tokens.filter(t => !isMintTweeted(t.id));
    const nowSeconds = Math.floor(Date.now() / 1000);

    // Separate recent vs backlog tokens
    const recentTokens: PonderToken[] = [];
    const backlogTokens: PonderToken[] = [];

    for (const token of untweetedTokens) {
      const mintTimestamp = parseInt(token.mintTimestamp, 10);
      const ageSeconds = nowSeconds - mintTimestamp;
      if (ageSeconds <= RECENT_THRESHOLD_SECONDS) {
        recentTokens.push(token);
      } else {
        backlogTokens.push(token);
      }
    }

    // Sort backlog by ID ascending (oldest first for gradual catchup)
    backlogTokens.sort((a, b) => parseInt(a.id, 10) - parseInt(b.id, 10));

    console.log(`[EventPoller] Untweeted: ${recentTokens.length} recent (last ${RECENT_THRESHOLD_SECONDS}s), ${backlogTokens.length} backlog`);

    // Process ALL recent tokens first (they're time-sensitive)
    const recentByTx = new Map<string, PonderToken[]>();
    for (const token of recentTokens) {
      const txHash = token.mintTxHash;
      if (!recentByTx.has(txHash)) {
        recentByTx.set(txHash, []);
      }
      recentByTx.get(txHash)!.push(token);
    }

    for (const [txHash, txTokens] of recentByTx) {
      if (txTokens.length > 1) {
        await processBatchMint(txTokens);
      } else {
        await processMint(txTokens[0]!.id, txTokens[0]!.owner);
      }
      await new Promise(r => setTimeout(r, getRandomTweetDelay()));
    }

    // Process limited backlog items (only if no recent mints to prioritize)
    const backlogToProcess = backlogTokens.slice(0, BACKLOG_PER_POLL);
    if (backlogToProcess.length > 0) {
      console.log(`[EventPoller] Processing ${backlogToProcess.length}/${backlogTokens.length} backlog items`);
    }

    // Group backlog by transaction hash
    const backlogByTx = new Map<string, PonderToken[]>();
    for (const token of backlogToProcess) {
      const txHash = token.mintTxHash;
      if (!backlogByTx.has(txHash)) {
        backlogByTx.set(txHash, []);
      }
      backlogByTx.get(txHash)!.push(token);
    }

    for (const [txHash, txTokens] of backlogByTx) {
      if (txTokens.length > 1) {
        await processBatchMint(txTokens);
      } else {
        await processMint(txTokens[0]!.id, txTokens[0]!.owner);
      }
      await new Promise(r => setTimeout(r, getRandomTweetDelay()));
    }

    // Process bids
    for (const bid of bids) {
      if (!isBidTweeted(bid.id)) {
        // Get the token ID from auction
        const auction = await getAuction(bid.auctionId);
        const tokenId = auction?.tokenId || '0';

        await processBid(bid.id, tokenId, bid.bidder, bid.amount, bid.firstBid, bid.auctionId, bid.calibrationSeed);
        // Small delay between tweets
        await new Promise(r => setTimeout(r, getRandomTweetDelay()));
      }
    }

    // Process auction settlements
    for (const auction of auctions) {
      if (auction.settled && !isAuctionSettlementTweeted(auction.id)) {
        // Only tweet if there was a winner (not canceled)
        if (auction.highestBidder) {
          await processAuctionSettlement(auction.id, auction.tokenId, auction.highestBidder, auction.highestBid);
          // Small delay between tweets
          await new Promise(r => setTimeout(r, getRandomTweetDelay()));
        } else {
          // Mark canceled auctions as "tweeted" so we don't keep checking them
          markAuctionSettlementTweeted(auction.id);
          console.log(`[EventPoller] Auction ${auction.id} was settled without a winner (canceled), skipping tweet`);
        }
      }
    }

    // Process editions (new edition created when token is locked)
    // Skip if SKIP_EDITIONS env var is set (for when edition grid renders are disabled)
    if (process.env.SKIP_EDITIONS === 'true') {
      console.log(`[EventPoller] Skipping ${editions.filter(e => !isEditionTweeted(e.id)).length} editions (SKIP_EDITIONS=true)`);
    } else {
      for (const edition of editions) {
        if (!isEditionTweeted(edition.id)) {
          await processEdition(edition.id, edition.printer);
          // Small delay between tweets
          await new Promise(r => setTimeout(r, getRandomTweetDelay()));
        }
      }
    }

    // Process window opens (queued windows that have become active)
    // Skip if SKIP_WINDOW_OPENS env var is set
    if (process.env.SKIP_WINDOW_OPENS !== 'true') {
      const now = Math.floor(Date.now() / 1000);
      const WINDOW_OPEN_THRESHOLD = 600; // Only tweet about windows opened in last 10 minutes
      for (const edition of editions) {
        const startTs = parseInt(edition.startTimestamp, 10);
        const openUntil = parseInt(edition.openUntil, 10);
        const windowJustOpened = now >= startTs && now < openUntil && (now - startTs) < WINDOW_OPEN_THRESHOLD;

        if (windowJustOpened && !isWindowOpenTweeted(edition.id) && isEditionTweeted(edition.id)) {
          console.log(`[EventPoller] Detected newly opened window for edition #${edition.id}`);
          await processWindowOpen(edition.id, edition.printer, startTs, openUntil);
          // Small delay between tweets
          await new Promise(r => setTimeout(r, getRandomTweetDelay()));
        }
      }
    }

    // Process edition mints - use batching system to reduce noise
    // Mints from the same collector within 15 minutes are batched into one tweet
    if (process.env.SKIP_EDITION_MINTS === 'true') {
      const untweetedMints = editionMints.filter(m => !isEditionMintTweeted(m.id) && !isMintProcessed(m.id));
      if (untweetedMints.length > 0) {
        console.log(`[EventPoller] Skipping ${untweetedMints.length} edition mints (SKIP_EDITION_MINTS=true)`);
      }
    } else {
      // Filter to mints we haven't processed yet
      const untweetedMints = editionMints.filter(m => !isEditionMintTweeted(m.id) && !isMintProcessed(m.id));

      // Only process recent mints (skip old backlog)
      const recentMints = untweetedMints.filter(m => {
        const mintTimestamp = parseInt(m.timestamp, 10);
        const ageSeconds = nowSeconds - mintTimestamp;
        return ageSeconds <= RECENT_THRESHOLD_SECONDS;
      });

      const skippedBacklog = untweetedMints.length - recentMints.length;
      if (skippedBacklog > 0) {
        console.log(`[EventPoller] Skipping ${skippedBacklog} old edition mints (older than ${RECENT_THRESHOLD_SECONDS}s) - no backfill`);
        // Mark old mints as tweeted so we don't keep logging about them
        for (const mint of untweetedMints) {
          const mintTimestamp = parseInt(mint.timestamp, 10);
          const ageSeconds = nowSeconds - mintTimestamp;
          if (ageSeconds > RECENT_THRESHOLD_SECONDS) {
            markEditionMintTweeted(mint.id, 'skipped-backfill');
          }
        }
      }

      // Add recent mints to the batcher
      for (const mint of recentMints) {
        const pendingMint: PendingMint = {
          mintId: mint.id,
          editionId: mint.editionId,
          minter: mint.minter,
          amount: mint.amount,
          timestamp: parseInt(mint.timestamp, 10),
          receivedAt: Date.now(),
        };
        addPendingMint(pendingMint);
      }

      // Process ready batches (window expired - 15 minutes)
      const readyBatches = getReadyBatches();
      for (const batch of readyBatches) {
        const uniqueEditions = getUniqueEditions(batch.mints);
        if (uniqueEditions.length > 1) {
          // Multiple editions - use batched tweet with grid
          await processBatchedEditionMint(batch);
        } else {
          // Single edition - use regular single mint tweet
          const mint = batch.mints[0]!;
          const totalAmount = batch.mints.reduce((sum, m) => sum + parseInt(m.amount, 10), 0);
          await processEditionMint(mint.mintId, mint.editionId, mint.minter, totalAmount.toString());
          markBatchProcessed(batch.minter);
        }
        await new Promise(r => setTimeout(r, getRandomTweetDelay()));
      }

      // Process single-mint batches that have waited long enough (2 min grace period)
      const singleBatches = getSingleMintBatches();
      for (const batch of singleBatches) {
        const mint = batch.mints[0]!;
        await processEditionMint(mint.mintId, mint.editionId, mint.minter, mint.amount);
        markBatchProcessed(batch.minter);
        await new Promise(r => setTimeout(r, getRandomTweetDelay()));
      }

      // Log batch stats
      const batchStats = getBatchStats();
      if (batchStats.pendingMinters > 0) {
        console.log(`[EventPoller] Edition mint batches: ${batchStats.pendingMinters} pending minters, ${batchStats.pendingMints} pending mints`);
      }
    }

    // Process secondary sales from OpenSea
    if (process.env.SKIP_SALES === 'true') {
      // Skip sales processing
    } else if (OPENSEA_API_KEY) {
      const sales = await fetchRecentSales();

      // Filter to untweeted sales
      const untweetedSales = sales.filter(sale => {
        const saleId = sale.order_hash || sale.transaction;
        return saleId && !isSaleTweeted(saleId);
      });

      // Group sales by buyer address for batch processing
      const salesByBuyer = new Map<string, OpenSeaSale[]>();
      for (const sale of untweetedSales) {
        const buyerKey = sale.buyer.toLowerCase();
        if (!salesByBuyer.has(buyerKey)) {
          salesByBuyer.set(buyerKey, []);
        }
        salesByBuyer.get(buyerKey)!.push(sale);
      }

      // Process each buyer's sales as a batch
      for (const [buyer, buyerSales] of salesByBuyer) {
        await processBatchSale(buyerSales);
        // Small delay between tweets
        await new Promise(r => setTimeout(r, getRandomTweetDelay()));
      }
    }

    // Process Machine mint window transitions (69-min windows, state-diff based)
    // Runs independently of Ponder — uses tbam-api /api/contract/state
    await processMachineWindowTransitions();

    lastPollTime = Date.now();
    const stats = getLogStats();
    console.log(`[EventPoller] Poll complete. Tweeted ${tweetCountThisPoll} this poll (max ${MAX_TWEETS_PER_POLL}). Total: ${stats.mints} mints, ${stats.bids} bids, ${stats.auctionSettlements} settlements, ${stats.editions} editions, ${stats.editionMints} edition mints, ${stats.sales} sales, ${stats.windowOpens} window opens, ${stats.machineWindowEnded} machine window ends, ${stats.machineWindowOpened} machine window opens`);

  } catch (error) {
    console.error('[EventPoller] Error during poll:', error);
  } finally {
    isPolling = false;
  }
}

/**
 * Start the event poller
 */
/**
 * Schedule the next poll with random jitter to avoid detection patterns
 */
function scheduleNextPoll(): void {
  // Add 0-30 seconds of random jitter to polling interval
  const jitter = Math.floor(Math.random() * 30000);
  const nextPollDelay = POLLING_INTERVAL + jitter;
  console.log(`[EventPoller] Next poll in ${Math.round(nextPollDelay / 1000)}s`);
  pollTimer = setTimeout(async () => {
    await poll();
    scheduleNextPoll();
  }, nextPollDelay);
}

export function startPoller(): void {
  console.log(`[EventPoller] Starting with ~${POLLING_INTERVAL}ms interval (with random jitter)`);

  // Load the log
  loadLog();
  const stats = getLogStats();
  console.log(`[EventPoller] Loaded log: ${stats.mints} mints, ${stats.bids} bids, ${stats.auctionSettlements} settlements, ${stats.editions} editions, ${stats.editionMints} edition mints, ${stats.windowOpens} window opens, ${stats.machineWindowEnded} machine window ends, ${stats.machineWindowOpened} machine window opens already tweeted`);

  // Initial poll
  poll();

  // Schedule recurring polls with jitter
  scheduleNextPoll();
}

/**
 * Stop the event poller
 */
export function stopPoller(): void {
  console.log('[EventPoller] Stopping');
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

/**
 * Manually post a batched edition mint tweet
 * Used for re-posting mints that were skipped as backfill
 */
export async function postManualBatchedEditionMint(
  minter: string,
  editionMints: Array<{ editionId: string; amount: number }>
): Promise<{ success: boolean; tweetId?: string; error?: string }> {
  try {
    console.log(`[EventPoller] Manual batched edition mint: ${minter} with ${editionMints.length} editions`);

    // Resolve display name for minter
    const minterDisplayName = await getDisplayNameNoTwitter(minter as Address);

    // Aggregate amounts by edition
    const byEdition = new Map<string, number>();
    for (const mint of editionMints) {
      byEdition.set(mint.editionId, (byEdition.get(mint.editionId) || 0) + mint.amount);
    }
    const uniqueEditions = Array.from(byEdition.keys());

    // Build tweet text with quantities
    const totalEditions = Array.from(byEdition.values()).reduce((sum, n) => sum + n, 0);
    let text = `${minterDisplayName} collected ${totalEditions} edition${totalEditions > 1 ? 's' : ''}:\n`;

    const editionLines: string[] = [];
    for (const editionId of uniqueEditions) {
      const amount = byEdition.get(editionId) || 0;
      editionLines.push(`• ${amount}x TBAM ${editionId}`);
    }
    text += editionLines.join('\n');
    text += `\n\n${DISPLAY_BASE_URL}/editions`;

    // Fetch edition images for grid (up to 9 for 3x3 grid)
    const maxEditions = Math.min(uniqueEditions.length, 9);
    const editionsForGrid = uniqueEditions.slice(0, maxEditions);

    console.log(`[EventPoller] Fetching ${editionsForGrid.length} edition images for grid...`);
    const imagePromises = editionsForGrid.map(async (editionId) => {
      const imageUrl = `${IMAGE_API_URL}/api/token/edition/${editionId}`;
      return fetchImage(imageUrl);
    });

    const imageResults = await Promise.all(imagePromises);
    const validImages = imageResults.filter((buf): buf is Buffer => buf !== null);

    // Create grid composite if we have multiple images
    let finalImage: Buffer | undefined;
    if (validImages.length > 1) {
      console.log(`[EventPoller] Creating grid composite from ${validImages.length} images`);
      finalImage = await createGridComposite(validImages);
    } else if (validImages.length === 1) {
      finalImage = validImages[0];
    }

    // Post tweet
    const result = await postTweet({
      text,
      mediaBuffer: finalImage,
      altText: finalImage ? `${minterDisplayName} collected ${uniqueEditions.length} TBAM editions` : undefined,
    });

    if (result.success) {
      console.log(`[EventPoller] Manual batched edition mint tweeted: ${result.tweetId}`);
      return { success: true, tweetId: result.tweetId };
    } else {
      console.error(`[EventPoller] Failed to tweet manual batch:`, result.error);
      return { success: false, error: result.error };
    }
  } catch (error) {
    console.error(`[EventPoller] Error posting manual batched edition mint:`, error);
    return { success: false, error: String(error) };
  }
}

/**
 * Get poller stats
 */
export function getPollerStats(): {
  isPolling: boolean;
  lastPollTime: number;
  interval: number;
  tweeted: Record<string, number>;
} {
  return {
    isPolling,
    lastPollTime,
    interval: POLLING_INTERVAL,
    tweeted: getLogStats(),
  };
}
