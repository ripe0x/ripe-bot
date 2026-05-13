/**
 * Tweeted Log
 *
 * Simple persistent log of events that have been tweeted.
 * Prevents duplicate tweets across restarts.
 */

import * as fs from 'fs';
import * as path from 'path';

const DATA_DIR = process.env.DATA_DIR || './data';
const LOG_FILE = path.join(DATA_DIR, 'tweeted.json');

/**
 * A burn event detected on-chain that has not yet been tweeted. We buffer
 * these so events occurring close together (within a chain-time window) can
 * be combined into a single tweet. bigints are stored as strings for JSON.
 */
export interface PendingBurn {
  projectId: string;
  chainId: number;
  burnId: string;            // dedup key, matches isBurnTweeted/markBurnTweeted
  kind: 'direct' | 'swap';
  txHash: string;
  blockNumber: string;       // bigint as string
  logIndex: number;
  blockTimestamp: number;    // unix seconds (chain time)
  detectedAt: string;        // ISO wall-clock when handler ran
  // Event-specific args, bigints as decimal strings:
  amount?: string;           // direct
  wethIn?: string;           // swap
  layerOut?: string;         // swap
}

interface TweetedLog {
  mints: string[];              // token IDs
  bids: string[];               // bid IDs (auctionId-txHash-logIndex)
  sales: string[];              // sale IDs
  editions: string[];           // edition IDs (tokenId that was locked)
  editionMints: string[];       // edition mint IDs
  auctionSettlements: string[]; // auction IDs that have been settled
  windowOpens: string[];        // edition IDs whose mint windows have been announced as open
  spreadCloses: string[];       // spread close IDs (projectId-chainId-spreadNumber-txHash)
  spreadChanges: string[];      // spread change IDs (prevBps-newBps-timestamp)
  distributionAuctions: string[]; // distribution auction created IDs
  distributionBids: string[];   // distribution bid IDs
  distributionSettlements: string[]; // distribution auction settlement IDs
  rituals: string[];            // ritual complete IDs
  machineWindowEnded: string[]; // Machine mint window IDs we've tweeted "ended" for
  machineWindowOpened: string[]; // Machine mint window IDs we've tweeted "opened" for (or silently marked for WindowAdvanced)
  burnEvents: string[];         // burn event IDs (projectId-chainId-txHash-logIndex)
  pendingBurns: PendingBurn[];  // detected burns awaiting flush (for grouping window)
  // Last-seen Machine window state for diffing across polls
  // openedAt: unix seconds when the currently-open window started (null when !isOpen)
  lastMachineWindowState: { windowId: string; isOpen: boolean; updatedAt: string; openedAt?: number | null } | null;
  // Tweet ID audit trail - maps "type:id" to Twitter tweet ID
  // e.g., {"mint:5": "2025031525234844031", "edition:6": "2025031518603661312"}
  tweetIds: Record<string, string>;
  updatedAt: string;
}

let log: TweetedLog | null = null;

/**
 * Ensure data directory exists
 */
function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

/**
 * Load the log from disk
 */
export function loadLog(): TweetedLog {
  if (log) return log;

  ensureDataDir();

  if (!fs.existsSync(LOG_FILE)) {
    log = {
      mints: [],
      bids: [],
      sales: [],
      editions: [],
      editionMints: [],
      auctionSettlements: [],
      windowOpens: [],
      spreadCloses: [],
      spreadChanges: [],
      distributionAuctions: [],
      distributionBids: [],
      distributionSettlements: [],
      rituals: [],
      machineWindowEnded: [],
      machineWindowOpened: [],
      burnEvents: [],
      pendingBurns: [],
      lastMachineWindowState: null,
      tweetIds: {},
      updatedAt: new Date().toISOString(),
    };
    return log;
  }

  try {
    const raw = fs.readFileSync(LOG_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    // Ensure new fields exist for backwards compatibility
    log = {
      mints: parsed.mints || [],
      bids: parsed.bids || [],
      sales: parsed.sales || [],
      editions: parsed.editions || [],
      editionMints: parsed.editionMints || [],
      auctionSettlements: parsed.auctionSettlements || [],
      windowOpens: parsed.windowOpens || [],
      spreadCloses: parsed.spreadCloses || [],
      spreadChanges: parsed.spreadChanges || [],
      distributionAuctions: parsed.distributionAuctions || [],
      distributionBids: parsed.distributionBids || [],
      distributionSettlements: parsed.distributionSettlements || [],
      rituals: parsed.rituals || [],
      machineWindowEnded: parsed.machineWindowEnded || [],
      machineWindowOpened: parsed.machineWindowOpened || [],
      burnEvents: parsed.burnEvents || [],
      pendingBurns: parsed.pendingBurns || [],
      lastMachineWindowState: parsed.lastMachineWindowState || null,
      tweetIds: parsed.tweetIds || {},
      updatedAt: parsed.updatedAt || new Date().toISOString(),
    };
    return log;
  } catch (error) {
    console.error('[TweetedLog] Failed to load log, starting fresh:', error);
    log = {
      mints: [],
      bids: [],
      sales: [],
      editions: [],
      editionMints: [],
      auctionSettlements: [],
      windowOpens: [],
      spreadCloses: [],
      spreadChanges: [],
      distributionAuctions: [],
      distributionBids: [],
      distributionSettlements: [],
      rituals: [],
      machineWindowEnded: [],
      machineWindowOpened: [],
      burnEvents: [],
      pendingBurns: [],
      lastMachineWindowState: null,
      tweetIds: {},
      updatedAt: new Date().toISOString(),
    };
    return log;
  }
}

/**
 * Save the log to disk (atomic write)
 */
function saveLog(): void {
  if (!log) return;

  ensureDataDir();
  log.updatedAt = new Date().toISOString();

  const tmpFile = `${LOG_FILE}.tmp`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(log, null, 2));
    fs.renameSync(tmpFile, LOG_FILE);
  } catch (error) {
    console.error('[TweetedLog] Failed to save log:', error);
  }
}

/**
 * Check if a mint has been tweeted
 */
export function isMintTweeted(tokenId: string): boolean {
  const l = loadLog();
  return l.mints.includes(tokenId);
}

/**
 * Mark a mint as tweeted
 */
export function markMintTweeted(tokenId: string, tweetId?: string): void {
  const l = loadLog();
  if (!l.mints.includes(tokenId)) {
    l.mints.push(tokenId);
    if (tweetId) {
      l.tweetIds[`mint:${tokenId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked mint #${tokenId} as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

/**
 * Check if a bid has been tweeted
 */
export function isBidTweeted(bidId: string): boolean {
  const l = loadLog();
  return l.bids.includes(bidId);
}

/**
 * Mark a bid as tweeted
 */
export function markBidTweeted(bidId: string, tweetId?: string): void {
  const l = loadLog();
  if (!l.bids.includes(bidId)) {
    l.bids.push(bidId);
    if (tweetId) {
      l.tweetIds[`bid:${bidId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked bid ${bidId} as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

/**
 * Check if a sale has been tweeted
 */
export function isSaleTweeted(saleId: string): boolean {
  const l = loadLog();
  return l.sales.includes(saleId);
}

/**
 * Mark a sale as tweeted
 */
export function markSaleTweeted(saleId: string, tweetId?: string): void {
  const l = loadLog();
  if (!l.sales.includes(saleId)) {
    l.sales.push(saleId);
    if (tweetId) {
      l.tweetIds[`sale:${saleId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked sale ${saleId} as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

/**
 * Check if an edition has been tweeted
 */
export function isEditionTweeted(editionId: string): boolean {
  const l = loadLog();
  return l.editions.includes(editionId);
}

/**
 * Mark an edition as tweeted
 */
export function markEditionTweeted(editionId: string, tweetId?: string): void {
  const l = loadLog();
  if (!l.editions.includes(editionId)) {
    l.editions.push(editionId);
    if (tweetId) {
      l.tweetIds[`edition:${editionId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked edition ${editionId} as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

/**
 * Check if an edition mint has been tweeted
 */
export function isEditionMintTweeted(mintId: string): boolean {
  const l = loadLog();
  return l.editionMints.includes(mintId);
}

/**
 * Mark an edition mint as tweeted
 */
export function markEditionMintTweeted(mintId: string, tweetId?: string): void {
  const l = loadLog();
  if (!l.editionMints.includes(mintId)) {
    l.editionMints.push(mintId);
    if (tweetId) {
      l.tweetIds[`editionMint:${mintId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked edition mint ${mintId} as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

/**
 * Check if an auction settlement has been tweeted
 */
export function isAuctionSettlementTweeted(auctionId: string): boolean {
  const l = loadLog();
  return l.auctionSettlements.includes(auctionId);
}

/**
 * Mark an auction settlement as tweeted
 */
export function markAuctionSettlementTweeted(auctionId: string, tweetId?: string): void {
  const l = loadLog();
  if (!l.auctionSettlements.includes(auctionId)) {
    l.auctionSettlements.push(auctionId);
    if (tweetId) {
      l.tweetIds[`auctionSettlement:${auctionId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked auction settlement ${auctionId} as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

/**
 * Check if a window open has been tweeted
 */
export function isWindowOpenTweeted(editionId: string): boolean {
  const l = loadLog();
  return l.windowOpens.includes(editionId);
}

/**
 * Mark a window open as tweeted
 */
export function markWindowOpenTweeted(editionId: string, tweetId?: string): void {
  const l = loadLog();
  if (!l.windowOpens.includes(editionId)) {
    l.windowOpens.push(editionId);
    if (tweetId) {
      l.tweetIds[`windowOpen:${editionId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked window open for edition ${editionId} as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

/**
 * Check if a spread close has been tweeted
 */
export function isSpreadCloseTweeted(closeId: string): boolean {
  const l = loadLog();
  return l.spreadCloses.includes(closeId);
}

/**
 * Mark a spread close as tweeted
 */
export function markSpreadCloseTweeted(closeId: string, tweetId?: string): void {
  const l = loadLog();
  if (!l.spreadCloses.includes(closeId)) {
    l.spreadCloses.push(closeId);
    if (tweetId) {
      l.tweetIds[`spreadClose:${closeId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked spread close ${closeId} as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

/**
 * Check if a spread change has been tweeted
 * Uses a rounded key to prevent exact duplicate tweets
 */
export function isSpreadChangeTweeted(prevBps: number, newBps: number): boolean {
  const l = loadLog();
  // Round to nearest 10 bps to avoid duplicate tweets for near-identical changes
  const roundedPrev = Math.round(prevBps / 10) * 10;
  const roundedNew = Math.round(newBps / 10) * 10;
  const changeId = `${roundedPrev}-${roundedNew}`;
  return l.spreadChanges.includes(changeId);
}

/**
 * Mark a spread change as tweeted
 */
export function markSpreadChangeTweeted(prevBps: number, newBps: number, tweetId?: string): void {
  const l = loadLog();
  // Round to nearest 10 bps
  const roundedPrev = Math.round(prevBps / 10) * 10;
  const roundedNew = Math.round(newBps / 10) * 10;
  const changeId = `${roundedPrev}-${roundedNew}`;

  if (!l.spreadChanges.includes(changeId)) {
    l.spreadChanges.push(changeId);
    if (tweetId) {
      l.tweetIds[`spreadChange:${changeId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked spread change ${changeId} as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

/**
 * Check if a distribution auction created has been tweeted
 */
export function isDistributionAuctionTweeted(auctionId: string): boolean {
  const l = loadLog();
  return l.distributionAuctions.includes(auctionId);
}

/**
 * Mark a distribution auction created as tweeted
 */
export function markDistributionAuctionTweeted(auctionId: string, tweetId?: string): void {
  const l = loadLog();
  if (!l.distributionAuctions.includes(auctionId)) {
    l.distributionAuctions.push(auctionId);
    if (tweetId) {
      l.tweetIds[`distAuction:${auctionId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked distribution auction ${auctionId} as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

/**
 * Check if a distribution bid has been tweeted
 */
export function isDistributionBidTweeted(bidId: string): boolean {
  const l = loadLog();
  return l.distributionBids.includes(bidId);
}

/**
 * Mark a distribution bid as tweeted
 */
export function markDistributionBidTweeted(bidId: string, tweetId?: string): void {
  const l = loadLog();
  if (!l.distributionBids.includes(bidId)) {
    l.distributionBids.push(bidId);
    if (tweetId) {
      l.tweetIds[`distBid:${bidId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked distribution bid ${bidId} as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

/**
 * Check if a distribution settlement has been tweeted
 */
export function isDistributionSettlementTweeted(settlementId: string): boolean {
  const l = loadLog();
  return l.distributionSettlements.includes(settlementId);
}

/**
 * Mark a distribution settlement as tweeted
 */
export function markDistributionSettlementTweeted(settlementId: string, tweetId?: string): void {
  const l = loadLog();
  if (!l.distributionSettlements.includes(settlementId)) {
    l.distributionSettlements.push(settlementId);
    if (tweetId) {
      l.tweetIds[`distSettlement:${settlementId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked distribution settlement ${settlementId} as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

/**
 * Check if a ritual complete has been tweeted
 */
export function isRitualTweeted(ritualId: string): boolean {
  const l = loadLog();
  return l.rituals.includes(ritualId);
}

/**
 * Mark a ritual complete as tweeted
 */
export function markRitualTweeted(ritualId: string, tweetId?: string): void {
  const l = loadLog();
  if (!l.rituals.includes(ritualId)) {
    l.rituals.push(ritualId);
    if (tweetId) {
      l.tweetIds[`ritual:${ritualId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked ritual ${ritualId} as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

// ============================================================================
// Machine Mint Window State (69-min windows for the ERC-721 token)
// ============================================================================

/**
 * Check if a Machine window "ended" tweet has been posted
 */
export function isMachineWindowEndedTweeted(windowId: string): boolean {
  const l = loadLog();
  return l.machineWindowEnded.includes(windowId);
}

/**
 * Mark a Machine window as "ended" tweeted
 */
export function markMachineWindowEndedTweeted(windowId: string, tweetId?: string): void {
  const l = loadLog();
  if (!l.machineWindowEnded.includes(windowId)) {
    l.machineWindowEnded.push(windowId);
    if (tweetId) {
      l.tweetIds[`machineWindowEnded:${windowId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked machine window #${windowId} ended as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

/**
 * Check if a Machine window "opened" tweet has been posted (or silently marked for WindowAdvanced)
 */
export function isMachineWindowOpenedTweeted(windowId: string): boolean {
  const l = loadLog();
  return l.machineWindowOpened.includes(windowId);
}

/**
 * Mark a Machine window as "opened" tweeted (or silently marked to suppress future re-triggers)
 */
export function markMachineWindowOpenedTweeted(windowId: string, tweetId?: string): void {
  const l = loadLog();
  if (!l.machineWindowOpened.includes(windowId)) {
    l.machineWindowOpened.push(windowId);
    if (tweetId) {
      l.tweetIds[`machineWindowOpened:${windowId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked machine window #${windowId} opened as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

/**
 * Check if a burn event has been tweeted
 */
export function isBurnTweeted(burnId: string): boolean {
  const l = loadLog();
  return l.burnEvents.includes(burnId);
}

/**
 * Mark a burn event as tweeted
 */
export function markBurnTweeted(burnId: string, tweetId?: string): void {
  const l = loadLog();
  if (!l.burnEvents.includes(burnId)) {
    l.burnEvents.push(burnId);
    if (tweetId) {
      l.tweetIds[`burn:${burnId}`] = tweetId;
    }
    saveLog();
    console.log(`[TweetedLog] Marked burn ${burnId} as tweeted${tweetId ? ` (tweet: ${tweetId})` : ''}`);
  }
}

/**
 * Check whether a burn event has been queued for delayed posting.
 */
export function isPendingBurn(burnId: string): boolean {
  const l = loadLog();
  return l.pendingBurns.some((p) => p.burnId === burnId);
}

/**
 * Add a burn event to the pending buffer (no-op if already pending or tweeted).
 */
export function addPendingBurn(p: PendingBurn): void {
  const l = loadLog();
  if (l.burnEvents.includes(p.burnId)) return;
  if (l.pendingBurns.some((existing) => existing.burnId === p.burnId)) return;
  l.pendingBurns.push(p);
  saveLog();
  console.log(`[TweetedLog] Buffered pending burn ${p.burnId} (kind=${p.kind}, blockTs=${p.blockTimestamp})`);
}

/**
 * Get all pending burns for a project/chain, sorted by (blockNumber, logIndex).
 */
export function getPendingBurns(projectId: string, chainId: number): PendingBurn[] {
  const l = loadLog();
  const filtered = l.pendingBurns.filter(
    (p) => p.projectId === projectId && p.chainId === chainId,
  );
  filtered.sort((a, b) => {
    const ba = BigInt(a.blockNumber);
    const bb = BigInt(b.blockNumber);
    if (ba !== bb) return ba > bb ? 1 : -1;
    return a.logIndex - b.logIndex;
  });
  return filtered;
}

/**
 * Remove a set of pending burns by burnId after they have been flushed.
 */
export function removePendingBurns(burnIds: string[]): void {
  const l = loadLog();
  const ids = new Set(burnIds);
  const before = l.pendingBurns.length;
  l.pendingBurns = l.pendingBurns.filter((p) => !ids.has(p.burnId));
  if (l.pendingBurns.length !== before) {
    saveLog();
    console.log(`[TweetedLog] Cleared ${before - l.pendingBurns.length} flushed pending burns`);
  }
}

/**
 * Get the last-seen Machine window state (for diffing across polls)
 */
export function getLastMachineWindowState(): { windowId: string; isOpen: boolean; updatedAt: string; openedAt?: number | null } | null {
  const l = loadLog();
  return l.lastMachineWindowState;
}

/**
 * Save the current Machine window state snapshot. If `openedAt` is omitted,
 * the prior value is preserved — callers only supply it when the window first
 * became open (so we can compute the mints inside it when it later closes).
 */
export function setLastMachineWindowState(
  windowId: string,
  isOpen: boolean,
  openedAt?: number | null
): void {
  const l = loadLog();
  const prior = l.lastMachineWindowState;
  const nextOpenedAt = openedAt !== undefined
    ? openedAt
    : (prior?.openedAt ?? null);
  l.lastMachineWindowState = {
    windowId,
    isOpen,
    updatedAt: new Date().toISOString(),
    openedAt: nextOpenedAt,
  };
  saveLog();
}

/**
 * Get stats about the log
 */
export function getLogStats(): Record<string, number> {
  const l = loadLog();
  return {
    mints: l.mints.length,
    bids: l.bids.length,
    sales: l.sales.length,
    editions: l.editions.length,
    editionMints: l.editionMints.length,
    auctionSettlements: l.auctionSettlements.length,
    windowOpens: l.windowOpens.length,
    machineWindowEnded: l.machineWindowEnded.length,
    machineWindowOpened: l.machineWindowOpened.length,
    spreadCloses: l.spreadCloses.length,
    spreadChanges: l.spreadChanges.length,
    distributionAuctions: l.distributionAuctions.length,
    distributionBids: l.distributionBids.length,
    distributionSettlements: l.distributionSettlements.length,
    rituals: l.rituals.length,
  };
}

/**
 * Get tweet ID for an event (for verification/audit)
 * @param type - Event type: 'mint', 'bid', 'sale', 'edition', 'editionMint'
 * @param id - Event ID
 * @returns Tweet ID if recorded, undefined otherwise
 */
export function getTweetId(type: string, id: string): string | undefined {
  const l = loadLog();
  return l.tweetIds[`${type}:${id}`];
}

/**
 * Get all tweet IDs (for debugging/audit)
 */
export function getAllTweetIds(): Record<string, string> {
  const l = loadLog();
  return { ...l.tweetIds };
}

/**
 * Remove edition mint IDs from the log (for manual re-tweeting)
 */
export function removeEditionMints(mintIds: string[]): number {
  const l = loadLog();
  let removed = 0;
  for (const id of mintIds) {
    const idx = l.editionMints.indexOf(id);
    if (idx !== -1) {
      l.editionMints.splice(idx, 1);
      delete l.tweetIds[`editionMint:${id}`];
      removed++;
    }
  }
  if (removed > 0) {
    saveLog();
    console.log(`[TweetedLog] Removed ${removed} edition mint IDs from log`);
  }
  return removed;
}

/**
 * Manually add IDs to skip (useful for seeding or fixing)
 */
export function seedLog(mints?: string[], bids?: string[], sales?: string[]): void {
  const l = loadLog();

  if (mints) {
    for (const id of mints) {
      if (!l.mints.includes(id)) l.mints.push(id);
    }
  }

  if (bids) {
    for (const id of bids) {
      if (!l.bids.includes(id)) l.bids.push(id);
    }
  }

  if (sales) {
    for (const id of sales) {
      if (!l.sales.includes(id)) l.sales.push(id);
    }
  }

  saveLog();
  console.log('[TweetedLog] Seeded log with provided IDs');
}
