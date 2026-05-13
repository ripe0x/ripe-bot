/**
 * Project config: LAYER burn events.
 *
 * Minimal project that only tracks burn-related events on a single
 * contract. Good reference for "I just want one custom event tweeted" —
 * no auction house, no edition system, no secondary sales.
 */
import type { ProjectConfig } from '../../types.js';
import type { Address } from 'viem';
import { mainnet } from 'viem/chains';

// LAYER token's BurnRouter contract emits two events we tweet on.
export const LAYER_BURN_ROUTER_ABI = [
  {
    type: 'event',
    name: 'LayerBurnedDirectly',
    inputs: [
      { name: 'amount', type: 'uint256', indexed: false },
    ],
  },
  {
    type: 'event',
    name: 'WethProcessedForLayerBurn',
    inputs: [
      { name: 'wethIn', type: 'uint256', indexed: false },
      { name: 'layerOut', type: 'uint256', indexed: false },
    ],
  },
] as const;

const BURN_ROUTER = (process.env.LAYER_BURN_ROUTER ||
  '0x2eDbDF011768D8cd4ef537658B41440900C52000') as Address;

const LAYER_TOKEN = (process.env.LAYER_TOKEN ||
  '0xb7287e4A5b605aB92A8589C62af8A4ebD347E6c9') as Address;

// Set to "near current head" by default — first run starts from here, posting
// no historical events. Override via env to a lower block if you want backfill.
const MAINNET_DEPLOYMENT_BLOCK = BigInt(
  process.env.LAYER_BURNS_DEPLOYMENT_BLOCK || '24990000'
);

// LAYER's deploy supply, used for the % burned line. 1B with 18 decimals.
export const LAYER_GENESIS_SUPPLY = 1_000_000_000n * 10n ** 18n;

export const layerBurnsConfig: ProjectConfig = {
  id: 'layer-burns',
  name: 'LAYER Burn Events',
  chains: [mainnet.id],

  contracts: {
    [mainnet.id]: {
      address: BURN_ROUTER,
      deploymentBlock: MAINNET_DEPLOYMENT_BLOCK,
      abi: LAYER_BURN_ROUTER_ABI,
    },
  },

  // No standard event tracking — we wire two custom handlers in chainPoller
  // for LayerBurnedDirectly and WethProcessedForLayerBurn.
  events: {
    trackMints: false,
    trackAuctionBids: false,
    trackSales: false,
  },

  imageApi: {
    baseUrl: '',
    tokenEndpoint: '',
  },

  display: {
    baseUrl: 'https://artcoins.art',
    tokenPath: '/0xb7287e4A5b605aB92A8589C62af8A4ebD347E6c9',
  },

  useDirectPolling: true,
};

export function getLayerBurnRouterAddress(): Address {
  return BURN_ROUTER;
}

export function getLayerTokenAddress(): Address {
  return LAYER_TOKEN;
}
