/**
 * Secondary-sales indexer.
 *
 * Polls the OpenSea Events API for `sale` events on the configured contract.
 * Secondary sales aren't directly readable from chain logs (they go through
 * Seaport with complex offer/consideration arrays), so we trust OpenSea's
 * decoded view and reconcile by transaction hash.
 *
 * Requires OPENSEA_API_KEY. Skip configuring this if the project doesn't
 * care about secondary tracking.
 */
import { BaseIndexer, type IndexerConfig } from './baseIndexer.js';
import { saveState, isSaleProcessed, updateLastSalesTimestamp } from '../lib/stateManager.js';
import type { SaleEvent, OpenSeaSale } from '../types.js';
import type { Address } from 'viem';

// OpenSea API base URLs
const OPENSEA_API_BASE = 'https://api.opensea.io/api/v2';

// Sales polling interval
const SALES_POLLING_INTERVAL = 90_000; // 90 seconds

export interface SalesIndexerConfig extends IndexerConfig {
  collectionSlug?: string; // OpenSea collection slug
  contractAddress: Address;
}

/**
 * Sales Indexer
 * Fetches secondary sales from OpenSea API
 */
export class SalesIndexer extends BaseIndexer {
  private collectionSlug?: string;
  private contractAddress: Address;
  private apiKey: string;

  private disabled = false;
  private notFoundLogged = false;

  constructor(config: SalesIndexerConfig) {
    super({ ...config, pollingInterval: SALES_POLLING_INTERVAL });

    this.collectionSlug = config.collectionSlug;
    this.contractAddress = config.contractAddress;

    const apiKey = process.env.OPENSEA_API_KEY;
    if (!apiKey) {
      console.warn(`[${this.name}] OPENSEA_API_KEY not set - sales tracking disabled`);
      this.disabled = true;
    }
    this.apiKey = apiKey || '';

    // Disable for zero address (env var not set)
    if (this.contractAddress === '0x0000000000000000000000000000000000000000') {
      console.warn(`[${this.name}] Contract address not configured - sales tracking disabled`);
      this.disabled = true;
    }

    // Disable for testnets (OpenSea has limited testnet support)
    if (config.chainId === 11155111) {
      console.warn(`[${this.name}] Sepolia not supported by OpenSea - sales tracking disabled`);
      this.disabled = true;
    }
  }

  get name(): string {
    return `SalesIndexer[${this.config.project.id}/${this.config.chainId}]`;
  }

  protected async index(): Promise<void> {
    if (this.disabled) {
      return;
    }

    try {
      const sales = await this.fetchRecentSales();

      for (const sale of sales) {
        await this.processSale(sale);
      }
    } catch (error) {
      // Log but don't spam - 404 means collection not indexed by OpenSea yet
      if (error instanceof Error && error.message.includes('404')) {
        // Only log once per session for 404s
        if (!this.notFoundLogged) {
          console.warn(`[${this.name}] Collection not found on OpenSea (may not be indexed yet)`);
          this.notFoundLogged = true;
        }
      } else {
        console.error(`[${this.name}] Error fetching sales:`, error);
      }
    }
  }

  private async fetchRecentSales(): Promise<OpenSeaSale[]> {
    // Calculate timestamp for fetching (since last check or last 24 hours)
    const since = this.state.lastSalesTimestamp || Math.floor(Date.now() / 1000) - 86400;

    // Build the API URL
    let url: string;
    if (this.collectionSlug) {
      url = `${OPENSEA_API_BASE}/events/collection/${this.collectionSlug}?event_type=sale&after=${since}`;
    } else {
      // Use contract address
      const chain = this.getOpenSeaChain();
      url = `${OPENSEA_API_BASE}/events/chain/${chain}/contract/${this.contractAddress}?event_type=sale&after=${since}`;
    }

    const response = await fetch(url, {
      headers: {
        'X-API-KEY': this.apiKey,
        Accept: 'application/json',
      },
    });

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`OpenSea API error: ${response.status} ${text}`);
    }

    const data = (await response.json()) as { asset_events?: OpenSeaSale[] };

    // Update last timestamp
    updateLastSalesTimestamp(this.state, Math.floor(Date.now() / 1000));
    saveState(this.state);

    return data.asset_events || [];
  }

  private getOpenSeaChain(): string {
    switch (this.config.chainId) {
      case 1:
        return 'ethereum';
      case 8453:
        return 'base';
      case 11155111:
        return 'sepolia';
      default:
        return 'ethereum';
    }
  }

  private async processSale(sale: OpenSeaSale): Promise<void> {
    // Create unique sale ID
    const saleId = sale.order_hash || sale.transaction;

    if (!saleId) {
      console.warn(`[${this.name}] Sale without ID:`, sale);
      return;
    }

    // Skip if already processed
    if (isSaleProcessed(this.state, saleId)) {
      return;
    }

    const tokenId = sale.nft?.identifier;
    if (!tokenId) {
      console.warn(`[${this.name}] Sale without token ID:`, sale);
      return;
    }

    // Parse the payment amount
    const decimals = sale.payment?.decimals || 18;
    const quantity = BigInt(sale.payment?.quantity || '0');
    const symbol = sale.payment?.symbol || 'ETH';

    const event: SaleEvent = {
      type: 'sale',
      projectId: this.config.project.id,
      chainId: this.config.chainId,
      tokenId,
      timestamp: sale.event_timestamp || Math.floor(Date.now() / 1000),
      transactionHash: sale.transaction,
      blockNumber: 0n, // OpenSea doesn't provide block number
      seller: sale.seller as Address,
      buyer: sale.buyer as Address,
      price: quantity,
      marketplace: 'OpenSea',
      currency: symbol,
    };

    const priceEth = Number(quantity) / Math.pow(10, decimals);
    console.log(
      `[${this.name}] New sale: Token #${tokenId} sold for ${priceEth.toFixed(4)} ${symbol}`
    );

    this.emitEvent(event);
  }
}
