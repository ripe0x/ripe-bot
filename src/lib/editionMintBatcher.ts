/**
 * Edition Mint Batcher
 *
 * Batches edition mints by minter within a time window.
 * - Single mints are tweeted immediately
 * - Multiple mints from same minter within window are batched into one tweet
 */

import type { Address } from 'viem';

// Batch window configuration
const BATCH_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

export interface PendingMint {
  mintId: string;
  editionId: string;
  minter: string;
  amount: string;
  timestamp: number; // Unix timestamp in seconds
  receivedAt: number; // When we received this mint (Date.now())
}

export interface MinterBatch {
  minter: string;
  mints: PendingMint[];
  earliestMint: number; // Earliest receivedAt in batch
}

// In-memory store of pending mints, keyed by minter address
const pendingMintsByMinter: Map<string, PendingMint[]> = new Map();

// Track which mint IDs have been processed (to avoid duplicates)
const processedMintIds: Set<string> = new Set();

/**
 * Add a mint to the pending batch
 * Returns true if this is the first mint for this minter (start batch timer)
 */
export function addPendingMint(mint: PendingMint): boolean {
  // Skip if already processed
  if (processedMintIds.has(mint.mintId)) {
    return false;
  }

  const minterKey = mint.minter.toLowerCase();
  const existing = pendingMintsByMinter.get(minterKey) || [];

  // Skip if this mint is already pending (prevents duplicate adds across polling cycles)
  if (existing.some(m => m.mintId === mint.mintId)) {
    return false;
  }

  const isFirst = existing.length === 0;

  existing.push({
    ...mint,
    receivedAt: Date.now(),
  });

  pendingMintsByMinter.set(minterKey, existing);

  return isFirst;
}

/**
 * Get all minters who have pending mints
 */
export function getPendingMinters(): string[] {
  return Array.from(pendingMintsByMinter.keys());
}

/**
 * Get pending mints for a specific minter
 */
export function getPendingMintsForMinter(minter: string): PendingMint[] {
  return pendingMintsByMinter.get(minter.toLowerCase()) || [];
}

/**
 * Check if a minter's batch window has expired
 */
export function isBatchWindowExpired(minter: string): boolean {
  const mints = getPendingMintsForMinter(minter);
  if (mints.length === 0) return false;

  const earliestReceived = Math.min(...mints.map((m) => m.receivedAt));
  const elapsed = Date.now() - earliestReceived;

  return elapsed >= BATCH_WINDOW_MS;
}

/**
 * Get all batches that are ready to be processed
 * A batch is ready if:
 * - Window has expired (15 minutes since first mint in batch)
 */
export function getReadyBatches(): MinterBatch[] {
  const ready: MinterBatch[] = [];

  for (const [minter, mints] of pendingMintsByMinter.entries()) {
    if (mints.length === 0) continue;

    const earliestReceived = Math.min(...mints.map((m) => m.receivedAt));
    const elapsed = Date.now() - earliestReceived;

    if (elapsed >= BATCH_WINDOW_MS) {
      ready.push({
        minter,
        mints: [...mints],
        earliestMint: earliestReceived,
      });
    }
  }

  return ready;
}

/**
 * Get batches that have only a single mint (for immediate tweeting)
 * Only returns batches where enough time has passed to be confident
 * no more mints are coming (e.g., 2 minutes)
 */
export function getSingleMintBatches(graceMs: number = 2 * 60 * 1000): MinterBatch[] {
  const singles: MinterBatch[] = [];

  for (const [minter, mints] of pendingMintsByMinter.entries()) {
    if (mints.length !== 1) continue;

    const mint = mints[0];
    if (!mint) continue;

    const elapsed = Date.now() - mint.receivedAt;

    // Wait grace period before treating as single
    if (elapsed >= graceMs) {
      singles.push({
        minter,
        mints: [mint],
        earliestMint: mint.receivedAt,
      });
    }
  }

  return singles;
}

/**
 * Mark a batch as processed (clears pending mints for that minter)
 */
export function markBatchProcessed(minter: string): void {
  const mints = pendingMintsByMinter.get(minter.toLowerCase()) || [];

  // Track all mint IDs as processed
  for (const mint of mints) {
    processedMintIds.add(mint.mintId);
  }

  // Clear pending mints for this minter
  pendingMintsByMinter.delete(minter.toLowerCase());
}

/**
 * Check if a mint ID has already been processed
 */
export function isMintProcessed(mintId: string): boolean {
  return processedMintIds.has(mintId);
}

/**
 * Clear all pending mints (useful for testing/reset)
 */
export function clearAllPending(): void {
  pendingMintsByMinter.clear();
}

/**
 * Get stats about pending batches
 */
export function getBatchStats(): {
  pendingMinters: number;
  pendingMints: number;
  processedMints: number;
} {
  let pendingMints = 0;
  for (const mints of pendingMintsByMinter.values()) {
    pendingMints += mints.length;
  }

  return {
    pendingMinters: pendingMintsByMinter.size,
    pendingMints,
    processedMints: processedMintIds.size,
  };
}

/**
 * Aggregate mints by edition for display
 * Returns: { editionId: totalAmount }
 */
export function aggregateMintsByEdition(mints: PendingMint[]): Map<string, number> {
  const byEdition = new Map<string, number>();

  for (const mint of mints) {
    const current = byEdition.get(mint.editionId) || 0;
    byEdition.set(mint.editionId, current + parseInt(mint.amount, 10));
  }

  return byEdition;
}

/**
 * Get unique edition IDs from mints (preserving order of first appearance)
 */
export function getUniqueEditions(mints: PendingMint[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];

  for (const mint of mints) {
    if (!seen.has(mint.editionId)) {
      seen.add(mint.editionId);
      unique.push(mint.editionId);
    }
  }

  return unique;
}

/**
 * Format batch for logging/debugging
 */
export function formatBatchForLog(batch: MinterBatch): string {
  const byEdition = aggregateMintsByEdition(batch.mints);
  const editions = Array.from(byEdition.entries())
    .map(([id, amount]) => `#${id}(${amount})`)
    .join(', ');

  return `${batch.minter}: ${editions}`;
}
