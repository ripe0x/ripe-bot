/**
 * Address -> display-name resolver.
 *
 * Turns a raw 0x... into something a human will recognise on a tweet, in
 * this priority order:
 *   1. Cached lookup in `twitter-handles.json` (avoids burning rate limits
 *      on every poll).
 *   2. Farcaster connected X handle (via Neynar, if NEYNAR_API_KEY is set).
 *   3. ENS primary name (mainnet, forward + reverse resolution).
 *   4. Shortened hex (`0xabcd...1234`).
 *
 * The cache is a single JSON file persisted in DATA_DIR — slow first lookup,
 * fast afterwards.
 */
import type { Address } from 'viem';
import { normalize } from 'viem/ens';
import { getClient } from './viemClient.js';
import { mainnet } from 'viem/chains';
import type { EnrichedAddress } from '../types.js';
import fs from 'fs';
import path from 'path';

// ============================================================================
// Cache Configuration
// ============================================================================

const CACHE_TTL = 60 * 60 * 1000; // 1 hour for ENS cache
const DATA_DIR = process.env.DATA_DIR || './data';
const HANDLES_FILE = path.join(DATA_DIR, 'twitter-handles.json');

interface CacheEntry {
  value: string | null;
  timestamp: number;
}

// ENS name cache (in-memory with TTL)
const ensCache = new Map<string, CacheEntry>();

// Twitter handles cache (persisted to disk)
let twitterHandles: Record<string, string> = {};
let handlesLoaded = false;

// ============================================================================
// Twitter Handles Persistence
// ============================================================================

/**
 * Load Twitter handles from disk cache
 */
function loadTwitterHandles(): void {
  if (handlesLoaded) return;

  try {
    // Ensure data directory exists
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }

    if (fs.existsSync(HANDLES_FILE)) {
      const data = fs.readFileSync(HANDLES_FILE, 'utf-8');
      twitterHandles = JSON.parse(data);
      console.log(`[ENSResolver] Loaded ${Object.keys(twitterHandles).length} cached Twitter handles`);
    }
  } catch (error) {
    console.error('[ENSResolver] Error loading Twitter handles cache:', error);
    twitterHandles = {};
  }

  handlesLoaded = true;
}

/**
 * Save a Twitter handle to the persistent cache
 */
function saveTwitterHandle(address: Address, handle: string): void {
  const key = address.toLowerCase();
  twitterHandles[key] = handle;

  try {
    // Ensure data directory exists
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }

    fs.writeFileSync(HANDLES_FILE, JSON.stringify(twitterHandles, null, 2));
  } catch (error) {
    console.error('[ENSResolver] Error saving Twitter handle:', error);
  }
}

/**
 * Get a cached Twitter handle
 */
function getCachedTwitterHandle(address: Address): string | null {
  loadTwitterHandles();
  const key = address.toLowerCase();
  return twitterHandles[key] || null;
}

// ============================================================================
// Farcaster/Neynar Resolution
// ============================================================================

/**
 * Resolve Twitter/X handle via Farcaster (Neynar API)
 * Looks for verified X accounts linked to the Farcaster profile
 */
async function resolveFarcasterTwitterHandle(address: Address): Promise<string | null> {
  const apiKey = process.env.NEYNAR_API_KEY;
  if (!apiKey) {
    return null;
  }

  try {
    const url = `https://api.neynar.com/v2/farcaster/user/bulk-by-address?addresses=${address}`;
    const response = await fetch(url, {
      headers: {
        'x-api-key': apiKey,
        'Accept': 'application/json',
      },
    });

    if (!response.ok) {
      return null;
    }

    const data = await response.json() as Record<string, Array<{
      verified_accounts?: Array<{ platform: string; username: string }>;
    }>>;

    // Response format: { [address]: [{ verified_accounts: [{ platform, username }] }] }
    const users = data[address.toLowerCase()];
    if (!users || users.length === 0) {
      return null;
    }

    // Look for verified X/Twitter account
    for (const user of users) {
      const verifiedAccounts = user.verified_accounts || [];
      for (const account of verifiedAccounts) {
        if (account.platform === 'x' || account.platform === 'twitter') {
          return account.username;
        }
      }
    }

    return null;
  } catch (error) {
    // Silently fail - Farcaster lookup is optional
    return null;
  }
}

// ============================================================================
// ENS Resolution
// ============================================================================

/**
 * Resolve an address to its ENS name (if any)
 */
export async function resolveEns(address: Address): Promise<string | null> {
  const key = address.toLowerCase();

  // Check cache
  const cached = ensCache.get(key);
  if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.value;
  }

  try {
    // Always use mainnet for ENS resolution
    const client = getClient(mainnet.id);
    const ensName = await client.getEnsName({ address });

    // Cache the result
    ensCache.set(key, { value: ensName, timestamp: Date.now() });

    return ensName;
  } catch (error) {
    // Cache null on error to avoid repeated failed lookups
    ensCache.set(key, { value: null, timestamp: Date.now() });
    return null;
  }
}

/**
 * Resolve Twitter handle from ENS text records (com.twitter or twitter)
 */
async function resolveTwitterFromEns(ensName: string): Promise<string | null> {
  try {
    const client = getClient(mainnet.id);

    // Try com.twitter first (more common)
    let handle = await client.getEnsText({
      name: normalize(ensName),
      key: 'com.twitter',
    });

    // Fallback to twitter key
    if (!handle) {
      handle = await client.getEnsText({
        name: normalize(ensName),
        key: 'twitter',
      });
    }

    if (handle) {
      // Extract handle from URL if needed (e.g., https://twitter.com/username or https://x.com/username)
      const urlMatch = handle.match(/(?:twitter\.com|x\.com)\/([a-zA-Z0-9_]+)/i);
      if (urlMatch) {
        return urlMatch[1]!;
      }
      // Clean up handle - remove @ if present
      return handle.replace(/^@/, '');
    }

    return null;
  } catch (error) {
    return null;
  }
}

// ============================================================================
// Address Formatting
// ============================================================================

/**
 * Format an address for display (shortened if no ENS)
 */
export function formatAddress(address: Address): string {
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

/**
 * Format a Twitter handle for display
 */
function formatTwitterHandle(handle: string): string {
  // Ensure it starts with @
  return handle.startsWith('@') ? handle : `@${handle}`;
}

// ============================================================================
// Main Resolution Function
// ============================================================================

/**
 * Enrich an address with ENS name, Twitter handle, and display name
 *
 * Resolution priority:
 * 1. Cached Twitter handle (fastest)
 * 2. Farcaster verified X account (via Neynar)
 * 3. ENS text record (com.twitter or twitter)
 * 4. ENS name
 * 5. Truncated address (fallback)
 */
export async function enrichAddress(address: Address): Promise<EnrichedAddress> {
  // Load handles cache on first call
  loadTwitterHandles();

  // 1. Check cached Twitter handle
  const cachedHandle = getCachedTwitterHandle(address);
  if (cachedHandle) {
    // Still resolve ENS for metadata, but display Twitter handle
    const ensName = await resolveEns(address);
    return {
      address,
      ensName: ensName ?? undefined,
      twitterHandle: cachedHandle,
      displayName: formatTwitterHandle(cachedHandle),
    };
  }

  // 2. Try Farcaster/Neynar for verified X account
  const farcasterHandle = await resolveFarcasterTwitterHandle(address);
  if (farcasterHandle) {
    // Cache it for future use
    saveTwitterHandle(address, farcasterHandle);

    const ensName = await resolveEns(address);
    return {
      address,
      ensName: ensName ?? undefined,
      twitterHandle: farcasterHandle,
      displayName: formatTwitterHandle(farcasterHandle),
    };
  }

  // 3. Resolve ENS name first (needed for ENS text record lookup)
  const ensName = await resolveEns(address);

  // 4. Try ENS text record for Twitter handle
  if (ensName) {
    const ensTwitterHandle = await resolveTwitterFromEns(ensName);
    if (ensTwitterHandle) {
      // Cache it for future use
      saveTwitterHandle(address, ensTwitterHandle);

      return {
        address,
        ensName,
        twitterHandle: ensTwitterHandle,
        displayName: formatTwitterHandle(ensTwitterHandle),
      };
    }

    // 5. Fall back to ENS name if no Twitter handle
    return {
      address,
      ensName,
      displayName: ensName,
    };
  }

  // 6. Fallback to truncated address
  return {
    address,
    displayName: formatAddress(address),
  };
}

/**
 * Batch resolve multiple addresses with rate limiting
 */
export async function enrichAddresses(addresses: Address[]): Promise<Map<Address, EnrichedAddress>> {
  const results = new Map<Address, EnrichedAddress>();

  // Resolve in batches to avoid rate limits
  const batchSize = 5;
  for (let i = 0; i < addresses.length; i += batchSize) {
    const batch = addresses.slice(i, i + batchSize);
    const resolved = await Promise.all(batch.map((addr) => enrichAddress(addr)));
    batch.forEach((addr, idx) => {
      results.set(addr, resolved[idx]!);
    });

    // Small delay between batches to avoid rate limits
    if (i + batchSize < addresses.length) {
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  return results;
}

/**
 * Get a display string for an address (Twitter handle, ENS, or shortened address)
 */
export async function getDisplayName(address: Address): Promise<string> {
  const enriched = await enrichAddress(address);
  return enriched.displayName;
}

/**
 * Get a display string for an address WITHOUT Twitter handle (ENS or shortened address only)
 * Use this when you don't want to tag someone on Twitter
 */
export async function getDisplayNameNoTwitter(address: Address): Promise<string> {
  const ensName = await resolveEns(address);
  if (ensName) {
    return ensName;
  }
  return formatAddress(address);
}

/**
 * Clear the ENS cache
 */
export function clearEnsCache(): void {
  ensCache.clear();
}

/**
 * Get cache stats
 */
export function getEnsCacheStats(): { ensSize: number; twitterSize: number } {
  loadTwitterHandles();
  return {
    ensSize: ensCache.size,
    twitterSize: Object.keys(twitterHandles).length,
  };
}

/**
 * Manually add a Twitter handle to the cache
 * Useful for importing known handles
 */
export function addTwitterHandle(address: Address, handle: string): void {
  saveTwitterHandle(address, handle.replace(/^@/, ''));
}
