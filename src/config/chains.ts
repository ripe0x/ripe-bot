/**
 * Supported chains.
 *
 * To add a new chain: import it from `viem/chains`, add a `ChainConfig`
 * entry, extend the switch in `getChainById`, and add a matching RPC env
 * var to `.env.example`. Everything else (indexers, viem client, tweet
 * formatters) reads the chain through these helpers.
 */
import type { ChainConfig } from '../types.js';
import { mainnet, base, sepolia } from 'viem/chains';

export const CHAIN_CONFIGS: Record<number, ChainConfig> = {
  [mainnet.id]: {
    id: mainnet.id,
    name: 'Ethereum',
    rpcEnvVar: 'MAINNET_RPC_URL',
    blockExplorer: 'https://etherscan.io',
    isTestnet: false,
  },
  [base.id]: {
    id: base.id,
    name: 'Base',
    rpcEnvVar: 'BASE_RPC_URL',
    blockExplorer: 'https://basescan.org',
    isTestnet: false,
  },
  [sepolia.id]: {
    id: sepolia.id,
    name: 'Sepolia',
    rpcEnvVar: 'SEPOLIA_RPC_URL',
    blockExplorer: 'https://sepolia.etherscan.io',
    isTestnet: true,
  },
};

export const SUPPORTED_CHAIN_IDS = Object.keys(CHAIN_CONFIGS).map(Number);

export function getChainConfig(chainId: number): ChainConfig | undefined {
  return CHAIN_CONFIGS[chainId];
}

export function getChainById(chainId: number) {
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

export function getRpcUrls(chainId: number): string[] {
  const config = CHAIN_CONFIGS[chainId];
  if (!config) {
    throw new Error(`Unsupported chain ID: ${chainId}`);
  }

  const primary = process.env[config.rpcEnvVar];
  if (!primary) {
    throw new Error(`Missing environment variable: ${config.rpcEnvVar}`);
  }

  const fallbacksRaw = process.env[`${config.rpcEnvVar}_FALLBACKS`] ?? '';
  const fallbacks = fallbacksRaw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  return [primary, ...fallbacks];
}

export function getBlockExplorerTxUrl(chainId: number, txHash: string): string {
  const config = CHAIN_CONFIGS[chainId];
  if (!config) {
    return `https://etherscan.io/tx/${txHash}`;
  }
  return `${config.blockExplorer}/tx/${txHash}`;
}

export function getBlockExplorerAddressUrl(chainId: number, address: string): string {
  const config = CHAIN_CONFIGS[chainId];
  if (!config) {
    return `https://etherscan.io/address/${address}`;
  }
  return `${config.blockExplorer}/address/${address}`;
}
