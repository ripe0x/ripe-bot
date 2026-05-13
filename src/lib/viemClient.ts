/**
 * viem JSON-RPC client factory.
 *
 * Centralises chain -> client construction so the rest of the code can ask
 * for `getClient(chainId)` without knowing the chain config. Supports
 * fallback transports: set `<CHAIN>_RPC_URL_FALLBACKS=url1,url2` to get
 * automatic failover when the primary RPC is rate-limited or down.
 */
import { createPublicClient, http, fallback, type Chain, type PublicClient } from 'viem';
import { mainnet, base, sepolia } from 'viem/chains';
import { getRpcUrls } from '../config/chains.js';

function getChain(chainId: number): Chain {
  switch (chainId) {
    case mainnet.id:
      return mainnet;
    case base.id:
      return base;
    case sepolia.id:
      return sepolia;
    default:
      throw new Error(`Unsupported chain ID: ${chainId}`);
  }
}

/**
 * Create a viem PublicClient for a specific chain.
 *
 * Each request tries the primary RPC first, then falls back to any URLs
 * configured in `<CHAIN>_RPC_URL_FALLBACKS` (comma-separated). viem's
 * fallback transport demotes a failing endpoint and retries on the next
 * one within the same request.
 */
export function getClient(chainId: number): PublicClient {
  const chain = getChain(chainId);
  const rpcUrls = getRpcUrls(chainId);

  const transports = rpcUrls.map((url) =>
    http(url, { timeout: 20_000, retryCount: 2, retryDelay: 1000 })
  );

  return createPublicClient({
    chain,
    transport: transports.length === 1
      ? transports[0]!
      : fallback(transports, { rank: false, retryCount: 0 }),
  });
}

/**
 * Get the current block number for a chain
 */
export async function getBlockNumber(chainId: number): Promise<bigint> {
  const client = getClient(chainId);
  return client.getBlockNumber();
}

/**
 * Get block timestamp
 */
export async function getBlockTimestamp(chainId: number, blockNumber: bigint): Promise<bigint> {
  const client = getClient(chainId);
  const block = await client.getBlock({ blockNumber });
  return block.timestamp;
}
