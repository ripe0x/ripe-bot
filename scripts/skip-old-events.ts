/**
 * Skip Old Events
 *
 * Marks all events older than 30 minutes as "tweeted" so the bot
 * only processes recent events.
 *
 * Usage:
 *   npx tsx scripts/skip-old-events.ts [--minutes N] [--dry-run]
 */

import 'dotenv/config';
import * as fs from 'fs';

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const minutesArg = args.indexOf('--minutes');
const MINUTES = minutesArg >= 0 ? parseInt(args[minutesArg + 1], 10) : 30;

const PONDER_URL = process.env.PONDER_URL || '';
if (!PONDER_URL) {
  console.error('Set PONDER_URL in .env to point at your Ponder service.');
  process.exit(1);
}
const TWEETED_FILE = process.env.TWEETED_FILE || '/data/tweeted.json';

interface TweetedState {
  mints: string[];
  editions: string[];
  editionMints: string[];
  bids: string[];
  auctionSettlements: string[];
  sales: string[];
  tweetIds: Record<string, string>;
  updatedAt: string;
}

async function query<T>(graphqlQuery: string, variables?: Record<string, unknown>): Promise<T> {
  const response = await fetch(PONDER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: graphqlQuery, variables }),
  });

  if (!response.ok) {
    throw new Error(`Ponder query failed: ${response.status}`);
  }

  const result = await response.json() as { data?: T; errors?: Array<{ message: string }> };
  if (result.errors?.length) {
    throw new Error(`GraphQL error: ${result.errors[0].message}`);
  }

  return result.data as T;
}

async function getAllTokenIds(): Promise<string[]> {
  const result = await query<{ tokens: { items: { id: string }[] } }>(`
    query { tokens(limit: 10000) { items { id } } }
  `);
  return result.tokens.items.map(t => t.id);
}

async function getRecentTokenIds(cutoffTimestamp: number): Promise<Set<string>> {
  const result = await query<{ tokens: { items: { id: string }[] } }>(`
    query RecentTokens($cutoff: BigInt!) {
      tokens(where: { mintTimestamp_gte: $cutoff }, limit: 1000) {
        items { id }
      }
    }
  `, { cutoff: cutoffTimestamp.toString() });
  return new Set(result.tokens.items.map(t => t.id));
}

async function getAllEditionIds(): Promise<string[]> {
  const result = await query<{ editions: { items: { id: string }[] } }>(`
    query { editions(limit: 10000) { items { id } } }
  `);
  return result.editions.items.map(e => e.id);
}

async function getRecentEditionIds(cutoffTimestamp: number): Promise<Set<string>> {
  const result = await query<{ editions: { items: { id: string }[] } }>(`
    query RecentEditions($cutoff: BigInt!) {
      editions(where: { startTimestamp_gte: $cutoff }, limit: 1000) {
        items { id }
      }
    }
  `, { cutoff: cutoffTimestamp.toString() });
  return new Set(result.editions.items.map(e => e.id));
}

async function getAllEditionMintIds(): Promise<string[]> {
  const PAGE_SIZE = 1000;
  const allIds: string[] = [];
  let lastTimestamp = '0';
  let hasMore = true;

  while (hasMore) {
    const result = await query<{ editionMints: { items: { id: string; timestamp: string }[] } }>(`
      query AllEditionMints($since: BigInt!) {
        editionMints(where: { timestamp_gt: $since }, orderBy: "timestamp", orderDirection: "asc", limit: ${PAGE_SIZE}) {
          items { id timestamp }
        }
      }
    `, { since: lastTimestamp });

    const mints = result.editionMints.items;
    if (mints.length === 0) {
      hasMore = false;
    } else {
      allIds.push(...mints.map(m => m.id));
      lastTimestamp = mints[mints.length - 1].timestamp;
      if (mints.length < PAGE_SIZE) {
        hasMore = false;
      }
    }
  }
  return allIds;
}

async function getRecentEditionMintIds(cutoffTimestamp: number): Promise<Set<string>> {
  const result = await query<{ editionMints: { items: { id: string }[] } }>(`
    query RecentEditionMints($cutoff: BigInt!) {
      editionMints(where: { timestamp_gte: $cutoff }, limit: 1000) {
        items { id }
      }
    }
  `, { cutoff: cutoffTimestamp.toString() });
  return new Set(result.editionMints.items.map(m => m.id));
}

async function main() {
  console.log('Skip Old Events\n');
  console.log(`Mode: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}`);
  console.log(`Cutoff: ${MINUTES} minutes ago`);
  console.log(`Ponder: ${PONDER_URL}`);
  console.log(`Tweeted file: ${TWEETED_FILE}\n`);

  const cutoffTimestamp = Math.floor(Date.now() / 1000) - (MINUTES * 60);
  console.log(`Cutoff timestamp: ${cutoffTimestamp} (${new Date(cutoffTimestamp * 1000).toISOString()})\n`);

  // Load current tweeted state
  let state: TweetedState;
  try {
    state = JSON.parse(fs.readFileSync(TWEETED_FILE, 'utf-8'));
    console.log('Current state:');
    console.log(`  mints: ${state.mints.length}`);
    console.log(`  editions: ${state.editions.length}`);
    console.log(`  editionMints: ${state.editionMints.length}`);
    console.log(`  bids: ${state.bids.length}`);
    console.log(`  auctionSettlements: ${state.auctionSettlements.length}\n`);
  } catch (e) {
    console.error(`Failed to load ${TWEETED_FILE}:`, e);
    process.exit(1);
  }

  // Get all tokens and find which are recent
  console.log('Fetching tokens from Ponder...');
  const allTokenIds = await getAllTokenIds();
  const recentTokenIds = await getRecentTokenIds(cutoffTimestamp);
  console.log(`  Total tokens: ${allTokenIds.length}`);
  console.log(`  Recent (last ${MINUTES}m): ${recentTokenIds.size}`);
  console.log(`  Old (to skip): ${allTokenIds.length - recentTokenIds.size}\n`);

  // Get all editions and find which are recent
  console.log('Fetching editions from Ponder...');
  const allEditionIds = await getAllEditionIds();
  const recentEditionIds = await getRecentEditionIds(cutoffTimestamp);
  console.log(`  Total editions: ${allEditionIds.length}`);
  console.log(`  Recent (last ${MINUTES}m): ${recentEditionIds.size}`);
  console.log(`  Old (to skip): ${allEditionIds.length - recentEditionIds.size}\n`);

  // Get all edition mints and find which are recent
  console.log('Fetching edition mints from Ponder...');
  const allEditionMintIds = await getAllEditionMintIds();
  const recentEditionMintIds = await getRecentEditionMintIds(cutoffTimestamp);
  console.log(`  Total edition mints: ${allEditionMintIds.length}`);
  console.log(`  Recent (last ${MINUTES}m): ${recentEditionMintIds.size}`);
  console.log(`  Old (to skip): ${allEditionMintIds.length - recentEditionMintIds.size}\n`);

  // Mark old tokens as tweeted
  const mintsSet = new Set(state.mints);
  let newMints = 0;
  for (const tokenId of allTokenIds) {
    if (!recentTokenIds.has(tokenId) && !mintsSet.has(tokenId)) {
      mintsSet.add(tokenId);
      newMints++;
    }
  }
  state.mints = Array.from(mintsSet);

  // Mark old editions as tweeted
  const editionsSet = new Set(state.editions);
  let newEditions = 0;
  for (const editionId of allEditionIds) {
    if (!recentEditionIds.has(editionId) && !editionsSet.has(editionId)) {
      editionsSet.add(editionId);
      newEditions++;
    }
  }
  state.editions = Array.from(editionsSet);

  // Mark old edition mints as tweeted
  const editionMintsSet = new Set(state.editionMints);
  let newEditionMints = 0;
  for (const mintId of allEditionMintIds) {
    if (!recentEditionMintIds.has(mintId) && !editionMintsSet.has(mintId)) {
      editionMintsSet.add(mintId);
      newEditionMints++;
    }
  }
  state.editionMints = Array.from(editionMintsSet);

  console.log('Changes:');
  console.log(`  Mints to skip: ${newMints}`);
  console.log(`  Editions to skip: ${newEditions}`);
  console.log(`  Edition mints to skip: ${newEditionMints}\n`);

  console.log('New state:');
  console.log(`  mints: ${state.mints.length}`);
  console.log(`  editions: ${state.editions.length}`);
  console.log(`  editionMints: ${state.editionMints.length}\n`);

  if (DRY_RUN) {
    console.log('[DRY RUN] Would write to:', TWEETED_FILE);
    console.log('[DRY RUN] No changes made.');
  } else {
    state.updatedAt = new Date().toISOString();
    fs.writeFileSync(TWEETED_FILE, JSON.stringify(state, null, 2));
    console.log(`Wrote to ${TWEETED_FILE}`);
    console.log('Done! Restart the bot to pick up changes.');
  }
}

main().catch(e => {
  console.error('Error:', e.message);
  process.exit(1);
});
