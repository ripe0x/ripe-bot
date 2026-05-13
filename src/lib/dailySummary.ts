/**
 * Daily Summary
 *
 * Generates and posts a daily recap at 4:20pm ET.
 * Includes stats about machines, editions, and sales from the past 24 hours.
 */

import * as fs from 'fs';
import * as path from 'path';
import { getAllTokens, getAllEditions, getAllEditionMints, type PonderToken, type PonderEdition, type PonderEditionMint } from './ponderClient.js';
import { fetchImage } from './imageService.js';
import { createGridComposite } from './gridComposite.js';
import { getDisplayNameNoTwitter } from './ensResolver.js';
import { postTweet } from './twitterClient.js';
import { getClient } from './viemClient.js';
import type { Address } from 'viem';
import type { OpenSeaSale } from '../types.js';

const IMAGE_API_URL = process.env.TBAM_IMAGE_API_URL || 'https://tbam-api.fly.dev';
const DISPLAY_BASE_URL = 'https://tbam.ripe.wtf';
const OPENSEA_API_BASE = 'https://api.opensea.io/api/v2';
const OPENSEA_API_KEY = process.env.OPENSEA_API_KEY || '';
const TBAM_COLLECTION_SLUG = process.env.TBAM_COLLECTION_SLUG || 'to-be-a-machine';
const CHAIN_ID = parseInt(process.env.PONDER_CHAIN_ID || '1', 10);

// Mint window duration in minutes (69 minutes per window)
const MINT_WINDOW_MINUTES = 69;

interface ContractState {
  currentWindowId: string;
  queueLength: string;
  mintWindowClosesAt: string;
  isMachineOpen: boolean;
  totalSupply: string;
  lockedCount?: string;
  currentMintPrice: string;
  mintPrice: string;
  printRunOffset?: string; // Offset to subtract from windowId for display (fixes timing bug)
}

// Initial mint price in ETH
const INITIAL_MINT_PRICE_ETH = 0.0042;

interface DailySummaryData {
  // Machines (721 tokens)
  tokensMinted: PonderToken[];
  tokensSettled: PonderToken[]; // Tokens that got locked (became editions)
  totalSupply: number;
  totalLocked: number;
  settledRatio: string; // e.g., "45/120" or "37.5%"

  // Editions (1155)
  editionsCreated: PonderEdition[];
  editionMints: PonderEditionMint[];
  uniqueEditionCollectors: Set<string>;
  totalEditionsMintedToday: number; // Editions minted in this period
  totalEditionsMintedAllTime: number; // All editions ever minted
  editionsCurrentlyMinting: number; // Open mint windows

  // Sales
  salesCount: number;
  salesVolumeEth: number;
  salesTokenIds: string[]; // Unique token IDs sold in this period (newest first)
  floorPriceEth: number | null;

  // Contract state
  currentWindowId: number; // Raw window ID from contract
  displayWindowId: number; // Corrected window ID for display (after printRunOffset)
  queueLength: number;
  queueDurationFormatted: string;
  currentMintPriceEth: number;
  mintPriceMultiplier: number;
}

/**
 * Fetch sales from OpenSea for the given time period
 */
async function fetchSalesForPeriod(sinceTimestamp: number): Promise<OpenSeaSale[]> {
  if (!OPENSEA_API_KEY) {
    console.log('[DailySummary] Skipping sales: no OPENSEA_API_KEY');
    return [];
  }

  if (!TBAM_COLLECTION_SLUG) {
    console.log('[DailySummary] Skipping sales: no TBAM_COLLECTION_SLUG');
    return [];
  }

  // Skip for testnets
  if (CHAIN_ID === 11155111) {
    console.log('[DailySummary] Skipping sales: testnet');
    return [];
  }

  try {
    const url = `${OPENSEA_API_BASE}/events/collection/${TBAM_COLLECTION_SLUG}?event_type=sale&after=${sinceTimestamp}`;
    console.log(`[DailySummary] Fetching sales since ${sinceTimestamp}...`);

    const response = await fetch(url, {
      headers: {
        'X-API-KEY': OPENSEA_API_KEY,
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      console.warn(`[DailySummary] OpenSea API error: ${response.status} ${response.statusText}`);
      return [];
    }

    const data = (await response.json()) as { asset_events?: OpenSeaSale[] };
    const sales = data.asset_events || [];
    console.log(`[DailySummary] Found ${sales.length} sales from OpenSea`);

    return sales;
  } catch (error) {
    console.error('[DailySummary] Error fetching OpenSea sales:', error);
    return [];
  }
}

/**
 * Fetch contract state from tbam-api
 */
async function fetchContractState(): Promise<ContractState> {
  const response = await fetch(`${IMAGE_API_URL}/api/contract/state`);
  if (!response.ok) {
    throw new Error(`Failed to fetch contract state: ${response.status}`);
  }
  return response.json() as Promise<ContractState>;
}

/**
 * Fetch floor price from OpenSea collection stats
 */
async function fetchFloorPrice(): Promise<number | null> {
  if (!OPENSEA_API_KEY || !TBAM_COLLECTION_SLUG) return null;
  if (CHAIN_ID === 11155111) return null; // Skip testnet

  try {
    const url = `${OPENSEA_API_BASE}/collections/${TBAM_COLLECTION_SLUG}/stats`;
    const response = await fetch(url, {
      headers: {
        'X-API-KEY': OPENSEA_API_KEY,
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      console.warn(`[DailySummary] OpenSea stats error: ${response.status}`);
      return null;
    }

    const data = (await response.json()) as { total: { floor_price?: number; floor_price_symbol?: string } };
    const floor = data.total?.floor_price;
    if (floor !== undefined && floor !== null) {
      console.log(`[DailySummary] Floor price: ${floor} ETH`);
      return floor;
    }
    return null;
  } catch (error) {
    console.error('[DailySummary] Error fetching floor price:', error);
    return null;
  }
}

/**
 * Fetch the per-token price paid in the most recent mint transaction.
 * Used when queueLength === 0, where the contract resets currentMintPrice
 * to the base price and no longer reflects the last window's actual cost.
 * Returns null if no tokens exist or the on-chain lookup fails.
 */
async function fetchMostRecentMintPriceEth(
  tokens: PonderToken[],
  chainId: number
): Promise<number | null> {
  if (tokens.length === 0) return null;

  const mostRecent = tokens.reduce((best, t) => {
    const bestTs = parseInt(best.mintTimestamp, 10);
    const tTs = parseInt(t.mintTimestamp, 10);
    if (tTs > bestTs) return t;
    if (tTs === bestTs && parseInt(t.id, 10) > parseInt(best.id, 10)) return t;
    return best;
  }, tokens[0]!);

  const batchCount = tokens.filter(t => t.mintTxHash === mostRecent.mintTxHash).length;
  if (batchCount === 0) return null;

  try {
    const client = getClient(chainId);
    const tx = await client.getTransaction({ hash: mostRecent.mintTxHash as `0x${string}` });
    const perTokenWei = tx.value / BigInt(batchCount);
    return Number(perTokenWei) / 1e18;
  } catch (error) {
    console.warn('[DailySummary] Failed to fetch most recent mint tx:', error);
    return null;
  }
}

/**
 * Format queue duration as weeks/days/hours
 * Each token in queue = 69 minute mint window
 */
function formatQueueDuration(queueLength: number): string {
  if (queueLength === 0) return 'empty';

  // Each token in queue = 69 minute window
  const totalMinutes = queueLength * MINT_WINDOW_MINUTES;
  const totalHours = Math.floor(totalMinutes / 60);
  const weeks = Math.floor(totalHours / (24 * 7));
  const days = Math.floor((totalHours % (24 * 7)) / 24);
  const hours = totalHours % 24;

  const parts: string[] = [];
  if (weeks > 0) parts.push(`${weeks}w`);
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || parts.length === 0) parts.push(`${hours}h`);

  return parts.join(', ');
}

/**
 * Get the start of the current summary period.
 * @param hours - Number of hours to look back (default: 24)
 * @param endDate - End of the period (default: now)
 */
export function getSummaryPeriodStart(hours = 24, endDate?: Date): Date {
  const end = endDate || new Date();
  return new Date(end.getTime() - hours * 60 * 60 * 1000);
}

/**
 * Gather all data for the summary
 * @param periodHours - Number of hours to look back (default: 24)
 * @param periodEnd - End of the period (default: now). Use to query historical windows.
 */
export async function gatherDailySummaryData(periodHours = 24, periodEnd?: Date): Promise<DailySummaryData> {
  const end = periodEnd || new Date();
  const periodStart = getSummaryPeriodStart(periodHours, end);
  const periodStartTimestamp = Math.floor(periodStart.getTime() / 1000);
  const periodEndTimestamp = Math.floor(end.getTime() / 1000);

  console.log(`[DailySummary] Gathering data from ${periodStart.toISOString()} to ${end.toISOString()} (${periodHours}h)`);

  // Fetch all data in parallel
  const [tokens, editions, editionMints, contractState, sales, floorPriceEth] = await Promise.all([
    getAllTokens(),
    getAllEditions(),
    getAllEditionMints(),
    fetchContractState(),
    fetchSalesForPeriod(periodStartTimestamp),
    fetchFloorPrice(),
  ]);

  // Filter tokens minted in this period
  const tokensMinted = tokens.filter(t => {
    const mintTimestamp = parseInt(t.mintTimestamp, 10);
    return mintTimestamp >= periodStartTimestamp && mintTimestamp <= periodEndTimestamp;
  });

  // Filter tokens that got locked (settled) in this period
  // These are tokens that appear in editions created during this period
  const editionsCreated = editions.filter(e => {
    const startTimestamp = parseInt(e.startTimestamp, 10);
    return startTimestamp >= periodStartTimestamp && startTimestamp <= periodEndTimestamp;
  });

  const settledTokenIds = new Set(editionsCreated.map(e => e.id));
  const tokensSettled = tokens.filter(t => settledTokenIds.has(t.id));

  // Filter edition mints in this period
  const periodEditionMints = editionMints.filter(m => {
    const mintTimestamp = parseInt(m.timestamp, 10);
    return mintTimestamp >= periodStartTimestamp && mintTimestamp <= periodEndTimestamp;
  });

  // Calculate unique collectors and total minted
  const uniqueEditionCollectors = new Set(periodEditionMints.map(m => m.minter.toLowerCase()));
  const totalEditionsMintedToday = periodEditionMints.reduce(
    (sum, m) => sum + parseInt(m.amount, 10),
    0
  );

  // Calculate all-time edition mints
  const totalEditionsMintedAllTime = editionMints.reduce(
    (sum, m) => sum + parseInt(m.amount, 10),
    0
  );

  // Filter sales by end timestamp (OpenSea returns all after sinceTimestamp)
  const periodSales = periodEnd
    ? sales.filter(s => (s.event_timestamp || 0) <= periodEndTimestamp)
    : sales;

  // Calculate sales stats
  const salesCount = periodSales.length;
  let salesVolumeEth = 0;
  for (const sale of periodSales) {
    const decimals = sale.payment?.decimals || 18;
    const quantity = BigInt(sale.payment?.quantity || '0');
    salesVolumeEth += Number(quantity) / Math.pow(10, decimals);
  }

  // Collect unique tokenIds sold (preserves OpenSea's newest-first order)
  const seenSaleTokenIds = new Set<string>();
  const salesTokenIds: string[] = [];
  for (const sale of periodSales) {
    const tid = sale.nft?.identifier;
    if (tid && !seenSaleTokenIds.has(tid)) {
      seenSaleTokenIds.add(tid);
      salesTokenIds.push(tid);
    }
  }

  // Contract state
  const currentWindowId = parseInt(contractState.currentWindowId, 10);
  const printRunOffset = parseInt(contractState.printRunOffset || '0', 10);
  // Apply offset for display: if windowId > offset, subtract it
  const displayWindowId = currentWindowId > printRunOffset
    ? currentWindowId - printRunOffset
    : currentWindowId;
  const queueLength = parseInt(contractState.queueLength, 10);
  const queueDurationFormatted = formatQueueDuration(queueLength);

  // Mint price (convert from wei to ETH).
  // When queueLength === 0, the contract resets currentMintPrice to the base price,
  // so fall back to the per-token price paid in the most recent mint tx.
  const contractMintPriceWei = BigInt(contractState.currentMintPrice || contractState.mintPrice || '0');
  const contractMintPriceEth = Number(contractMintPriceWei) / 1e18;
  let currentMintPriceEth = contractMintPriceEth;
  if (queueLength === 0) {
    const recent = await fetchMostRecentMintPriceEth(tokens, CHAIN_ID);
    if (recent !== null && recent > 0) {
      currentMintPriceEth = recent;
    }
  }
  const mintPriceMultiplier = currentMintPriceEth / INITIAL_MINT_PRICE_ETH;

  // Calculate total supply and locked count
  const totalSupply = tokens.length;
  const totalLocked = tokens.filter(t => t.locked).length;
  const settledRatio = totalSupply > 0
    ? `${totalLocked}/${totalSupply} (${((totalLocked / totalSupply) * 100).toFixed(1)}%)`
    : '0/0';

  // Calculate editions currently minting (open windows)
  const now = Math.floor(Date.now() / 1000);
  const editionsCurrentlyMinting = editions.filter(e => {
    const openUntil = parseInt(e.openUntil, 10);
    return openUntil > now;
  }).length;

  return {
    tokensMinted,
    tokensSettled,
    totalSupply,
    totalLocked,
    settledRatio,
    editionsCreated,
    editionMints: periodEditionMints,
    uniqueEditionCollectors,
    totalEditionsMintedToday,
    totalEditionsMintedAllTime,
    editionsCurrentlyMinting,
    salesCount,
    salesVolumeEth,
    salesTokenIds,
    floorPriceEth,
    currentWindowId,
    displayWindowId,
    queueLength,
    queueDurationFormatted,
    currentMintPriceEth,
    mintPriceMultiplier,
  };
}

/**
 * Format large numbers with K/M suffix
 */
function formatNumber(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1)}M`;
  } else if (n >= 10_000) {
    return `${(n / 1_000).toFixed(1)}K`;
  } else if (n >= 1_000) {
    return n.toLocaleString();
  }
  return String(n);
}

// ============================================================================
// Daily Snapshot (for day-over-day floor price delta)
// ============================================================================

const DAILY_DATA_DIR = process.env.DATA_DIR || './data';
const DAILY_SNAPSHOT_FILE = path.join(DAILY_DATA_DIR, 'daily-snapshot.json');

interface DailySnapshot {
  postedAt: string;
  floorPriceEth: number | null;
}

function loadDailySnapshot(): DailySnapshot | null {
  try {
    if (fs.existsSync(DAILY_SNAPSHOT_FILE)) {
      const raw = fs.readFileSync(DAILY_SNAPSHOT_FILE, 'utf-8');
      return JSON.parse(raw) as DailySnapshot;
    }
  } catch (error) {
    console.warn('[DailySummary] Failed to load snapshot:', error);
  }
  return null;
}

function saveDailySnapshot(floorPriceEth: number | null): void {
  const snapshot: DailySnapshot = {
    postedAt: new Date().toISOString(),
    floorPriceEth,
  };
  try {
    const tmpFile = `${DAILY_SNAPSHOT_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(snapshot, null, 2));
    fs.renameSync(tmpFile, DAILY_SNAPSHOT_FILE);
    console.log('[DailySummary] Saved daily snapshot');
  } catch (error) {
    console.error('[DailySummary] Failed to save snapshot:', error);
  }
}

/**
 * Build the daily summary tweet text
 *
 * @param floorPricePctChange - Day-over-day floor price change as a percentage
 *   (e.g. 68.7 for +68.7%). Null if no prior snapshot or no current floor.
 */
export function buildDailySummaryTweet(
  data: DailySummaryData,
  floorPricePctChange: number | null = null
): string {
  const lines: string[] = ['TBAM Daily Recap', ''];

  // Machines section
  lines.push('Machines');
  if (data.tokensMinted.length > 0 || data.tokensSettled.length > 0) {
    const parts: string[] = [];
    if (data.tokensMinted.length > 0) parts.push(`${data.tokensMinted.length} minted`);
    if (data.tokensSettled.length > 0) parts.push(`${data.tokensSettled.length} settled`);
    lines.push(`• ${parts.join(', ')}`);
  }
  lines.push(`• ${data.settledRatio} settled`);

  // Mint Window section
  lines.push('');
  lines.push('Mint Window');
  // Format mint price with multiplier (show first, most important)
  const priceStr = data.currentMintPriceEth < 0.01
    ? data.currentMintPriceEth.toFixed(5)
    : data.currentMintPriceEth.toFixed(3);
  lines.push(`• Mint price: ${priceStr}Ξ (${data.mintPriceMultiplier.toFixed(1)}x)`);
  lines.push(`• Window #${data.displayWindowId}`);
  if (data.queueLength > 0) {
    lines.push(`• ${data.queueLength} queued (${data.queueDurationFormatted})`);
  } else {
    lines.push(`• None queued`);
  }

  // Editions section
  lines.push('');
  lines.push('Editions');
  if (data.editionsCreated.length > 0 || data.editionsCurrentlyMinting > 0) {
    const parts: string[] = [];
    if (data.editionsCreated.length > 0) parts.push(`${data.editionsCreated.length} new`);
    if (data.editionsCurrentlyMinting > 0) parts.push(`${data.editionsCurrentlyMinting} open`);
    lines.push(`• ${parts.join(', ')}`);
  }
  if (data.totalEditionsMintedToday > 0) {
    lines.push(`• ${formatNumber(data.totalEditionsMintedToday)} collected`);
  }
  lines.push(`• ${formatNumber(data.totalEditionsMintedAllTime)} total`);

  // Sales section
  if (data.salesCount > 0 || data.floorPriceEth !== null) {
    lines.push('');
    lines.push('Secondary');
    if (data.salesCount > 0) {
      lines.push(`• ${data.salesCount} sales for ${data.salesVolumeEth.toFixed(2)} ETH`);
    }
    if (data.floorPriceEth !== null) {
      const floorStr = data.floorPriceEth < 0.01
        ? data.floorPriceEth.toFixed(4)
        : data.floorPriceEth.toFixed(3);
      let floorDeltaStr = '';
      // Suppress when the rounded value would render as 0.0% — that's
      // visually noise, not signal.
      if (floorPricePctChange !== null && Math.abs(floorPricePctChange) >= 0.05) {
        const arrow = floorPricePctChange > 0 ? '↑' : '↓';
        const absPct = Math.abs(floorPricePctChange);
        floorDeltaStr = ` (${arrow}${absPct.toFixed(1)}%)`;
      }
      lines.push(`• floor ${floorStr}Ξ${floorDeltaStr}`);
    }
  }

  lines.push('');
  lines.push(DISPLAY_BASE_URL);

  return lines.join('\n');
}

/**
 * Create grid images for the daily summary
 * Returns up to 2 images: settled-or-sales grid (with sales as fallback when
 * nothing settled), and a separate new-editions grid.
 */
export async function createDailySummaryImages(
  data: DailySummaryData
): Promise<{ primaryGrid: Buffer | null; primaryGridKind: 'settled' | 'sales' | null; editionsGrid: Buffer | null }> {
  let primaryGrid: Buffer | null = null;
  let primaryGridKind: 'settled' | 'sales' | null = null;
  let editionsGrid: Buffer | null = null;

  // Create grid of settled tokens (721s that became editions)
  if (data.tokensSettled.length > 0) {
    console.log(`[DailySummary] Fetching ${data.tokensSettled.length} settled token images in parallel...`);
    const tokenResults = await Promise.all(
      data.tokensSettled.map(token => fetchImage(`${IMAGE_API_URL}/api/token/${token.id}`))
    );
    const tokenImages = tokenResults.filter((img): img is Buffer => img !== null);

    if (tokenImages.length > 0) {
      primaryGrid = await createGridComposite(tokenImages);
      primaryGridKind = 'settled';
      console.log(`[DailySummary] Created settled tokens grid with ${tokenImages.length} images`);
    }
  }

  // Fallback: if no settled tokens, show a grid of every unique token sold.
  // salesTokenIds is already deduped in gatherDailySummaryData.
  if (!primaryGrid && data.salesTokenIds.length > 0) {
    console.log(`[DailySummary] No settled tokens — falling back to sales grid (${data.salesTokenIds.length} unique tokens)`);
    const saleResults = await Promise.all(
      data.salesTokenIds.map(id => fetchImage(`${IMAGE_API_URL}/api/token/${id}`))
    );
    const saleImages = saleResults.filter((img): img is Buffer => img !== null);

    if (saleImages.length > 0) {
      primaryGrid = await createGridComposite(saleImages);
      primaryGridKind = 'sales';
      console.log(`[DailySummary] Created sales grid with ${saleImages.length} images`);
    }
  }

  // Create grid of new editions
  if (data.editionsCreated.length > 0) {
    console.log(`[DailySummary] Fetching ${data.editionsCreated.length} edition images in parallel...`);
    const editionResults = await Promise.all(
      data.editionsCreated.map(edition => fetchImage(`${IMAGE_API_URL}/api/token/edition/${edition.id}`))
    );
    const editionImages = editionResults.filter((img): img is Buffer => img !== null);

    if (editionImages.length > 0) {
      editionsGrid = await createGridComposite(editionImages);
      console.log(`[DailySummary] Created editions grid with ${editionImages.length} images`);
    }
  }

  return { primaryGrid, primaryGridKind, editionsGrid };
}

/**
 * Post the daily summary tweet
 *
 * @param options.updateSnapshot - When true, persists today's floor as the
 *   reference for tomorrow's delta. Only the scheduled daily run should set
 *   this — manual reposts/test triggers must leave the snapshot alone so they
 *   don't break the next day's comparison.
 */
export async function postDailySummary(
  options: { updateSnapshot?: boolean } = {}
): Promise<{ success: boolean; tweetId?: string; error?: string }> {
  const { updateSnapshot = false } = options;
  try {
    console.log('[DailySummary] Starting daily summary generation...');

    // Gather data
    const data = await gatherDailySummaryData();

    console.log(`[DailySummary] Data gathered:`);
    console.log(`  - Tokens minted: ${data.tokensMinted.length}`);
    console.log(`  - Tokens settled: ${data.tokensSettled.length}`);
    console.log(`  - Editions created: ${data.editionsCreated.length}`);
    console.log(`  - Edition mints today: ${data.totalEditionsMintedToday}`);
    console.log(`  - Edition mints all-time: ${data.totalEditionsMintedAllTime}`);
    console.log(`  - Unique collectors: ${data.uniqueEditionCollectors.size}`);
    console.log(`  - Current window: #${data.displayWindowId} (raw: ${data.currentWindowId})`);
    console.log(`  - Queue length: ${data.queueLength} (${data.queueDurationFormatted})`);

    // Check if there's anything to report
    const hasActivity =
      data.tokensMinted.length > 0 ||
      data.tokensSettled.length > 0 ||
      data.totalEditionsMintedToday > 0 ||
      data.salesCount > 0;

    if (!hasActivity) {
      console.log('[DailySummary] No activity to report, skipping post');
      return { success: true };
    }

    // Compute floor-price day-over-day percent change from prior snapshot, if any
    const priorSnapshot = loadDailySnapshot();
    let floorPricePctChange: number | null = null;
    if (
      priorSnapshot &&
      priorSnapshot.floorPriceEth !== null &&
      priorSnapshot.floorPriceEth > 0 &&
      data.floorPriceEth !== null
    ) {
      floorPricePctChange =
        ((data.floorPriceEth - priorSnapshot.floorPriceEth) /
          priorSnapshot.floorPriceEth) *
        100;
      console.log(
        `[DailySummary] Floor change: ${data.floorPriceEth} vs ${priorSnapshot.floorPriceEth} = ${floorPricePctChange.toFixed(2)}% (since ${priorSnapshot.postedAt})`
      );
    } else if (!priorSnapshot) {
      console.log('[DailySummary] No prior snapshot, skipping floor change');
    }

    // Build tweet text
    const text = buildDailySummaryTweet(data, floorPricePctChange);
    console.log(`[DailySummary] Tweet text:\n${text}`);

    // Create images
    const { primaryGrid, primaryGridKind, editionsGrid } = await createDailySummaryImages(data);

    // Prepare media
    const mediaBuffers: Buffer[] = [];
    const altTexts: string[] = [];

    if (primaryGrid) {
      mediaBuffers.push(primaryGrid);
      if (primaryGridKind === 'settled') {
        altTexts.push(`${data.tokensSettled.length} TBAM tokens settled today`);
      } else {
        altTexts.push(`${data.salesTokenIds.length} TBAM tokens sold on secondary today`);
      }
    }

    if (editionsGrid) {
      mediaBuffers.push(editionsGrid);
      altTexts.push(`${data.editionsCreated.length} new TBAM editions created today`);
    }

    // Post tweet
    const result = await postTweet({
      text,
      mediaBuffers: mediaBuffers.length > 0 ? mediaBuffers : undefined,
      altTexts: altTexts.length > 0 ? altTexts : undefined,
    });

    if (result.success) {
      console.log(`[DailySummary] Posted daily summary (tweet: ${result.tweetId})`);
      if (updateSnapshot) {
        // Scheduled run: overwrite yesterday's reading with today's
        saveDailySnapshot(data.floorPriceEth);
      } else if (!priorSnapshot) {
        // Manual run with no prior snapshot: seed it so the next scheduled
        // run has something to compare against
        console.log('[DailySummary] Manual run — seeding initial snapshot');
        saveDailySnapshot(data.floorPriceEth);
      } else {
        console.log('[DailySummary] Manual run — leaving snapshot untouched');
      }
      return { success: true, tweetId: result.tweetId };
    } else {
      console.error(`[DailySummary] Failed to post:`, result.error);
      return { success: false, error: result.error };
    }
  } catch (error) {
    console.error('[DailySummary] Error:', error);
    return { success: false, error: String(error) };
  }
}

// ============================================================================
// Weekly Summary with Week-over-Week Comparison
// ============================================================================

const WEEKLY_DATA_DIR = process.env.DATA_DIR || './data';
const WEEKLY_SNAPSHOT_FILE = path.join(WEEKLY_DATA_DIR, 'weekly-snapshot.json');

interface WeeklySnapshot {
  postedAt: string;
  totalLocked: number;
  totalSupply: number;
  currentMintPriceEth: number;
  queueLength: number;
  displayWindowId: number;
  totalEditionsMintedAllTime: number;
  floorPriceEth: number | null;
}

interface WeeklyComparison {
  // Activity deltas (from comparing this week vs last week query)
  mintsDelta: number | null;
  settledDelta: number | null;
  editionsCreatedDelta: number | null;
  editionsMintedDelta: number | null;
  salesCountDelta: number | null;
  // State deltas (from saved snapshot, null if no snapshot)
  queueDelta: number | null;
  floorPriceDelta: number | null;
}

function loadWeeklySnapshot(): WeeklySnapshot | null {
  try {
    if (fs.existsSync(WEEKLY_SNAPSHOT_FILE)) {
      const raw = fs.readFileSync(WEEKLY_SNAPSHOT_FILE, 'utf-8');
      return JSON.parse(raw) as WeeklySnapshot;
    }
  } catch (error) {
    console.warn('[WeeklySummary] Failed to load snapshot:', error);
  }
  return null;
}

function saveWeeklySnapshot(data: DailySummaryData): void {
  const snapshot: WeeklySnapshot = {
    postedAt: new Date().toISOString(),
    totalLocked: data.totalLocked,
    totalSupply: data.totalSupply,
    currentMintPriceEth: data.currentMintPriceEth,
    queueLength: data.queueLength,
    displayWindowId: data.displayWindowId,
    totalEditionsMintedAllTime: data.totalEditionsMintedAllTime,
    floorPriceEth: data.floorPriceEth,
  };

  try {
    const tmpFile = `${WEEKLY_SNAPSHOT_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(snapshot, null, 2));
    fs.renameSync(tmpFile, WEEKLY_SNAPSHOT_FILE);
    console.log('[WeeklySummary] Saved weekly snapshot');
  } catch (error) {
    console.error('[WeeklySummary] Failed to save snapshot:', error);
  }
}

/**
 * Format a delta as compact inline string: " (↑12)" or " (↓3)" or ""
 */
function formatDelta(delta: number | null): string {
  if (delta === null || delta === 0) return '';
  const arrow = delta > 0 ? '↑' : '↓';
  const absVal = Math.abs(delta);
  return ` (${arrow}${formatNumber(absVal)})`;
}

/**
 * Build the weekly summary tweet text with optional deltas
 */
export function buildWeeklySummaryTweet(data: DailySummaryData, comparison?: WeeklyComparison): string {
  const lines: string[] = ['TBAM Weekly Recap', ''];

  // Machines section
  if (data.tokensMinted.length > 0 || data.tokensSettled.length > 0) {
    const parts: string[] = [];
    if (data.tokensMinted.length > 0) {
      parts.push(`${data.tokensMinted.length} minted${formatDelta(comparison?.mintsDelta ?? null)}`);
    }
    if (data.tokensSettled.length > 0) {
      parts.push(`${data.tokensSettled.length} settled${formatDelta(comparison?.settledDelta ?? null)}`);
    }
    lines.push(parts.join(', '));
  }
  lines.push(`${data.settledRatio} settled`);

  // Mint state
  const priceStr = data.currentMintPriceEth < 0.01
    ? data.currentMintPriceEth.toFixed(5)
    : data.currentMintPriceEth.toFixed(3);
  lines.push(`${priceStr}Ξ (${data.mintPriceMultiplier.toFixed(1)}x) · Window #${data.displayWindowId}`);
  if (data.queueLength > 0) {
    lines.push(`${data.queueLength} queued${formatDelta(comparison?.queueDelta ?? null)} (${data.queueDurationFormatted})`);
  }

  // Editions section
  lines.push('');
  if (data.editionsCreated.length > 0 || data.editionsCurrentlyMinting > 0) {
    const parts: string[] = [];
    if (data.editionsCreated.length > 0) {
      parts.push(`${data.editionsCreated.length} new editions${formatDelta(comparison?.editionsCreatedDelta ?? null)}`);
    }
    if (data.editionsCurrentlyMinting > 0) parts.push(`${data.editionsCurrentlyMinting} open`);
    lines.push(parts.join(', '));
  }
  if (data.totalEditionsMintedToday > 0) {
    lines.push(`${formatNumber(data.totalEditionsMintedToday)} collected · ${formatNumber(data.totalEditionsMintedAllTime)} total`);
  } else {
    lines.push(`${formatNumber(data.totalEditionsMintedAllTime)} editions total`);
  }

  // Secondary section
  if (data.salesCount > 0 || data.floorPriceEth !== null) {
    lines.push('');
    const secondaryParts: string[] = [];
    if (data.salesCount > 0) {
      secondaryParts.push(`${data.salesCount} sales for ${data.salesVolumeEth.toFixed(2)} ETH`);
    }
    if (data.floorPriceEth !== null) {
      const floorStr = data.floorPriceEth < 0.01
        ? data.floorPriceEth.toFixed(4)
        : data.floorPriceEth.toFixed(3);
      const floorDelta = comparison?.floorPriceDelta ?? null;
      let floorDeltaStr = '';
      if (floorDelta !== null && floorDelta !== 0) {
        const arrow = floorDelta > 0 ? '↑' : '↓';
        const absDelta = Math.abs(floorDelta);
        const deltaStr = absDelta < 0.01 ? absDelta.toFixed(4) : absDelta.toFixed(3);
        floorDeltaStr = ` (${arrow}${deltaStr})`;
      }
      secondaryParts.push(`floor ${floorStr}Ξ${floorDeltaStr}`);
    }
    lines.push(secondaryParts.join(' · '));
  }

  lines.push('');
  lines.push(DISPLAY_BASE_URL);

  return lines.join('\n');
}

/**
 * Post the weekly summary tweet (7-day window) with week-over-week comparison
 */
export async function postWeeklySummary(): Promise<{ success: boolean; tweetId?: string; error?: string }> {
  try {
    console.log('[WeeklySummary] Starting weekly summary generation...');

    // Gather this week's data (last 7 days)
    const data = await gatherDailySummaryData(168);

    console.log(`[WeeklySummary] This week: ${data.tokensMinted.length} minted, ${data.tokensSettled.length} settled, ${data.editionsCreated.length} editions, ${data.totalEditionsMintedToday} collected, ${data.salesCount} sales`);

    // Check if there's anything to report
    const hasActivity =
      data.tokensMinted.length > 0 ||
      data.tokensSettled.length > 0 ||
      data.totalEditionsMintedToday > 0 ||
      data.salesCount > 0;

    if (!hasActivity) {
      console.log('[WeeklySummary] No activity to report, skipping post');
      return { success: true };
    }

    // Gather last week's data (7-14 days ago) for activity comparison
    const lastWeekEnd = new Date(Date.now() - 168 * 60 * 60 * 1000);
    let comparison: WeeklyComparison | undefined;

    try {
      const lastWeekData = await gatherDailySummaryData(168, lastWeekEnd);
      console.log(`[WeeklySummary] Last week: ${lastWeekData.tokensMinted.length} minted, ${lastWeekData.tokensSettled.length} settled, ${lastWeekData.editionsCreated.length} editions, ${lastWeekData.totalEditionsMintedToday} collected, ${lastWeekData.salesCount} sales`);

      comparison = {
        mintsDelta: data.tokensMinted.length - lastWeekData.tokensMinted.length,
        settledDelta: data.tokensSettled.length - lastWeekData.tokensSettled.length,
        editionsCreatedDelta: data.editionsCreated.length - lastWeekData.editionsCreated.length,
        editionsMintedDelta: data.totalEditionsMintedToday - lastWeekData.totalEditionsMintedToday,
        salesCountDelta: data.salesCount - lastWeekData.salesCount,
        queueDelta: null,
        floorPriceDelta: null,
      };

      // Load snapshot for state deltas
      const snapshot = loadWeeklySnapshot();
      if (snapshot) {
        comparison.queueDelta = data.queueLength - snapshot.queueLength;
        if (snapshot.floorPriceEth !== null && data.floorPriceEth !== null) {
          comparison.floorPriceDelta = data.floorPriceEth - snapshot.floorPriceEth;
        }
      }
    } catch (error) {
      console.warn('[WeeklySummary] Failed to gather last week data for comparison:', error);
    }

    // Build tweet text
    const text = buildWeeklySummaryTweet(data, comparison);
    console.log(`[WeeklySummary] Tweet text (${text.length} chars):\n${text}`);

    // Create images (parallel fetch now — should be fast enough)
    const { primaryGrid, primaryGridKind, editionsGrid } = await createDailySummaryImages(data);

    const mediaBuffers: Buffer[] = [];
    const altTexts: string[] = [];

    if (primaryGrid) {
      mediaBuffers.push(primaryGrid);
      if (primaryGridKind === 'settled') {
        altTexts.push(`${data.tokensSettled.length} TBAM tokens settled this week`);
      } else {
        altTexts.push(`${data.salesTokenIds.length} TBAM tokens sold on secondary this week`);
      }
    }

    if (editionsGrid) {
      mediaBuffers.push(editionsGrid);
      altTexts.push(`${data.editionsCreated.length} new TBAM editions created this week`);
    }

    // Post tweet
    const result = await postTweet({
      text,
      mediaBuffers: mediaBuffers.length > 0 ? mediaBuffers : undefined,
      altTexts: altTexts.length > 0 ? altTexts : undefined,
    });

    if (result.success) {
      // Save snapshot for next week's state comparison
      saveWeeklySnapshot(data);
      console.log(`[WeeklySummary] Posted weekly summary (tweet: ${result.tweetId})`);
      return { success: true, tweetId: result.tweetId };
    } else {
      console.error(`[WeeklySummary] Failed to post:`, result.error);
      return { success: false, error: result.error };
    }
  } catch (error) {
    console.error('[WeeklySummary] Error:', error);
    return { success: false, error: String(error) };
  }
}
