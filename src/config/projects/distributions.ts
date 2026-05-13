/**
 * Project config: Distributions.
 *
 * Base-chain only. Demonstrates a `ritual_complete` custom event and a
 * `DistributionAuction` contract type — see `RitualCompleteEvent` in
 * `src/types.ts`.
 */
import type { ProjectConfig } from '../../types.js';
import type { Address } from 'viem';
import { base } from 'viem/chains';

// DistributionAuction events and view functions
const DISTRIBUTION_AUCTION_ABI = [
  {
    type: 'event',
    name: 'AuctionCreated',
    inputs: [
      { name: 'distributionId', type: 'uint256', indexed: true },
      { name: 'duration', type: 'uint256', indexed: false },
      { name: 'reservePrice', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'AuctionBid',
    inputs: [
      { name: 'distributionId', type: 'uint256', indexed: true },
      { name: 'bidder', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
      { name: 'firstBid', type: 'bool', indexed: false },
      { name: 'extended', type: 'bool', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'AuctionSettled',
    inputs: [
      { name: 'distributionId', type: 'uint256', indexed: true },
      { name: 'winner', type: 'address', indexed: true },
      { name: 'amount', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'function',
    name: 'getAuction',
    stateMutability: 'view',
    inputs: [{ name: 'distributionId', type: 'uint256' }],
    outputs: [
      { name: 'distributionId', type: 'uint256' },
      { name: 'amount', type: 'uint256' },
      { name: 'duration', type: 'uint256' },
      { name: 'firstBidTime', type: 'uint256' },
      { name: 'reservePrice', type: 'uint256' },
      { name: 'bidder', type: 'address' },
      { name: 'settled', type: 'bool' },
    ],
  },
] as const;

// Distributor RitualComplete event
const DISTRIBUTOR_ABI = [
  {
    type: 'event',
    name: 'RitualComplete',
    inputs: [
      { name: 'ritualNumber', type: 'uint256', indexed: true },
      { name: 'participant', type: 'address', indexed: true },
      { name: 'voidRecipient', type: 'address', indexed: true },
      { name: 'amountReleased', type: 'uint256', indexed: false },
      { name: 'timestamp', type: 'uint256', indexed: false },
      { name: 'totalDistributionsCompleted', type: 'uint256', indexed: false },
    ],
  },
] as const;

// Contract addresses - loaded from environment
const BASE_AUCTION = (process.env.DIST_BASE_AUCTION || '0x25Df664cdAAA0977212AdAE4993107702911D8f9') as Address;
const BASE_DISTRIBUTOR = (process.env.DIST_BASE_DISTRIBUTOR || '0x006f606AA68FFC288af61667Ea020788FfD1EfEa') as Address;
const BASE_RENDERER = (process.env.DIST_BASE_RENDERER || '0xe5E4E1f6fc61616aD47B498405B9076a4FCE93E5') as Address;

// Deployment block (approximate)
const BASE_DEPLOYMENT_BLOCK = BigInt(process.env.DIST_BASE_DEPLOYMENT_BLOCK || '0');

export const distributionsConfig: ProjectConfig = {
  id: 'distributions',
  name: 'Distributions',
  chains: [base.id],

  contracts: {
    [base.id]: {
      address: BASE_AUCTION, // Primary contract for polling
      deploymentBlock: BASE_DEPLOYMENT_BLOCK,
      abi: DISTRIBUTION_AUCTION_ABI,
    },
  },

  events: {
    trackMints: false,
    trackAuctionBids: true,
    trackAuctionCreated: true,
    trackSales: false,
    trackRitualComplete: true,
  },

  auction: {
    auctionHouseAddress: BASE_AUCTION,
    auctionHouseAbi: DISTRIBUTION_AUCTION_ABI,
  },

  useDirectPolling: true,

  imageApi: {
    baseUrl: process.env.DIST_IMAGE_API_URL || '',
    tokenEndpoint: '',
  },

  display: {
    baseUrl: 'https://distributed.ripe.wtf',
    tokenPath: '/distributions/{tokenId}',
  },
};

// Helper to get DistributionAuction address
export function getDistributionAuctionAddress(): Address {
  return BASE_AUCTION;
}

// Helper to get Distributor address
export function getDistributorAddress(): Address {
  return BASE_DISTRIBUTOR;
}

// Helper to get Renderer address
export function getRendererAddress(): Address {
  return BASE_RENDERER;
}

// Export ABIs for use in chain poller
export { DISTRIBUTION_AUCTION_ABI, DISTRIBUTOR_ABI };
