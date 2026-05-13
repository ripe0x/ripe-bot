import { formatEther } from 'viem';

/**
 * Format ETH value without trailing zeros
 */
export function formatEth(value: bigint, decimals = 4): string {
  const eth = formatEther(value);
  const num = parseFloat(eth);

  if (num === 0) return '0';
  if (num < 0.0001) return '<0.0001';

  return num.toFixed(decimals).replace(/\.?0+$/, '');
}

/**
 * Format a duration in seconds to human readable string
 */
export function formatDuration(seconds: number): string {
  if (seconds < 0) return 'ended';
  if (seconds === 0) return 'ending now';

  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  const parts: string[] = [];

  if (days > 0) {
    parts.push(`${days}d`);
  }
  if (hours > 0 || days > 0) {
    parts.push(`${hours}h`);
  }
  if (minutes > 0 || hours > 0 || days > 0) {
    parts.push(`${minutes}m`);
  }
  if (secs > 0 && days === 0) {
    parts.push(`${secs}s`);
  }

  return parts.join(' ') || '0s';
}

/**
 * Format time remaining for auction
 */
export function formatTimeRemaining(endTime: number | null): string | undefined {
  if (!endTime) return undefined;

  const now = Math.floor(Date.now() / 1000);
  const remaining = endTime - now;

  if (remaining <= 0) return 'ended';

  return formatDuration(remaining);
}

/**
 * Format a token ID with optional project name
 */
export function formatTokenId(tokenId: string, projectName?: string): string {
  if (projectName) {
    return `${projectName} #${tokenId}`;
  }
  return `#${tokenId}`;
}

/**
 * Truncate text to fit within character limit
 */
export function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength - 3) + '...';
}

/**
 * Build a token URL from project config
 */
export function buildTokenUrl(baseUrl: string, tokenPath: string, tokenId: string): string {
  return baseUrl + tokenPath.replace('{tokenId}', tokenId);
}

/**
 * Format price with currency symbol
 */
export function formatPrice(value: bigint, decimals = 18, symbol = 'ETH'): string {
  const num = Number(value) / Math.pow(10, decimals);

  if (num === 0) return `0 ${symbol}`;
  if (num < 0.0001) return `<0.0001 ${symbol}`;

  const formatted = num.toFixed(4).replace(/\.?0+$/, '');
  return `${formatted} ${symbol}`;
}

/**
 * Pluralize a word based on count
 */
export function pluralize(count: number, singular: string, plural?: string): string {
  if (count === 1) return singular;
  return plural || `${singular}s`;
}
