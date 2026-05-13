/**
 * Event enricher.
 *
 * Takes a raw `OnchainEvent` (just contract data) and produces an
 * `EnrichedEvent` ready for the tweet templates: addresses resolved to
 * display names, prices formatted, image URLs resolved, etc.
 *
 * This is intentionally split from the indexers — indexers know how to read
 * the chain, this file knows how to translate the result into something
 * human-readable. Keeping them separate means template changes don't touch
 * RPC code.
 */
import type {
  OnchainEvent,
  MintEvent,
  AuctionCreatedEvent,
  AuctionBidEvent,
  SaleEvent,
  EnrichedMintEvent,
  EnrichedAuctionCreatedEvent,
  EnrichedAuctionBidEvent,
  EnrichedSaleEvent,
  EnrichedEvent,
  ProjectConfig,
  TweetContent,
  ProjectState,
} from '../types.js';
import { enrichAddress } from './ensResolver.js';
import { fetchTokenImage, fetchMintTweetImage, buildImageUrl, buildMintTweetImageUrl } from './imageService.js';
import { getTokenCountByOwner } from './ponderClient.js';

const IMAGE_API_URL = process.env.TBAM_IMAGE_API_URL || 'https://tbam-api.fly.dev';

interface ContractState {
  currentWindowId: string;
  printRunOffset?: string;
}

/**
 * Fetch contract state from tbam-api (for mint window info)
 */
async function fetchContractState(): Promise<ContractState | null> {
  try {
    const response = await fetch(`${IMAGE_API_URL}/api/contract/state`);
    if (!response.ok) return null;
    return response.json() as Promise<ContractState>;
  } catch (error) {
    console.warn('[EventProcessor] Failed to fetch contract state:', error);
    return null;
  }
}
import { formatEth } from '../templates/templateHelpers.js';
import {
  formatMintTweet,
  formatAuctionCreatedTweet,
  formatAuctionBidTweet,
  formatSaleTweet,
  generateAltText,
  validateTweetLength,
} from '../templates/tweetTemplates.js';
import { postTweet, isDryRun } from './twitterClient.js';
import {
  markMintProcessed,
  markAuctionBidProcessed,
  markSaleProcessed,
} from './stateManager.js';
import { getProject } from '../config/projects/index.js';

/**
 * Event queue for batching and deduplication
 */
class EventQueue {
  private queue: OnchainEvent[] = [];
  private processing = false;
  private processCallback: ((events: OnchainEvent[]) => Promise<void>) | null = null;
  private batchDelay = 5000; // 5 seconds to batch events

  enqueue(event: OnchainEvent): void {
    this.queue.push(event);
    this.scheduleProcess();
  }

  setProcessCallback(callback: (events: OnchainEvent[]) => Promise<void>): void {
    this.processCallback = callback;
  }

  private scheduleProcess(): void {
    if (this.processing) return;

    setTimeout(async () => {
      await this.process();
    }, this.batchDelay);
  }

  private async process(): Promise<void> {
    if (this.processing || this.queue.length === 0) return;
    this.processing = true;

    try {
      const events = [...this.queue];
      this.queue = [];

      if (this.processCallback) {
        await this.processCallback(events);
      }
    } finally {
      this.processing = false;

      // If more events came in while processing, schedule another process
      if (this.queue.length > 0) {
        this.scheduleProcess();
      }
    }
  }
}

const eventQueue = new EventQueue();

/**
 * Enrich a mint event with ENS names and image
 */
async function enrichMintEvent(
  event: MintEvent,
  project: ProjectConfig
): Promise<EnrichedMintEvent> {
  const [minterResolved, toResolved, contractState, ownershipCount] = await Promise.all([
    enrichAddress(event.minter),
    enrichAddress(event.to),
    fetchContractState(),
    getTokenCountByOwner(event.to),
  ]);

  // Use animated GIF URL for mint tweets
  const imageUrl = buildMintTweetImageUrl(project, event.tokenId);
  const tokenUrl = project.display.baseUrl + project.display.tokenPath.replace('{tokenId}', event.tokenId);

  // Calculate display window ID (with printRunOffset applied)
  let displayWindowId: number | undefined;
  if (contractState) {
    const currentWindowId = parseInt(contractState.currentWindowId, 10);
    const printRunOffset = parseInt(contractState.printRunOffset || '0', 10);
    displayWindowId = currentWindowId > printRunOffset
      ? currentWindowId - printRunOffset
      : currentWindowId;
  }

  return {
    ...event,
    minterResolved,
    toResolved,
    imageUrl,
    tokenUrl,
    displayWindowId,
    ownershipCount: ownershipCount > 0 ? ownershipCount : undefined,
  };
}

/**
 * Enrich an auction created event
 */
async function enrichAuctionCreatedEvent(
  event: AuctionCreatedEvent,
  project: ProjectConfig
): Promise<EnrichedAuctionCreatedEvent> {
  const imageUrl = buildImageUrl(project, event.tokenId);
  const tokenUrl = project.display.baseUrl + project.display.tokenPath.replace('{tokenId}', event.tokenId);

  // Format duration (e.g., "24h" or "1h 30m")
  const hours = Math.floor(event.duration / 3600);
  const minutes = Math.floor((event.duration % 3600) / 60);
  const formattedDuration = hours > 0
    ? (minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`)
    : `${minutes}m`;

  return {
    ...event,
    imageUrl,
    tokenUrl,
    formattedReservePrice: formatEth(event.reservePrice),
    formattedDuration,
  };
}

/**
 * Enrich an auction bid event
 */
async function enrichAuctionBidEvent(
  event: AuctionBidEvent,
  project: ProjectConfig
): Promise<EnrichedAuctionBidEvent> {
  const bidderResolved = await enrichAddress(event.bidder);

  const imageUrl = buildImageUrl(project, event.tokenId);
  const tokenUrl = project.display.baseUrl + project.display.tokenPath.replace('{tokenId}', event.tokenId);

  // Format time remaining
  let timeRemaining: string | undefined;
  if (event.endTime) {
    const now = Math.floor(Date.now() / 1000);
    const remaining = event.endTime - now;
    if (remaining > 0) {
      const hours = Math.floor(remaining / 3600);
      const minutes = Math.floor((remaining % 3600) / 60);
      timeRemaining = hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
    }
  }

  return {
    ...event,
    bidderResolved,
    imageUrl,
    tokenUrl,
    formattedAmount: formatEth(event.amount),
    timeRemaining,
  };
}

/**
 * Enrich a sale event
 */
async function enrichSaleEvent(
  event: SaleEvent,
  project: ProjectConfig
): Promise<EnrichedSaleEvent> {
  const [sellerResolved, buyerResolved] = await Promise.all([
    enrichAddress(event.seller),
    enrichAddress(event.buyer),
  ]);

  const imageUrl = buildImageUrl(project, event.tokenId);
  const tokenUrl = project.display.baseUrl + project.display.tokenPath.replace('{tokenId}', event.tokenId);

  return {
    ...event,
    sellerResolved,
    buyerResolved,
    imageUrl,
    tokenUrl,
    formattedPrice: `${formatEth(event.price)} ${event.currency}`,
  };
}

/**
 * Process a single event: enrich -> format -> post
 */
async function processEvent(
  event: OnchainEvent,
  state: ProjectState
): Promise<void> {
  const project = getProject(event.projectId);
  if (!project) {
    console.error(`[EventProcessor] Unknown project: ${event.projectId}`);
    return;
  }

  let enrichedEvent: EnrichedEvent;
  let tweetText: string;
  let altText: string;

  // Enrich and format based on event type
  switch (event.type) {
    case 'mint':
      enrichedEvent = await enrichMintEvent(event, project);
      tweetText = formatMintTweet(enrichedEvent, project);
      altText = generateAltText('mint', project.name, event.tokenId);
      break;

    case 'auction_created':
      enrichedEvent = await enrichAuctionCreatedEvent(event, project);
      tweetText = formatAuctionCreatedTweet(enrichedEvent, project);
      altText = generateAltText('auction_created', project.name, event.tokenId);
      break;

    case 'auction_bid':
      enrichedEvent = await enrichAuctionBidEvent(event, project);
      tweetText = formatAuctionBidTweet(enrichedEvent, project);
      altText = generateAltText('auction_bid', project.name, event.tokenId);
      break;

    case 'sale':
      enrichedEvent = await enrichSaleEvent(event, project);
      tweetText = formatSaleTweet(enrichedEvent, project);
      altText = generateAltText('sale', project.name, event.tokenId);
      break;

    default:
      console.error(`[EventProcessor] Unknown event type: ${(event as OnchainEvent).type}`);
      return;
  }

  // Validate tweet length
  const validation = validateTweetLength(tweetText);
  if (!validation.valid) {
    console.error(`[EventProcessor] Tweet too long (${validation.length} chars)`);
    // Truncate or handle as needed
  }

  // Fetch image - use animated GIF for mints (with PNG fallback), static PNG for other events
  let imageBuffer: Buffer | null = null;
  if (enrichedEvent.imageUrl) {
    imageBuffer = event.type === 'mint'
      ? await fetchMintTweetImage(project, event.tokenId)
      : await fetchTokenImage(project, event.tokenId);
  }

  // Build tweet content
  const content: TweetContent = {
    text: tweetText,
    mediaBuffer: imageBuffer ?? undefined,
    altText,
  };

  // Post tweet
  const result = await postTweet(content);

  if (result.success) {
    // Mark as processed
    switch (event.type) {
      case 'mint':
        markMintProcessed(state, event.tokenId);
        break;
      case 'auction_created':
        // Auction created events are tracked by auction ID
        markAuctionBidProcessed(state, `auction-created-${event.auctionId}`);
        break;
      case 'auction_bid':
        markAuctionBidProcessed(state, `${event.transactionHash}-${event.blockNumber}`);
        break;
      case 'sale':
        markSaleProcessed(state, event.transactionHash);
        break;
    }

    console.log(`[EventProcessor] Successfully processed ${event.type} for token #${event.tokenId}`);
  } else {
    console.error(`[EventProcessor] Failed to post tweet: ${result.error}`);
  }
}

/**
 * Process a batch of events
 */
async function processBatch(events: OnchainEvent[]): Promise<void> {
  console.log(`[EventProcessor] Processing batch of ${events.length} events`);

  // Group by project and type for potential batching
  const grouped = new Map<string, OnchainEvent[]>();

  for (const event of events) {
    const key = `${event.projectId}-${event.type}`;
    const existing = grouped.get(key) || [];
    existing.push(event);
    grouped.set(key, existing);
  }

  // Process each group
  // For now, process individually. Can optimize to batch similar events later.
  for (const [_key, groupEvents] of grouped) {
    for (const event of groupEvents) {
      try {
        const project = getProject(event.projectId);
        if (!project) continue;

        const state: ProjectState = {
          projectId: event.projectId,
          chainId: event.chainId,
          lastIndexedBlock: 0n,
          processedMints: new Set(),
          processedAuctionBids: new Set(),
          processedSales: new Set(),
          lastSalesTimestamp: 0,
          updatedAt: new Date().toISOString(),
        };

        await processEvent(event, state);

        // Small delay between tweets to avoid rate limits
        if (!isDryRun()) {
          await new Promise((r) => setTimeout(r, 2000));
        }
      } catch (error) {
        console.error(`[EventProcessor] Error processing event:`, error);
      }
    }
  }
}

/**
 * Initialize the event processor
 */
export function initEventProcessor(): void {
  eventQueue.setProcessCallback(processBatch);
  console.log('[EventProcessor] Initialized');
}

/**
 * Queue an event for processing
 */
export function queueEvent(event: OnchainEvent): void {
  eventQueue.enqueue(event);
}

/**
 * Generate a preview of what a tweet would look like (without posting)
 */
export async function previewTweet(
  event: OnchainEvent
): Promise<{ text: string; imageUrl?: string; validation: ReturnType<typeof validateTweetLength> }> {
  const project = getProject(event.projectId);
  if (!project) {
    throw new Error(`Unknown project: ${event.projectId}`);
  }

  let tweetText: string;

  switch (event.type) {
    case 'mint':
      const enrichedMint = await enrichMintEvent(event, project);
      tweetText = formatMintTweet(enrichedMint, project);
      break;

    case 'auction_created':
      const enrichedAuctionCreated = await enrichAuctionCreatedEvent(event, project);
      tweetText = formatAuctionCreatedTweet(enrichedAuctionCreated, project);
      break;

    case 'auction_bid':
      const enrichedBid = await enrichAuctionBidEvent(event, project);
      tweetText = formatAuctionBidTweet(enrichedBid, project);
      break;

    case 'sale':
      const enrichedSale = await enrichSaleEvent(event, project);
      tweetText = formatSaleTweet(enrichedSale, project);
      break;

    default:
      throw new Error(`Unknown event type`);
  }

  return {
    text: tweetText,
    imageUrl: buildImageUrl(project, event.tokenId),
    validation: validateTweetLength(tweetText),
  };
}
