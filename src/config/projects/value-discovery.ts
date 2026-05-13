/**
 * Project config: Value Discovery.
 *
 * Uses the bundled GIF rendering service (`src/services/gifServer.ts`)
 * instead of an external image API, and tracks SuperRare Bazaar auction
 * bids rather than a bespoke auction house. Demonstrates the spread tracker
 * integration (`src/lib/spreadTracker.ts`).
 */
import type { ProjectConfig } from '../../types.js';
import type { Address } from 'viem';
import { mainnet, sepolia } from 'viem/chains';

// ERC721 Transfer event (standard)
const ERC721_TRANSFER_ABI = [
  {
    type: 'event',
    name: 'Transfer',
    inputs: [
      { name: 'from', type: 'address', indexed: true },
      { name: 'to', type: 'address', indexed: true },
      { name: 'tokenId', type: 'uint256', indexed: true },
    ],
  },
  {
    name: 'tokenURI',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [{ name: '', type: 'string' }],
  },
  {
    name: 'ownerOf',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [{ name: '', type: 'address' }],
  },
] as const;

// SpreadAuctionHouse events and functions
// Contract: 0xbd5bb23af073d313b2f6ea2879a4cca4ab6278d4
const SPREAD_AUCTION_HOUSE_ABI = [
  {
    type: 'event',
    name: 'AuctionBid',
    inputs: [
      { name: 'tokenId', type: 'uint256', indexed: true },
      { name: 'bidder', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
      { name: 'extended', type: 'bool', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'AuctionSettled',
    inputs: [
      { name: 'tokenId', type: 'uint256', indexed: true },
      { name: 'winner', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'AuctionCreated',
    inputs: [
      { name: 'tokenId', type: 'uint256', indexed: true },
      { name: 'auctionId', type: 'uint256', indexed: true },
    ],
  },
  {
    type: 'function',
    name: 'auctions',
    stateMutability: 'view',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [
      { name: 'tokenId', type: 'uint256' },
      { name: 'amount', type: 'uint256' },
      { name: 'startTime', type: 'uint256' },
      { name: 'endTime', type: 'uint256' },
      { name: 'createdAt', type: 'uint256' },
      { name: 'bidder', type: 'address' },
      { name: 'settled', type: 'bool' },
      { name: 'exists', type: 'bool' },
    ],
  },
] as const;

// ValueDiscoveryManager SpreadClosed event
const VALUE_DISCOVERY_MANAGER_ABI = [
  {
    type: 'event',
    name: 'SpreadClosed',
    inputs: [
      { name: 'spread', type: 'uint256', indexed: true },
      { name: 'spreadBps', type: 'uint256', indexed: false },
      { name: 'newMidHue', type: 'uint256', indexed: false },
      { name: 'closer', type: 'address', indexed: true },
    ],
  },
] as const;

// Contract addresses - loaded from environment
const MAINNET_CONTRACT = (process.env.VD_MAINNET_CONTRACT || '0xd9a3bCcb734f39d8F05EB0d159189C0b128F824d') as Address;
const SEPOLIA_CONTRACT = (process.env.VD_SEPOLIA_CONTRACT || '0x13Cf023c52658F52b205543683815a88686eD0D0') as Address;

// SpreadAuctionHouse addresses
const MAINNET_AUCTION_HOUSE = (process.env.VD_AUCTION_HOUSE || '0xbd5bb23af073d313b2f6ea2879a4cca4ab6278d4') as Address;
const SEPOLIA_AUCTION_HOUSE = (process.env.VD_SEPOLIA_AUCTION_HOUSE || '0x0000000000000000000000000000000000000000') as Address;

// ValueDiscoveryManager addresses (V3)
const MAINNET_MANAGER = (process.env.VD_MANAGER || '0xbcef76cc9ed35d6dc5356c6cf1ba7f080a9c9307') as Address;
const SEPOLIA_MANAGER = (process.env.VD_SEPOLIA_MANAGER || '0x0000000000000000000000000000000000000000') as Address;

// Uniswap V4 PoolManager (emits Swap events for all pools)
const UNISWAP_V4_POOL_MANAGER = (process.env.UNISWAP_V4_POOL_MANAGER || '0x000000000004444c5dc75cB358380D2e3dE08A90') as Address;

// Uniswap V4 pool IDs for VALUE token pairs
const VALUE_RARE_POOL_ID = (process.env.VD_VALUE_RARE_POOL_ID || '0x34863ca7248385cf5f5df778043c6646a4e5977d6f7de5afb4d378a3c513fc2b') as `0x${string}`;
const VALUE_WETH_POOL_ID = (process.env.VD_VALUE_WETH_POOL_ID || '0x57384f03415bfe1846c1c26bd392a619d538fe7cce232705577890bbc842f60b') as `0x${string}`;

// Deployment blocks (approximate)
const MAINNET_DEPLOYMENT_BLOCK = BigInt(process.env.VD_MAINNET_DEPLOYMENT_BLOCK || '0');
const SEPOLIA_DEPLOYMENT_BLOCK = BigInt(process.env.VD_SEPOLIA_DEPLOYMENT_BLOCK || '0');

export const valueDiscoveryConfig: ProjectConfig = {
  id: 'value-discovery',
  name: 'Value Discovery',
  chains: [mainnet.id, sepolia.id],

  contracts: {
    [mainnet.id]: {
      address: MAINNET_CONTRACT,
      deploymentBlock: MAINNET_DEPLOYMENT_BLOCK,
      abi: ERC721_TRANSFER_ABI,
    },
    [sepolia.id]: {
      address: SEPOLIA_CONTRACT,
      deploymentBlock: SEPOLIA_DEPLOYMENT_BLOCK,
      abi: ERC721_TRANSFER_ABI,
    },
  },

  events: {
    trackMints: false, // TODO: Enable for spread closed tweets
    trackAuctionBids: true,
    trackSales: false,
  },

  auction: {
    auctionHouseAddress: MAINNET_AUCTION_HOUSE,
    auctionHouseAbi: SPREAD_AUCTION_HOUSE_ABI,
  },

  // Use direct chain polling instead of Ponder (small collection)
  useDirectPolling: true,

  imageApi: {
    // VD uses pre-rendered videos served as static files (the bot's own
    // /public folder, or any other static host you want to point at).
    // Generate them with `npm run gif-server` and a one-off render script.
    baseUrl: process.env.VD_IMAGE_API_URL || '',
    tokenEndpoint: '/vd-videos/{tokenId}.mp4',
    mintTweetEndpoint: '/vd-videos/{tokenId}.mp4',
    thumbnailEndpoint: '/vd-videos/{tokenId}.mp4',
  },

  display: {
    baseUrl: 'https://value.ripe.wtf',
    tokenPath: '/spreads/{tokenId}',
  },
};

// Helper to get SpreadAuctionHouse address for a specific chain
export function getAuctionHouseAddress(chainId: number): Address {
  if (chainId === sepolia.id) {
    return SEPOLIA_AUCTION_HOUSE;
  }
  return MAINNET_AUCTION_HOUSE;
}

// Legacy alias for compatibility
export const getValueDiscoveryBazaarAddress = getAuctionHouseAddress;

// Helper to get ValueDiscoveryManager address for a specific chain
export function getManagerAddress(chainId: number): Address {
  if (chainId === sepolia.id) {
    return SEPOLIA_MANAGER;
  }
  return MAINNET_MANAGER;
}

// Uniswap V4 Swap event ABI (emitted by PoolManager)
const UNISWAP_V4_SWAP_ABI = [
  {
    type: 'event',
    name: 'Swap',
    inputs: [
      { name: 'id', type: 'bytes32', indexed: true },
      { name: 'sender', type: 'address', indexed: true },
      { name: 'amount0', type: 'int128', indexed: false },
      { name: 'amount1', type: 'int128', indexed: false },
      { name: 'sqrtPriceX96', type: 'uint160', indexed: false },
      { name: 'liquidity', type: 'uint128', indexed: false },
      { name: 'tick', type: 'int24', indexed: false },
      { name: 'fee', type: 'uint24', indexed: false },
    ],
  },
] as const;

// Helper to get Uniswap V4 PoolManager address
export function getPoolManagerAddress(): Address {
  return UNISWAP_V4_POOL_MANAGER;
}

// Helper to get VALUE pool IDs
export function getValuePoolIds(): { valueRare: `0x${string}`; valueWeth: `0x${string}` } {
  return {
    valueRare: VALUE_RARE_POOL_ID,
    valueWeth: VALUE_WETH_POOL_ID,
  };
}

// Export ABIs for use in chain poller
export { ERC721_TRANSFER_ABI, SPREAD_AUCTION_HOUSE_ABI, VALUE_DISCOVERY_MANAGER_ABI, UNISWAP_V4_SWAP_ABI };
