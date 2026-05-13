/**
 * Per-project indexer state.
 *
 * Each (project, chain) pair gets its own JSON file recording the last
 * indexed block and the set of already-processed event keys. This is what
 * lets the indexers resume cleanly after a restart without re-scanning the
 * full history.
 *
 * Distinct from `tweetedLog.ts` — that file tracks tweets we've *posted*,
 * this one tracks events we've *seen*. An event can be seen but not
 * tweeted (filtered out, dry-run, etc).
 */
import * as fs from 'fs';
import * as path from 'path';
import type { ProjectState, SerializedProjectState } from '../types.js';

const DATA_DIR = process.env.DATA_DIR || './data';

/**
 * Get the state file path for a project/chain combination
 */
function getStateFilePath(projectId: string, chainId: number): string {
  return path.join(DATA_DIR, `state-${projectId}-${chainId}.json`);
}

/**
 * Ensure data directory exists
 */
function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

/**
 * Load state for a project/chain combination
 */
export function loadState(projectId: string, chainId: number): ProjectState {
  const filePath = getStateFilePath(projectId, chainId);

  const defaultState: ProjectState = {
    projectId,
    chainId,
    lastIndexedBlock: 0n,
    processedMints: new Set(),
    processedAuctionBids: new Set(),
    processedSales: new Set(),
    lastSalesTimestamp: 0,
    updatedAt: new Date().toISOString(),
  };

  if (!fs.existsSync(filePath)) {
    return defaultState;
  }

  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const data: SerializedProjectState = JSON.parse(raw);

    return {
      projectId: data.projectId,
      chainId: data.chainId,
      lastIndexedBlock: BigInt(data.lastIndexedBlock),
      processedMints: new Set(data.processedMints),
      processedAuctionBids: new Set(data.processedAuctionBids),
      processedSales: new Set(data.processedSales),
      lastSalesTimestamp: data.lastSalesTimestamp,
      updatedAt: data.updatedAt,
    };
  } catch (error) {
    console.error(`Failed to load state for ${projectId}/${chainId}:`, error);
    return defaultState;
  }
}

/**
 * Save state for a project/chain combination
 */
export function saveState(state: ProjectState): void {
  ensureDataDir();

  const filePath = getStateFilePath(state.projectId, state.chainId);

  const serialized: SerializedProjectState = {
    projectId: state.projectId,
    chainId: state.chainId,
    lastIndexedBlock: state.lastIndexedBlock.toString(),
    processedMints: Array.from(state.processedMints),
    processedAuctionBids: Array.from(state.processedAuctionBids),
    processedSales: Array.from(state.processedSales),
    lastSalesTimestamp: state.lastSalesTimestamp,
    updatedAt: new Date().toISOString(),
  };

  try {
    fs.writeFileSync(filePath, JSON.stringify(serialized, null, 2));
  } catch (error) {
    console.error(`Failed to save state for ${state.projectId}/${state.chainId}:`, error);
  }
}

/**
 * Mark a mint as processed
 */
export function markMintProcessed(state: ProjectState, tokenId: string): void {
  state.processedMints.add(tokenId);
  saveState(state);
}

/**
 * Mark an auction bid as processed
 */
export function markAuctionBidProcessed(state: ProjectState, txHashAndLogIndex: string): void {
  state.processedAuctionBids.add(txHashAndLogIndex);
  saveState(state);
}

/**
 * Mark a sale as processed
 */
export function markSaleProcessed(state: ProjectState, saleId: string): void {
  state.processedSales.add(saleId);
  saveState(state);
}

/**
 * Update last indexed block
 */
export function updateLastIndexedBlock(state: ProjectState, blockNumber: bigint): void {
  state.lastIndexedBlock = blockNumber;
  saveState(state);
}

/**
 * Update last sales timestamp
 */
export function updateLastSalesTimestamp(state: ProjectState, timestamp: number): void {
  state.lastSalesTimestamp = timestamp;
  saveState(state);
}

/**
 * Check if a mint has been processed
 */
export function isMintProcessed(state: ProjectState, tokenId: string): boolean {
  return state.processedMints.has(tokenId);
}

/**
 * Check if an auction bid has been processed
 */
export function isAuctionBidProcessed(state: ProjectState, txHashAndLogIndex: string): boolean {
  return state.processedAuctionBids.has(txHashAndLogIndex);
}

/**
 * Check if a sale has been processed
 */
export function isSaleProcessed(state: ProjectState, saleId: string): boolean {
  return state.processedSales.has(saleId);
}

/**
 * Reset state for a project/chain (useful when contract changes)
 */
export function resetState(projectId: string, chainId: number): ProjectState {
  const state: ProjectState = {
    projectId,
    chainId,
    lastIndexedBlock: 0n,
    processedMints: new Set(),
    processedAuctionBids: new Set(),
    processedSales: new Set(),
    lastSalesTimestamp: 0,
    updatedAt: new Date().toISOString(),
  };
  saveState(state);
  return state;
}

/**
 * Get all state files
 */
export function listStateFiles(): string[] {
  ensureDataDir();
  return fs.readdirSync(DATA_DIR).filter((f) => f.startsWith('state-') && f.endsWith('.json'));
}

/**
 * Get stats about persisted state
 */
export function getStateStats(state: ProjectState): {
  processedMints: number;
  processedAuctionBids: number;
  processedSales: number;
  lastIndexedBlock: string;
} {
  return {
    processedMints: state.processedMints.size,
    processedAuctionBids: state.processedAuctionBids.size,
    processedSales: state.processedSales.size,
    lastIndexedBlock: state.lastIndexedBlock.toString(),
  };
}
