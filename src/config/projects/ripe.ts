/**
 * Project config: Funding Works Ripe.
 *
 * Custom contract with mint / remint / burn events. Demonstrates how to
 * register additional non-standard ERC-721 events (see ABI below) and route
 * them through the same indexer + template pipeline.
 */
import type { ProjectConfig } from '../../types.js';
import type { Address } from 'viem';
import { mainnet } from 'viem/chains';

// FundingWorksRipe contract events we tweet:
//   - TokenMinted: primary mint
//   - Reminted: holder burns a slot to re-mint during the vesting window
//   - Burned: holder destroys their token outright (separate from remint)
export const FUNDING_WORKS_RIPE_ABI = [
  {
    type: 'event',
    name: 'TokenMinted',
    inputs: [
      { name: 'minter', type: 'address', indexed: true },
      { name: 'tokenId', type: 'uint256', indexed: true },
      { name: 'mintHash', type: 'bytes32', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'Reminted',
    inputs: [
      { name: 'minter', type: 'address', indexed: true },
      { name: 'tokenId', type: 'uint256', indexed: true },
      { name: 'vestedToOwner', type: 'uint256', indexed: false },
      { name: 'mintHash', type: 'bytes32', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'Burned',
    inputs: [
      { name: 'holder', type: 'address', indexed: true },
      { name: 'tokenId', type: 'uint256', indexed: true },
      { name: 'refundAmount', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'function',
    name: 'tokenURI',
    stateMutability: 'view',
    inputs: [{ name: 'tokenId', type: 'uint256' }],
    outputs: [{ name: '', type: 'string' }],
  },
] as const;

const MAINNET_CONTRACT = (process.env.RIPE_MAINNET_CONTRACT ||
  '0xA78846573c4eDA142DFe10335F560a5cF3486894') as Address;

const MAINNET_DEPLOYMENT_BLOCK = BigInt(
  process.env.RIPE_MAINNET_DEPLOYMENT_BLOCK || '25009880'
);

export const ripeConfig: ProjectConfig = {
  id: 'ripe',
  name: 'Funding Works Ripe',
  chains: [mainnet.id],

  contracts: {
    [mainnet.id]: {
      address: MAINNET_CONTRACT,
      deploymentBlock: MAINNET_DEPLOYMENT_BLOCK,
      abi: FUNDING_WORKS_RIPE_ABI,
    },
  },

  // The contract emits its own TokenMinted event with the actual minter; we
  // listen for that directly in chainPoller rather than relying on the
  // generic ERC721 Transfer path.
  events: {
    trackMints: false,
    trackAuctionBids: false,
    trackSales: false,
  },

  imageApi: {
    baseUrl: 'https://fund.ripe.wtf',
    tokenEndpoint: '/',
  },

  display: {
    baseUrl: 'https://fund.ripe.wtf',
    tokenPath: '/',
  },

  useDirectPolling: true,
};

export function getRipeContractAddress(): Address {
  return MAINNET_CONTRACT;
}
