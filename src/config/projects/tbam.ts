/**
 * Project config: TBAM (To Be A Machine).
 *
 * Full-featured example: ERC-721 mints, an auction house, edition prints,
 * secondary sales, and a custom image API. Useful as a reference when
 * adding a new project — most of the surface area is exercised here.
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
] as const;

// TBAM Machine contract - minimal ABI for reading
const MACHINE_ABI = [
  ...ERC721_TRANSFER_ABI,
  {
    name: 'totalSupply',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
  },
  {
    name: 'ownerOf',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [{ name: '', type: 'address' }],
  },
  {
    name: 'tokenURI',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [{ name: '', type: 'string' }],
  },
] as const;

// Zora-style Auction House ABI (events only for indexing)
const AUCTION_HOUSE_ABI = [
  {
    type: 'event',
    name: 'AuctionBid',
    inputs: [
      { name: 'auctionId', type: 'uint256', indexed: true },
      { name: 'tokenId', type: 'uint256', indexed: true },
      { name: 'tokenContract', type: 'address', indexed: true },
      { name: 'sender', type: 'address', indexed: false },
      { name: 'value', type: 'uint256', indexed: false },
      { name: 'firstBid', type: 'bool', indexed: false },
      { name: 'extended', type: 'bool', indexed: false },
      { name: 'calibrationSeed', type: 'bytes32', indexed: false },
    ],
  },
  {
    type: 'function',
    name: 'auctions',
    inputs: [{ name: 'auctionId', type: 'uint256' }],
    outputs: [
      { name: 'tokenId', type: 'uint256' },
      { name: 'tokenContract', type: 'address' },
      { name: 'approved', type: 'bool' },
      { name: 'amount', type: 'uint256' },
      { name: 'duration', type: 'uint256' },
      { name: 'firstBidTime', type: 'uint256' },
      { name: 'reservePrice', type: 'uint256' },
      { name: 'curatorFeePercentage', type: 'uint8' },
      { name: 'tokenOwner', type: 'address' },
      { name: 'bidder', type: 'address' },
      { name: 'curator', type: 'address' },
      { name: 'auctionCurrency', type: 'address' },
    ],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: 'timeBuffer',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
  },
] as const;

// Contract addresses - loaded from environment
const MAINNET_CONTRACT = (process.env.TBAM_MAINNET_CONTRACT || '0x0000000000000000000000000000000000000000') as Address;
const SEPOLIA_CONTRACT = (process.env.TBAM_SEPOLIA_CONTRACT || '0x0000000000000000000000000000000000000000') as Address;
const MAINNET_AUCTION_HOUSE = (process.env.TBAM_MAINNET_AUCTION_HOUSE || '0x0000000000000000000000000000000000000000') as Address;
const SEPOLIA_AUCTION_HOUSE = (process.env.TBAM_SEPOLIA_AUCTION_HOUSE || '0x0000000000000000000000000000000000000000') as Address;
const EXHIBITION_ADDRESS = (process.env.TBAM_EXHIBITION_ADDRESS || '0x0000000000000000000000000000000000000000') as Address;

// Exhibition contract - Settled event ABI
const EXHIBITION_SETTLED_ABI = [
  {
    type: 'event',
    name: 'Settled',
    inputs: [
      { name: 'tokenId', type: 'uint256', indexed: true },
      { name: 'settler', type: 'address', indexed: true },
      { name: 'blockNumber', type: 'uint256', indexed: false },
      { name: 'nodeId', type: 'uint256', indexed: false },
    ],
  },
] as const;

// Deployment blocks (approximate - adjust for actual deployment)
const MAINNET_DEPLOYMENT_BLOCK = BigInt(process.env.TBAM_MAINNET_DEPLOYMENT_BLOCK || '0');
const SEPOLIA_DEPLOYMENT_BLOCK = BigInt(process.env.TBAM_SEPOLIA_DEPLOYMENT_BLOCK || '0');

export const tbamConfig: ProjectConfig = {
  id: 'tbam',
  name: 'To Be A Machine',
  chains: [mainnet.id, sepolia.id],

  contracts: {
    [mainnet.id]: {
      address: MAINNET_CONTRACT,
      deploymentBlock: MAINNET_DEPLOYMENT_BLOCK,
      abi: MACHINE_ABI,
    },
    [sepolia.id]: {
      address: SEPOLIA_CONTRACT,
      deploymentBlock: SEPOLIA_DEPLOYMENT_BLOCK,
      abi: MACHINE_ABI,
    },
  },

  events: {
    trackMints: true,
    trackAuctionBids: true,
    trackSales: true,
  },

  auction: {
    auctionHouseAddress: MAINNET_AUCTION_HOUSE, // Use mainnet by default, override per chain
    auctionHouseAbi: AUCTION_HOUSE_ABI,
  },

  exhibition: EXHIBITION_ADDRESS !== '0x0000000000000000000000000000000000000000'
    ? { address: EXHIBITION_ADDRESS, settledEventAbi: EXHIBITION_SETTLED_ABI }
    : undefined,

  imageApi: {
    baseUrl: process.env.TBAM_IMAGE_API_URL || 'https://tbam-api.fly.dev',
    tokenEndpoint: '/api/token/{tokenId}',
    mintEndpoint: '/api/token/{tokenId}/slideshow',
    thumbnailEndpoint: '/api/token/{tokenId}/thumbnail.png', // Static PNG for tokenURI
    mintTweetEndpoint: '/api/token/{tokenId}/thumbnail', // Animated GIF DNA card for tweets
  },

  display: {
    baseUrl: 'https://tbam.ripe.wtf',
    tokenPath: '/machines/{tokenId}',
  },
};

// Helper to get exhibition address
export function getTbamExhibitionAddress(): Address {
  return EXHIBITION_ADDRESS;
}

// Helper to get auction house address for a specific chain
export function getTbamAuctionHouseAddress(chainId: number): Address {
  if (chainId === sepolia.id) {
    return SEPOLIA_AUCTION_HOUSE;
  }
  return MAINNET_AUCTION_HOUSE;
}
