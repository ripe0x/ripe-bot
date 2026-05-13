/**
 * Tweet formatters.
 *
 * One `format*Tweet` function per event type. Each takes an enriched event
 * + the project config and returns the tweet text. Templates are
 * intentionally not data-driven (string interpolation, no DSL) because
 * tweets have idiosyncratic character budgets, line breaks, and emoji
 * conventions per project — easier to read each function than to build a
 * mini language.
 *
 * Keep tweet length under 280 chars including auto-appended URLs.
 * `validateTweetLength` at the bottom of this file does a sanity check.
 */
import type {
  EnrichedMintEvent,
  EnrichedAuctionCreatedEvent,
  EnrichedAuctionBidEvent,
  EnrichedAuctionSettledEvent,
  EnrichedSaleEvent,
  EnrichedEditionCreatedEvent,
  EnrichedEditionMintEvent,
  ProjectConfig,
} from '../types.js';
import { formatTimeRemaining, buildTokenUrl, formatDuration } from './templateHelpers.js';

/**
 * Get the short name for a project (e.g., "TBAM" from "To Be A Machine")
 */
function getProjectShortName(project: ProjectConfig): string {
  // Use project ID uppercase as short name, or could add shortName to config
  return project.id.toUpperCase();
}

/**
 * Generate tweet text for a mint event
 *
 * Format: "TBAM 42 minted by @alice\n\nowns X TBAM\n\nhttps://tbam.art/42"
 */
export function formatMintTweet(event: EnrichedMintEvent, project: ProjectConfig): string {
  const shortName = getProjectShortName(project);
  const tokenUrl = buildTokenUrl(project.display.baseUrl, project.display.tokenPath, event.tokenId);

  const ownershipLine = event.ownershipCount
    ? `\n\nowns ${event.ownershipCount} ${shortName}`
    : '';

  return `${shortName} ${event.tokenId} minted by ${event.toResolved.displayName}${ownershipLine}

${tokenUrl}`;
}

/**
 * Generate tweet text for an auction created event
 *
 * Format: "new TBAM auction\n\nTBAM 42 is up for auction\nreserve 0.1 ETH\n\nhttps://tbam.art/42"
 */
export function formatAuctionCreatedTweet(event: EnrichedAuctionCreatedEvent, project: ProjectConfig): string {
  const shortName = getProjectShortName(project);
  const auctionUrl = `${project.display.baseUrl}/auction`;

  const lines: string[] = [];

  // Header
  lines.push(`new ${shortName} auction`);
  lines.push('');

  // Token info
  lines.push(`${shortName} ${event.tokenId} is up for auction`);

  // Reserve price if set
  if (event.reservePrice > 0n) {
    lines.push(`reserve ${event.formattedReservePrice} ETH`);
  }

  // URL
  lines.push('');
  lines.push(auctionUrl);

  return lines.join('\n');
}

/**
 * Generate tweet text for an auction bid event
 *
 * Format: "TBAM 42 bid 1.5 ETH by @alice\n2h 15m remaining\n\nhttps://tbam.art/42"
 */
export function formatAuctionBidTweet(event: EnrichedAuctionBidEvent, project: ProjectConfig): string {
  const shortName = getProjectShortName(project);
  const auctionUrl = `${project.display.baseUrl}/auction`;
  const timeRemaining = formatTimeRemaining(event.endTime);

  let lines: string[] = [];

  // Main line: "TBAM 42 bid 1.5 ETH by @alice"
  lines.push(`${shortName} ${event.tokenId} bid ${event.formattedAmount} ETH by ${event.bidderResolved.displayName}`);

  // Time remaining on its own line (if applicable)
  if (timeRemaining && timeRemaining !== 'ended') {
    lines.push(timeRemaining + ' remaining');
  }

  // Extended notice
  if (event.extended) {
    lines.push('(auction extended)');
  }

  // URL separated by blank line
  lines.push('');
  lines.push(auctionUrl);

  return lines.join('\n');
}

/**
 * Generate tweet text for an auction settled event
 *
 * Format: "TBAM 0 auction won by @alice for 2.5 ETH!\n\nMinting is now open\n\nhttps://tbam.art"
 */
export function formatAuctionSettledTweet(event: EnrichedAuctionSettledEvent, project: ProjectConfig): string {
  const shortName = getProjectShortName(project);

  return `${shortName} ${event.tokenId} auction won by ${event.winnerResolved.displayName} for ${event.formattedAmount} ETH!

Minting is now open

${project.display.baseUrl}`;
}

/**
 * Generate tweet text for a sale event
 *
 * Format: "TBAM 42 acquired for 2.5 ETH by @alice"
 * Note: No URL for sales (following LESS pattern), no seller mentioned
 */
export function formatSaleTweet(event: EnrichedSaleEvent, project: ProjectConfig): string {
  const shortName = getProjectShortName(project);
  const priceNum = Number(event.price) / 1e18;
  const priceFormatted = formatEthValue(priceNum);

  return `${shortName} ${event.tokenId} acquired for ${priceFormatted} ${event.currency} by ${event.buyerResolved.displayName}`;
}

/**
 * Format ETH value - remove trailing zeros
 * 2.5000 -> "2.5", 1.0000 -> "1"
 */
function formatEthValue(value: number, decimals = 4): string {
  const fixed = value.toFixed(decimals);
  // Remove trailing zeros and unnecessary decimal point
  return fixed.replace(/\.?0+$/, '');
}

/**
 * Generate alt text for an image
 */
export function generateAltText(
  eventType: 'mint' | 'auction_created' | 'auction_bid' | 'sale',
  projectName: string,
  tokenId: string
): string {
  return `${projectName} ${tokenId}`;
}

/**
 * Validate tweet length
 */
export function validateTweetLength(text: string): {
  valid: boolean;
  length: number;
  remaining: number;
} {
  const length = text.length;
  return {
    valid: length <= 280,
    length,
    remaining: 280 - length,
  };
}

/**
 * Format a batch of mints into a single tweet (for bursts of activity)
 *
 * Format: "TBAM 42, 43, 44 minted by @alice\n\nowns X TBAM\n\nhttps://tbam.art"
 */
export function formatBatchMintTweet(
  events: EnrichedMintEvent[],
  project: ProjectConfig
): string {
  if (events.length === 0) {
    throw new Error('No events to format');
  }

  if (events.length === 1) {
    return formatMintTweet(events[0]!, project);
  }

  const shortName = getProjectShortName(project);
  const tokenIds = events.map((e) => e.tokenId).join(', ');
  // Use the first event's minter display name (batch mints are from same minter)
  const minterName = events[0]!.toResolved.displayName;
  // Use ownership count from the last event (most recent count after all mints)
  const lastEvent = events[events.length - 1]!;
  const ownershipLine = lastEvent.ownershipCount
    ? `\n\nowns ${lastEvent.ownershipCount} ${shortName}`
    : '';

  // For batch mints, link to main site
  return `${shortName} ${tokenIds} minted by ${minterName}${ownershipLine}

${project.display.baseUrl}`;
}

/**
 * Format a batch of sales into a single tweet
 *
 * Format: "TBAM 42, 43, 44 acquired for 5.5 ETH by @alice"
 */
export function formatBatchSaleTweet(
  events: EnrichedSaleEvent[],
  project: ProjectConfig
): string {
  if (events.length === 0) {
    throw new Error('No events to format');
  }

  if (events.length === 1) {
    return formatSaleTweet(events[0]!, project);
  }

  const shortName = getProjectShortName(project);

  // Calculate total value
  const totalValue = events.reduce((sum, e) => sum + e.price, 0n);
  const totalEth = Number(totalValue) / 1e18;
  const priceFormatted = formatEthValue(totalEth);

  const tokenIds = events.map((e) => e.tokenId).join(', ');
  const currency = events[0]!.currency;
  const buyer = events[0]!.buyerResolved.displayName;

  return `${shortName} ${tokenIds} acquired for ${priceFormatted} ${currency} by ${buyer}`;
}

/**
 * Generate tweet text for an exhibit settlement (settled via exhibition contract)
 *
 * Format: "TBAM 42 settled by @alice at OCCUPY NODE\n\nEdition mint open for 24 hours\n\nhttps://tbam.ripe.wtf/editions/42"
 */
export function formatExhibitSettledTweet(
  tokenId: string,
  settlerDisplayName: string,
  editionUrl: string,
  project: ProjectConfig
): string {
  const shortName = getProjectShortName(project);

  return `${shortName} ${tokenId} settled by ${settlerDisplayName} at OCCUPY NODE

Edition mint open for 24 hours

${editionUrl}`;
}

/**
 * Generate tweet text for an edition created event (token locked/settled)
 *
 * Format: "TBAM 42 settled by @alice\n\nEdition mint open for 24 hours\n\nhttps://tbam.art/editions/42"
 */
export function formatEditionCreatedTweet(
  event: EnrichedEditionCreatedEvent,
  project: ProjectConfig
): string {
  const shortName = getProjectShortName(project);

  return `${shortName} ${event.tokenId} settled by ${event.printerResolved.displayName}

Edition mint open for ${event.formattedDuration}

${event.editionUrl}`;
}

/**
 * Generate tweet text for a mint window opened event (queued window becomes active)
 *
 * Format: "TBAM Edition 42 mint window is now open!\n\n24 hours to mint\n\nhttps://tbam.art/editions/42"
 */
export function formatWindowOpenTweet(
  editionId: string,
  printerDisplayName: string,
  editionUrl: string,
  durationSeconds: number,
  project: ProjectConfig
): string {
  const shortName = getProjectShortName(project);
  const duration = formatDuration(durationSeconds);

  return `${shortName} Edition ${editionId} mint window is now open!

${duration} to mint

${editionUrl}`;
}

/**
 * Generate tweet text for when the Machine's mint window ends.
 *
 * Format (with mints):
 *   "TBAM mint window 1,136 ended
 *
 *    3 minted:
 *    TBAM #42 by alice.eth
 *    TBAM #43 by bob.eth
 *    TBAM #44 by 0x1234...5678"
 *
 * Format (no mints):
 *   "TBAM mint window 1,136 ended
 *
 *    0 minted"
 *
 * The list is capped at MAX_LISTED entries; any overflow shows "+N more".
 * If the rendered tweet would exceed 280 chars we further trim from the
 * bottom of the list.
 */
export function formatMachineWindowEndedTweet(
  displayWindowId: number,
  project: ProjectConfig,
  mints: Array<{ tokenId: string; minterDisplayName: string }> = []
): string {
  const shortName = getProjectShortName(project);
  const header = `${shortName} mint window ${displayWindowId.toLocaleString('en-US')} ended`;
  const total = mints.length;

  if (total === 0) {
    return `${header}

0 minted`;
  }

  const MAX_LISTED = 5;
  const TWEET_LIMIT = 280;

  const mintLine = (m: { tokenId: string; minterDisplayName: string }) =>
    `${shortName} #${m.tokenId} by ${m.minterDisplayName}`;

  let listed = Math.min(MAX_LISTED, total);
  let text = renderEndedTweet(header, total, mints, listed, mintLine);

  // Defensive trim if display names are unusually long
  while (text.length > TWEET_LIMIT && listed > 1) {
    listed -= 1;
    text = renderEndedTweet(header, total, mints, listed, mintLine);
  }
  return text;
}

function renderEndedTweet(
  header: string,
  total: number,
  mints: Array<{ tokenId: string; minterDisplayName: string }>,
  listed: number,
  mintLine: (m: { tokenId: string; minterDisplayName: string }) => string
): string {
  const lines = mints.slice(0, listed).map(mintLine);
  const remaining = total - listed;
  if (remaining > 0) {
    lines.push(`+${remaining} more`);
  }
  return `${header}

${total} minted:
${lines.join('\n')}`;
}

/**
 * Generate tweet text for when a new Machine mint window opens after an
 * idle period (WindowOpened event — machine reactivates from idle).
 *
 * Format (enriched):
 *   "TBAM #42 settled by alice.eth
 *
 *    TBAM mint window 1,136 now open for 69 minutes at 0.0042Ξ
 *
 *    tbam.ripe.wtf"
 *
 * Fallbacks when `settled` is omitted (couldn't identify the settled token)
 * and/or when `mintPriceEth <= 0` (price unavailable).
 */
export function formatMachineWindowOpenedTweet(
  displayWindowId: number,
  windowDurationSeconds: number,
  mintPriceEth: number,
  project: ProjectConfig,
  settled?: { tokenId: string; settlerDisplayName: string }
): string {
  const shortName = getProjectShortName(project);
  const minutes = Math.round(windowDurationSeconds / 60);
  const priceSuffix = mintPriceEth > 0
    ? ` at ${mintPriceEth < 0.01 ? mintPriceEth.toFixed(5) : mintPriceEth.toFixed(3)}Ξ`
    : '';
  const windowLine = `${shortName} mint window ${displayWindowId.toLocaleString('en-US')} now open for ${minutes} minutes${priceSuffix}`;
  const url = 'tbam.ripe.wtf';

  if (settled) {
    return `${shortName} #${settled.tokenId} settled by ${settled.settlerDisplayName}

${windowLine}

${url}`;
  }

  return `${windowLine}

${url}`;
}

/**
 * Generate tweet text for an edition mint event
 *
 * Format: "@alice minted 3 editions of TBAM 42 (created by @bob)\n\nhttps://tbam.art/editions/42"
 */
export function formatEditionMintTweet(
  event: EnrichedEditionMintEvent,
  project: ProjectConfig
): string {
  const shortName = getProjectShortName(project);
  const plural = event.amount > 1 ? 's' : '';

  return `${event.minterResolved.displayName} minted ${event.amount} edition${plural} of ${shortName} ${event.tokenId} (created by ${event.printerResolved.displayName})

${event.editionUrl}`;
}

// ============================================================================
// Value Discovery Templates
// ============================================================================

/**
 * Generate tweet text for a Value Discovery spread epoch closed event
 *
 * Format:
 * Spread 3 closed
 * peaked 199.9% → closed 0.8%
 *
 * auction now live
 *
 * https://value.ripe.wtf/spreads/4
 */
export function formatValueDiscoveryEpochClosed(
  spreadNumber: number,
  closerName: string,
  closingSpreadBps: number,
  peakSpreadBps?: number
): string {
  // Token ID is spread + 1 (Spread 1 = Token 2, etc.)
  const tokenId = spreadNumber + 1;
  const tokenUrl = `https://value.ripe.wtf/spreads/${tokenId}`;

  // Convert basis points to percentage (500 bps = 5%)
  const closingPercent = (closingSpreadBps / 100).toFixed(1).replace(/\.0$/, '');

  let spreadLine: string;
  if (peakSpreadBps && peakSpreadBps > closingSpreadBps) {
    const peakPercent = (peakSpreadBps / 100).toFixed(1).replace(/\.0$/, '');
    spreadLine = `peaked ${peakPercent}% → closed ${closingPercent}%`;
  } else {
    spreadLine = `closed at ${closingPercent}%`;
  }

  return `Spread ${spreadNumber} closed by ${closerName}
${spreadLine}

auction now live

${tokenUrl}`;
}

/**
 * Generate tweet text for a Value Discovery auction bid event
 *
 * Format:
 * new bid on "Spread 1"
 * 0.5 eth by name.eth
 *
 * auction ends
 * X hours Y minutes
 *
 * https://value.ripe.wtf/spreads/tokenId
 */
export function formatValueDiscoveryBid(
  tokenId: string,
  bidderName: string,
  ethAmount: string,
  auctionEndTime: number | null // Unix timestamp
): string {
  // Token 2 = Spread 1, Token 3 = Spread 2, etc.
  const spreadNumber = Number(tokenId) - 1;

  let tweet = `new bid on Spread ${spreadNumber}
${ethAmount} eth by ${bidderName}`;

  // Add auction end time if available
  if (auctionEndTime) {
    const timeRemaining = formatAuctionTimeRemaining(auctionEndTime);
    if (timeRemaining) {
      tweet += `

auction ends
${timeRemaining}`;
    }
  }

  // Project URL
  const tokenUrl = `https://value.ripe.wtf/spreads/${tokenId}`;
  tweet += `

${tokenUrl}`;

  return tweet;
}

/**
 * Format auction time remaining as "X days Y hours Z minutes", "X hours Y minutes", or "X minutes"
 */
function formatAuctionTimeRemaining(endTime: number): string | null {
  const now = Math.floor(Date.now() / 1000);
  const remaining = endTime - now;

  if (remaining <= 0) return null;

  const days = Math.floor(remaining / 86400);
  const hours = Math.floor((remaining % 86400) / 3600);
  const minutes = Math.floor((remaining % 3600) / 60);

  if (days > 0) {
    return `${days} day${days !== 1 ? 's' : ''} ${hours} hour${hours !== 1 ? 's' : ''} ${minutes} minute${minutes !== 1 ? 's' : ''}`;
  }
  if (hours > 0) {
    return `${hours} hour${hours !== 1 ? 's' : ''} ${minutes} minute${minutes !== 1 ? 's' : ''}`;
  }
  return `${minutes} minute${minutes !== 1 ? 's' : ''}`;
}

/**
 * Generate tweet text for a Value Discovery auction reminder (2 hours remaining)
 *
 * Format:
 * Spread 1 auction
 * X hours Y minutes remaining
 *
 * current high bid
 * 0.5 eth by name.eth
 *
 * https://value.ripe.wtf/spreads/tokenId
 */
export function formatValueDiscoveryAuctionReminder(
  tokenId: string,
  auctionEndTime: number,
  highBidAmount: string,
  highBidderName: string
): string {
  const spreadNumber = Number(tokenId) - 1;
  const timeRemaining = formatAuctionTimeRemaining(auctionEndTime) || '0 minutes';

  const tokenUrl = `https://value.ripe.wtf/spreads/${tokenId}`;

  return `Spread ${spreadNumber} auction
${timeRemaining} remaining

current high bid
${highBidAmount} eth by ${highBidderName}

${tokenUrl}`;
}

/**
 * Generate tweet text for a Value Discovery auction ended event
 *
 * Format:
 * Spread 1 auction ended
 *
 * winning bid
 * 0.69 eth by name.eth
 *
 * https://value.ripe.wtf/spreads/tokenId
 */
export function formatValueDiscoveryAuctionEnded(
  tokenId: string,
  winningBidAmount: string,
  winnerName: string
): string {
  const spreadNumber = Number(tokenId) - 1;
  const tokenUrl = `https://value.ripe.wtf/spreads/${tokenId}`;

  return `Spread ${spreadNumber} auction ended

winning bid
${winningBidAmount} eth by ${winnerName}

${tokenUrl}`;
}

/**
 * Generate tweet text for a spread change event (>1% change)
 *
 * Format:
 * spread widened from 2.5% to 4.1%
 *
 * https://value.ripe.wtf
 */
export function formatSpreadChangeTweet(
  prevSpreadBps: number,
  newSpreadBps: number
): string {
  // Convert bps to percentage, remove trailing .0
  const prevPercent = (prevSpreadBps / 100).toFixed(1).replace(/\.0$/, '');
  const newPercent = (newSpreadBps / 100).toFixed(1).replace(/\.0$/, '');
  const direction = newSpreadBps > prevSpreadBps ? 'widened' : 'tightened';

  return `spread ${direction} from ${prevPercent}% to ${newPercent}%

https://value.ripe.wtf`;
}

// ============================================================================
// Distribution Auction Templates
// ============================================================================

const DIST_URL = 'https://distributed.ripe.wtf';

/**
 * Format RIPE token amount with comma separators
 * e.g., 10000000000000000000000n (10,000 RIPE) → "10,000"
 */
export function formatRipeAmount(amount: bigint): string {
  // RIPE has 18 decimals
  const whole = amount / 10n ** 18n;
  const wholeStr = whole.toString();
  // Add comma separators
  return wholeStr.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Generate tweet text for a distribution auction created event
 *
 * Format:
 * new distribution auction
 *
 * Distribution 5 is up for auction
 * reserve 10,000 $ripe
 *
 * https://distributed.ripe.wtf
 */
export function formatDistributionAuctionCreated(
  distributionId: string,
  reservePrice: bigint
): string {
  const formattedReserve = formatRipeAmount(reservePrice);

  return `new distribution auction

Distribution ${distributionId} is up for auction
reserve ${formattedReserve} $ripe

${DIST_URL}`;
}

/**
 * Generate tweet text for a distribution auction bid event
 *
 * Format:
 * new bid on Distribution 5
 * 12,500 $ripe by name.eth
 *
 * auction ends
 * 2 hours 15 minutes
 *
 * https://distributed.ripe.wtf
 */
export function formatDistributionBid(
  distributionId: string,
  bidderName: string,
  ripeAmount: string,
  auctionEndTime: number | null
): string {
  let tweet = `new bid on Distribution ${distributionId}
${ripeAmount} $ripe by ${bidderName}`;

  if (auctionEndTime) {
    const timeRemaining = formatAuctionTimeRemaining(auctionEndTime);
    if (timeRemaining) {
      tweet += `

auction ends
${timeRemaining}`;
    }
  }

  tweet += `

${DIST_URL}`;

  return tweet;
}

/**
 * Generate tweet text for a distribution auction settled event
 *
 * Format:
 * Distribution 5 auction won by name.eth for 25,000 $ripe
 *
 * https://distributed.ripe.wtf
 */
export function formatDistributionAuctionSettled(
  distributionId: string,
  winnerName: string,
  ripeAmount: string
): string {
  return `Distribution ${distributionId} auction won by ${winnerName} for ${ripeAmount} $ripe

${DIST_URL}`;
}

/**
 * Generate tweet text for a distribution auction reminder
 *
 * Format:
 * Distribution 5 auction
 * 2 hours remaining
 *
 * current high bid
 * 25,000 $ripe by name.eth
 *
 * https://distributed.ripe.wtf
 */
export function formatDistributionAuctionReminder(
  distributionId: string,
  auctionEndTime: number,
  highBidAmount: string,
  highBidderName: string
): string {
  const timeRemaining = formatAuctionTimeRemaining(auctionEndTime) || '0 minutes';

  return `Distribution ${distributionId} auction
${timeRemaining} remaining

current high bid
${highBidAmount} $ripe by ${highBidderName}

${DIST_URL}`;
}

/**
 * Generate tweet text for a distribution auction ended event
 *
 * Format:
 * Distribution 5 auction ended
 *
 * winning bid
 * 25,000 $ripe by name.eth
 *
 * https://distributed.ripe.wtf
 */
export function formatDistributionAuctionEnded(
  distributionId: string,
  winningBidAmount: string,
  winnerName: string
): string {
  return `Distribution ${distributionId} auction ended

winning bid
${winningBidAmount} $ripe by ${winnerName}

${DIST_URL}`;
}

/**
 * Generate tweet text for a ritual complete (distribution executed) event
 *
 * Format:
 * Distribution 5 executed by name.eth
 *
 * 7,812,500 $ripe released to the void
 *
 * https://distributed.ripe.wtf
 */
export function formatRitualComplete(
  distributionId: string,
  participantName: string,
  amountReleased: bigint
): string {
  const formattedAmount = formatRipeAmount(amountReleased);

  return `Distribution ${distributionId} executed by ${participantName}

${formattedAmount} $ripe released to the void

${DIST_URL}`;
}

const FUND_URL = 'fund.ripe.wtf';

function formatMintDuration(secs: number): string {
  const d = Math.floor(secs / 86400);
  const h = Math.floor((secs % 86400) / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

function formatMintEth(count: number): string {
  return (count * 0.042).toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
}

/**
 * Format a wei BigInt as a human-readable ETH string with up to 4 decimals,
 * trailing zeros trimmed. Used for variable amounts (e.g. burn refunds) where
 * the value isn't a fixed multiple of 0.042.
 */
function formatEthFromWei(wei: bigint): string {
  if (wei === 0n) return '0';
  // Render at 4 decimal places, then trim trailing zeros and a stray dot.
  const whole = wei / 10n ** 18n;
  const frac = wei % 10n ** 18n;
  const fracStr = frac.toString().padStart(18, '0').slice(0, 4);
  const combined = `${whole}.${fracStr}`.replace(/0+$/, '').replace(/\.$/, '');
  return combined;
}

/**
 * Generate tweet text for a Funding Works Ripe primary mint (TokenMinted).
 */
export function formatRipeMintTweet(
  count: number,
  minterName: string,
  secondsRemaining: number,
  totalMinted: number,
  supporterCount: number,
): string {
  if (count < 1) throw new Error('count must be >= 1');
  const tokenWord = count === 1 ? 'token' : 'tokens';
  const ethStr = formatMintEth(count);
  const remainingStr = formatMintDuration(Math.max(0, secondsRemaining));

  return `${count} Support Layer ${tokenWord} minted by ${minterName} for ${ethStr} eth

${supporterCount} total supporters
${totalMinted} tokens minted
${remainingStr} remaining

${FUND_URL}`;
}

/**
 * Generate tweet text for a Funding Works Ripe remint (Reminted).
 * A remint happens when a holder burns a slot during the vesting window
 * to claim a new token; the previous holder's vested ETH is paid out.
 */
export function formatRipeRemintTweet(
  minterName: string,
  secondsRemaining: number,
  totalMinted: number,
  supporterCount: number,
): string {
  const ethStr = formatMintEth(1);
  const remainingStr = formatMintDuration(Math.max(0, secondsRemaining));

  return `1 Support Layer token reminted by ${minterName} for ${ethStr} eth

${supporterCount} total supporters
${totalMinted} tokens minted
${remainingStr} remaining

${FUND_URL}`;
}

/**
 * Generate tweet text for a Funding Works Ripe burn (Burned).
 * A holder destroys their token outright — separate from Reminted, which
 * claims a previously burned slot.
 *
 * openSpots = burns − remints  (slots freed by burns that haven't been
 *                                claimed via remint yet)
 * activeCount = totalMinted − burns  (tokens currently held; remints
 *                                      already increment totalMinted)
 */
export function formatRipeBurnTweet(
  holderName: string,
  tokenId: bigint,
  refundAmountWei: bigint,
  totalMinted: number,
  burnedCount: number,
  remintedCount: number,
): string {
  const ethStr = formatEthFromWei(refundAmountWei);
  const openSpots = Math.max(0, burnedCount - remintedCount);
  const activeCount = Math.max(0, totalMinted - burnedCount);
  const spotsWord = openSpots === 1 ? 'open spot' : 'open spots';

  return `1 Support Layer token burned by ${holderName}
Token #${tokenId} → refunded ${ethStr} eth

${openSpots} ${spotsWord}
${burnedCount} burned
${activeCount} active of ${totalMinted} minted

Remint at ${FUND_URL}/remint`;
}

// ============================================================================
// LAYER Burn Templates
// ============================================================================

const LAYER_GENESIS_SUPPLY = 1_000_000_000n * 10n ** 18n;

/**
 * Format a wei-scale token amount as a comma-grouped whole-token integer.
 */
function formatLayerWhole(weiAmount: bigint): string {
  const whole = weiAmount / 10n ** 18n;
  return whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * Format a WETH amount with up to 4 fraction digits, trailing zeros trimmed.
 * 500000000000000000n → "0.5"; 12345000000000000n → "0.0123"; 12345e14 → "1.2345"
 */
function formatWeth(wethWei: bigint): string {
  const decimals = 18;
  const fractionDigits = 4;
  const negative = wethWei < 0n;
  const abs = negative ? -wethWei : wethWei;
  const wholePart = abs / 10n ** BigInt(decimals);
  const fracPart = abs % 10n ** BigInt(decimals);
  // Truncate fracPart to `fractionDigits` digits.
  const truncated = fracPart / 10n ** BigInt(decimals - fractionDigits);
  let fracStr = truncated.toString().padStart(fractionDigits, '0').replace(/0+$/, '');
  const wholeStr = wholePart.toString();
  const sign = negative ? '-' : '';
  return fracStr.length > 0 ? `${sign}${wholeStr}.${fracStr}` : `${sign}${wholeStr}`;
}

/**
 * Compute "−X.Y%" of supply burned vs the deploy supply (1B LAYER).
 * Always uses a leading minus sign; rounds to one decimal.
 */
function formatPctFromGenesis(currentSupplyWei: bigint): string {
  const burned = LAYER_GENESIS_SUPPLY - currentSupplyWei;
  // Multiply by 1000 to keep one decimal of precision via integer math.
  const tenthsTimesTen = (burned * 1000n) / LAYER_GENESIS_SUPPLY;
  const negative = tenthsTimesTen < 0n;
  const abs = negative ? -tenthsTimesTen : tenthsTimesTen;
  const whole = abs / 10n;
  const frac = abs % 10n;
  // The spec says "always negative once any burn has fired" — render with a
  // leading minus regardless of sign of the calculation, so the format is
  // stable. (If supply somehow rose above genesis, mathematically nonsensical,
  // we still emit a minus to match the template.)
  const _ = negative;
  return `-${whole}.${frac}%`;
}

const LAYER_BURN_HEADER = 'LIQUIDITY LAYER BURN EVENT';
const LAYER_TOKEN_URL = 'https://artcoins.art/0xb7287e4A5b605aB92A8589C62af8A4ebD347E6c9';

function buildEventLine(
  item: { kind: 'direct' | 'swap'; amount?: bigint; wethIn?: bigint; layerOut?: bigint },
): string {
  if (item.kind === 'direct') {
    return `🔥 ${formatLayerWhole(item.amount!)} LAYER burned`;
  }
  return `🔥 Bought ${formatLayerWhole(item.layerOut!)} LAYER with ${formatWeth(item.wethIn!)} ETH and burned it`;
}

function buildSupplyLine(newTotalSupplyWei: bigint): string {
  return `Total supply: ${formatLayerWhole(newTotalSupplyWei)} (${formatPctFromGenesis(newTotalSupplyWei)})`;
}

/**
 * Tweet for LayerBurnedDirectly(amount).
 */
export function formatLayerDirectBurnTweet(
  amountWei: bigint,
  newTotalSupplyWei: bigint,
): string {
  return `${LAYER_BURN_HEADER}

${buildEventLine({ kind: 'direct', amount: amountWei })}

${buildSupplyLine(newTotalSupplyWei)}

${LAYER_TOKEN_URL}`;
}

/**
 * Tweet for WethProcessedForLayerBurn(wethIn, layerOut).
 */
export function formatLayerSwapBurnTweet(
  wethInWei: bigint,
  layerOutWei: bigint,
  newTotalSupplyWei: bigint,
): string {
  return `${LAYER_BURN_HEADER}

${buildEventLine({ kind: 'swap', wethIn: wethInWei, layerOut: layerOutWei })}

${buildSupplyLine(newTotalSupplyWei)}

${LAYER_TOKEN_URL}`;
}

export interface LayerBurnGroupItem {
  kind: 'direct' | 'swap';
  amount?: bigint;     // for direct
  wethIn?: bigint;     // for swap
  layerOut?: bigint;   // for swap
}

/**
 * Tweet for a group of burn events that fired within a short window.
 * Stacks one 🔥 line per event; falls back to a compact summary if the
 * stacked form would exceed 280 chars.
 */
export function formatLayerBurnGroupTweet(
  items: LayerBurnGroupItem[],
  newTotalSupplyWei: bigint,
): string {
  const supplyLine = buildSupplyLine(newTotalSupplyWei);
  const eventLines = items.map(buildEventLine);

  const stacked = `${LAYER_BURN_HEADER}

${eventLines.join('\n')}

${supplyLine}

${LAYER_TOKEN_URL}`;

  if (stacked.length <= 280) return stacked;

  // Fallback: compact summary aggregating totals.
  let totalLayer = 0n;
  let totalWeth = 0n;
  for (const item of items) {
    if (item.kind === 'direct') {
      totalLayer += item.amount!;
    } else {
      totalLayer += item.layerOut!;
      totalWeth += item.wethIn!;
    }
  }

  const summaryLine = totalWeth > 0n
    ? `🔥 ${formatLayerWhole(totalLayer)} LAYER burned across ${items.length} txs (${formatWeth(totalWeth)} ETH spent)`
    : `🔥 ${formatLayerWhole(totalLayer)} LAYER burned across ${items.length} txs`;

  return `${LAYER_BURN_HEADER}

${summaryLine}

${supplyLine}

${LAYER_TOKEN_URL}`;
}
