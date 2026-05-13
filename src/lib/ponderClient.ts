/**
 * Ponder Client
 *
 * Queries a Ponder (https://ponder.sh) GraphQL API for indexed contract
 * events. Some projects use Ponder for richer indexing than the direct
 * chainPoller can do (e.g. nested entity relationships, computed fields).
 *
 * Set PONDER_URL to your Ponder service. Projects that don't use Ponder
 * (most of them) ignore this client entirely — see `useDirectPolling` on
 * each ProjectConfig.
 */

const PONDER_URL = process.env.PONDER_URL || '';

export interface PonderToken {
  id: string;
  mintBlock: string;
  mintBlockHash: string;
  mintTimestamp: string;
  mintTxHash: string;
  owner: string;
  locked: boolean;
}

export interface PonderAuctionBid {
  id: string;
  auctionId: string;
  bidder: string;
  amount: string;
  block: string;
  timestamp: string;
  extended: boolean;
  firstBid: boolean;
  calibrationSeed: string | null;
}

export interface PonderAuction {
  id: string;
  tokenId: string;
  highestBidder: string | null;
  highestBid: string;
  endTime: string | null;
  settled: boolean;
}

export interface PonderEdition {
  id: string;
  printer: string;
  openUntil: string;
  startBlock: string;
  startTimestamp: string;
  totalMinted: string;
}

export interface PonderEditionMint {
  id: string;
  editionId: string;
  minter: string;
  amount: string;
  totalPaid: string;
  block: string;
  timestamp: string;
}

/**
 * Execute a GraphQL query against Ponder
 */
async function query<T>(graphqlQuery: string, variables?: Record<string, unknown>): Promise<T> {
  const response = await fetch(PONDER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: graphqlQuery, variables }),
  });

  if (!response.ok) {
    throw new Error(`Ponder query failed: ${response.status} ${response.statusText}`);
  }

  const result = await response.json() as { data?: T; errors?: Array<{ message: string }> };

  if (result.errors && result.errors.length > 0) {
    throw new Error(`Ponder GraphQL error: ${result.errors[0]!.message}`);
  }

  return result.data as T;
}

/**
 * Get all tokens (mints) with pagination
 * Ponder has a max limit of 1000, so we paginate using token ID (not timestamp,
 * since batch mints share the same timestamp and would be skipped)
 */
export async function getAllTokens(): Promise<PonderToken[]> {
  const PAGE_SIZE = 1000;
  const allTokens: PonderToken[] = [];
  let lastId = '-1'; // Start before token 0
  let hasMore = true;

  while (hasMore) {
    const result = await query<{ tokens: { items: PonderToken[] } }>(`
      query AllTokens($sinceId: BigInt!) {
        tokens(where: { id_gt: $sinceId }, orderBy: "id", orderDirection: "asc", limit: ${PAGE_SIZE}) {
          items {
            id
            mintBlock
            mintBlockHash
            mintTimestamp
            mintTxHash
            owner
            locked
          }
        }
      }
    `, { sinceId: lastId });

    const tokens = result.tokens.items;
    if (tokens.length === 0) {
      hasMore = false;
    } else {
      allTokens.push(...tokens);
      lastId = tokens[tokens.length - 1]!.id;
      // If we got less than PAGE_SIZE, we've reached the end
      if (tokens.length < PAGE_SIZE) {
        hasMore = false;
      }
    }
  }

  return allTokens;
}

/**
 * Get recent tokens (mints) since a timestamp
 */
export async function getRecentTokens(sinceTimestamp: number): Promise<PonderToken[]> {
  const result = await query<{ tokens: { items: PonderToken[] } }>(`
    query RecentTokens($since: BigInt!) {
      tokens(where: { mintTimestamp_gte: $since }, orderBy: "mintTimestamp", orderDirection: "asc", limit: 100) {
        items {
          id
          mintBlock
          mintBlockHash
          mintTimestamp
          mintTxHash
          owner
          locked
        }
      }
    }
  `, { since: sinceTimestamp.toString() });

  return result.tokens.items;
}

/**
 * Get all auction bids
 */
export async function getAllBids(): Promise<PonderAuctionBid[]> {
  const result = await query<{ auctionBids: { items: PonderAuctionBid[] } }>(`
    query AllBids {
      auctionBids(orderBy: "timestamp", orderDirection: "asc", limit: 1000) {
        items {
          id
          auctionId
          bidder
          amount
          block
          timestamp
          extended
          firstBid
          calibrationSeed
        }
      }
    }
  `);

  return result.auctionBids.items;
}

/**
 * Get recent auction bids since a timestamp
 */
export async function getRecentBids(sinceTimestamp: number): Promise<PonderAuctionBid[]> {
  const result = await query<{ auctionBids: { items: PonderAuctionBid[] } }>(`
    query RecentBids($since: BigInt!) {
      auctionBids(where: { timestamp_gte: $since }, orderBy: "timestamp", orderDirection: "asc", limit: 100) {
        items {
          id
          auctionId
          bidder
          amount
          block
          timestamp
          extended
          firstBid
          calibrationSeed
        }
      }
    }
  `, { since: sinceTimestamp.toString() });

  return result.auctionBids.items;
}

/**
 * Get auction by ID
 */
export async function getAuction(auctionId: string): Promise<PonderAuction | null> {
  const result = await query<{ auction: PonderAuction | null }>(`
    query Auction($id: BigInt!) {
      auction(id: $id) {
        id
        tokenId
        highestBidder
        highestBid
        endTime
        settled
      }
    }
  `, { id: auctionId });

  return result.auction;
}

/**
 * Get all auctions
 */
export async function getAllAuctions(): Promise<PonderAuction[]> {
  const result = await query<{ auctions: { items: PonderAuction[] } }>(`
    query AllAuctions {
      auctions(orderBy: "id", orderDirection: "asc", limit: 100) {
        items {
          id
          tokenId
          highestBidder
          highestBid
          endTime
          settled
        }
      }
    }
  `);

  return result.auctions.items;
}

/**
 * Get all editions with pagination
 * Ponder has a max limit of 1000, so we paginate using edition ID (not timestamp,
 * since editions locked in the same tx share the same timestamp and would be skipped)
 */
export async function getAllEditions(): Promise<PonderEdition[]> {
  const PAGE_SIZE = 1000;
  const allEditions: PonderEdition[] = [];
  let lastId = '-1'; // Start before edition 0
  let hasMore = true;

  while (hasMore) {
    const result = await query<{ editions: { items: PonderEdition[] } }>(`
      query AllEditions($sinceId: BigInt!) {
        editions(where: { id_gt: $sinceId }, orderBy: "id", orderDirection: "asc", limit: ${PAGE_SIZE}) {
          items {
            id
            printer
            openUntil
            startBlock
            startTimestamp
            totalMinted
          }
        }
      }
    `, { sinceId: lastId });

    const editions = result.editions.items;
    if (editions.length === 0) {
      hasMore = false;
    } else {
      allEditions.push(...editions);
      lastId = editions[editions.length - 1]!.id;
      // If we got less than PAGE_SIZE, we've reached the end
      if (editions.length < PAGE_SIZE) {
        hasMore = false;
      }
    }
  }

  return allEditions;
}

/**
 * Get edition by ID
 */
export async function getEdition(editionId: string): Promise<PonderEdition | null> {
  const result = await query<{ edition: PonderEdition | null }>(`
    query Edition($id: BigInt!) {
      edition(id: $id) {
        id
        printer
        openUntil
        startBlock
        startTimestamp
        totalMinted
      }
    }
  `, { id: editionId });

  return result.edition;
}

/**
 * Get all edition mints with pagination
 * Ponder has a max limit of 1000, so we paginate using block number (not timestamp,
 * since multiple mints in the same block share the same timestamp and would be skipped)
 */
export async function getAllEditionMints(): Promise<PonderEditionMint[]> {
  const PAGE_SIZE = 1000;
  const allMints: PonderEditionMint[] = [];
  let lastBlock = '0';
  let hasMore = true;

  while (hasMore) {
    const result = await query<{ editionMints: { items: PonderEditionMint[] } }>(`
      query AllEditionMints($sinceBlock: BigInt!) {
        editionMints(where: { block_gte: $sinceBlock }, orderBy: "block", orderDirection: "asc", limit: ${PAGE_SIZE}) {
          items {
            id
            editionId
            minter
            amount
            totalPaid
            block
            timestamp
          }
        }
      }
    `, { sinceBlock: lastBlock });

    const mints = result.editionMints.items;
    if (mints.length === 0) {
      hasMore = false;
    } else {
      // Filter out duplicates from previous page (same block)
      const newMints = allMints.length === 0
        ? mints
        : mints.filter(m => !allMints.some(existing => existing.id === m.id));

      if (newMints.length === 0) {
        // All duplicates, move to next block
        lastBlock = (BigInt(lastBlock) + 1n).toString();
      } else {
        allMints.push(...newMints);
        lastBlock = mints[mints.length - 1]!.block;
        // If we got less than PAGE_SIZE, we've reached the end
        if (mints.length < PAGE_SIZE) {
          hasMore = false;
        }
      }
    }
  }

  return allMints;
}

/**
 * Get the number of tokens owned by an address
 */
export async function getTokenCountByOwner(owner: string): Promise<number> {
  try {
    const result = await query<{ tokens: { items: { id: string }[] } }>(`
      query TokensByOwner($owner: String!) {
        tokens(where: { owner: $owner }, limit: 1000) {
          items { id }
        }
      }
    `, { owner: owner.toLowerCase() });

    return result.tokens.items.length;
  } catch (error) {
    console.error('[PonderClient] Error fetching token count:', error);
    return 0;
  }
}

/**
 * Check if Ponder is healthy
 */
export async function isPonderHealthy(): Promise<boolean> {
  if (!PONDER_URL) return false;
  try {
    const response = await fetch(`${PONDER_URL}/health`);
    return response.ok;
  } catch {
    return false;
  }
}
