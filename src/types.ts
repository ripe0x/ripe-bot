import type { Address, Abi } from 'viem';

// ============================================================================
// Chain Types
// ============================================================================

export interface ChainConfig {
  id: number;
  name: string;
  rpcEnvVar: string;
  blockExplorer: string;
  isTestnet: boolean;
}

// ============================================================================
// Project Configuration Types
// ============================================================================

export interface ContractConfig {
  address: Address;
  deploymentBlock: bigint;
  abi: Abi;
}

export interface AuctionConfig {
  auctionHouseAddress: Address;
  auctionHouseAbi: Abi;
}

export interface ExhibitionConfig {
  address: Address;
  settledEventAbi: Abi;
}

export interface ImageApiConfig {
  baseUrl: string;
  tokenEndpoint: string; // e.g., "/images/{tokenId}"
  mintEndpoint?: string; // Optional endpoint for mint images (e.g., slideshow GIF)
  thumbnailEndpoint?: string; // Optional endpoint for static thumbnail PNG (e.g., "/api/token/{tokenId}/thumbnail.png")
  mintTweetEndpoint?: string; // Optional endpoint for animated thumbnail GIF for tweets (e.g., "/api/token/{tokenId}/thumbnail")
}

export interface DisplayConfig {
  baseUrl: string; // e.g., "https://tbam.art"
  tokenPath: string; // e.g., "/{tokenId}"
}

export interface EventTrackingConfig {
  trackMints: boolean;
  trackAuctionBids: boolean;
  trackAuctionCreated?: boolean;
  trackSales: boolean;
  trackRitualComplete?: boolean;
}

export interface ProjectConfig {
  id: string;
  name: string;
  chains: number[];
  contracts: Record<number, ContractConfig>;
  events: EventTrackingConfig;
  auction?: AuctionConfig;
  exhibition?: ExhibitionConfig;
  imageApi: ImageApiConfig;
  display: DisplayConfig;
  useDirectPolling?: boolean; // Use direct chain polling instead of Ponder
}

// ============================================================================
// Event Types
// ============================================================================

export type EventType = 'mint' | 'auction_created' | 'auction_bid' | 'auction_settled' | 'sale' | 'edition_created' | 'edition_mint' | 'ritual_complete';

export interface BaseEvent {
  type: EventType;
  projectId: string;
  chainId: number;
  tokenId: string;
  timestamp: number;
  transactionHash: string;
  blockNumber: bigint;
}

export interface MintEvent extends BaseEvent {
  type: 'mint';
  minter: Address;
  to: Address;
}

export interface AuctionCreatedEvent extends BaseEvent {
  type: 'auction_created';
  auctionId: string;
  reservePrice: bigint;
  duration: number; // seconds
  endTime: number | null; // null until first bid
}

export interface AuctionBidEvent extends BaseEvent {
  type: 'auction_bid';
  auctionId: string;
  bidder: Address;
  amount: bigint;
  firstBid: boolean;
  extended: boolean;
  endTime: number | null;
}

export interface AuctionSettledEvent extends BaseEvent {
  type: 'auction_settled';
  auctionId: string;
  winner: Address;
  amount: bigint;
}

export interface RitualCompleteEvent extends BaseEvent {
  type: 'ritual_complete';
  participant: Address;
  voidRecipient: Address;
  amountReleased: bigint;
  totalDistributionsCompleted: number;
}

export interface SaleEvent extends BaseEvent {
  type: 'sale';
  seller: Address;
  buyer: Address;
  price: bigint;
  marketplace: string;
  currency: string;
}

export interface EditionCreatedEvent extends BaseEvent {
  type: 'edition_created';
  editionId: string;
  printer: Address; // Who locked the token to create the edition
  duration: number; // Edition mint window in seconds
}

export interface EditionMintEvent extends BaseEvent {
  type: 'edition_mint';
  editionId: string;
  minter: Address;
  amount: number; // Number of editions minted
}

export type OnchainEvent = MintEvent | AuctionCreatedEvent | AuctionBidEvent | AuctionSettledEvent | RitualCompleteEvent | SaleEvent | EditionCreatedEvent | EditionMintEvent;

// ============================================================================
// Enriched Event Types (with resolved names, images, etc.)
// ============================================================================

export interface EnrichedAddress {
  address: Address;
  ensName?: string;
  twitterHandle?: string;
  displayName: string;
}

export interface EnrichedMintEvent extends MintEvent {
  minterResolved: EnrichedAddress;
  toResolved: EnrichedAddress;
  imageUrl?: string;
  tokenUrl: string;
  displayWindowId?: number; // Mint window number (with printRunOffset applied)
  ownershipCount?: number; // Total TBAM owned by recipient after this mint
}

export interface EnrichedAuctionCreatedEvent extends AuctionCreatedEvent {
  imageUrl?: string;
  tokenUrl: string;
  formattedReservePrice: string;
  formattedDuration: string;
}

export interface EnrichedAuctionBidEvent extends AuctionBidEvent {
  bidderResolved: EnrichedAddress;
  imageUrl?: string;
  tokenUrl: string;
  formattedAmount: string;
  timeRemaining?: string;
}

export interface EnrichedAuctionSettledEvent extends AuctionSettledEvent {
  winnerResolved: EnrichedAddress;
  imageUrl?: string;
  tokenUrl: string;
  formattedAmount: string;
}

export interface EnrichedRitualCompleteEvent extends RitualCompleteEvent {
  participantResolved: EnrichedAddress;
  voidRecipientResolved: EnrichedAddress;
  formattedAmountReleased: string;
}

export interface EnrichedSaleEvent extends SaleEvent {
  sellerResolved: EnrichedAddress;
  buyerResolved: EnrichedAddress;
  imageUrl?: string;
  tokenUrl: string;
  formattedPrice: string;
}

export interface EnrichedEditionCreatedEvent extends EditionCreatedEvent {
  printerResolved: EnrichedAddress;
  editionUrl: string;
  formattedDuration: string;
}

export interface EnrichedEditionMintEvent extends EditionMintEvent {
  minterResolved: EnrichedAddress;
  printerResolved: EnrichedAddress; // The account that created the edition by settling
  editionUrl: string;
}

export type EnrichedEvent = EnrichedMintEvent | EnrichedAuctionCreatedEvent | EnrichedAuctionBidEvent | EnrichedAuctionSettledEvent | EnrichedRitualCompleteEvent | EnrichedSaleEvent | EnrichedEditionCreatedEvent | EnrichedEditionMintEvent;

// ============================================================================
// State Types
// ============================================================================

export interface ProjectState {
  projectId: string;
  chainId: number;
  lastIndexedBlock: bigint;
  processedMints: Set<string>;
  processedAuctionBids: Set<string>; // txHash + logIndex
  processedSales: Set<string>; // marketplace tx hash
  lastSalesTimestamp: number;
  updatedAt: string;
}

export interface SerializedProjectState {
  projectId: string;
  chainId: number;
  lastIndexedBlock: string;
  processedMints: string[];
  processedAuctionBids: string[];
  processedSales: string[];
  lastSalesTimestamp: number;
  updatedAt: string;
}

// ============================================================================
// Tweet Types
// ============================================================================

export interface TweetContent {
  text: string;
  mediaBuffer?: Buffer;        // Single media (backwards compatible)
  mediaBuffers?: Buffer[];     // Multiple images
  altText?: string;            // For single media
  altTexts?: string[];         // For multiple media
}

export interface TweetResult {
  success: boolean;
  tweetId?: string;
  error?: string;
  dryRun?: boolean;
}

// ============================================================================
// CLI Types
// ============================================================================

export interface CliOptions {
  dryRun: boolean;
  project?: string;
  chain?: string;
  testMint?: string;
  testAuctionBid?: string;
  testSale?: string;
  verify: boolean;
}

// ============================================================================
// Auction Types
// ============================================================================

export interface AuctionData {
  auctionId: string;
  tokenId: string;
  tokenContract: Address;
  approved: boolean;
  amount: bigint;
  duration: bigint;
  firstBidTime: bigint;
  reservePrice: bigint;
  bidder: Address;
  endTime: number | null;
  state: 'not_found' | 'pending_approval' | 'waiting_for_bid' | 'active' | 'ended' | 'settled';
  blockTimestamp: number;
  lastUpdated: number;
}

// ============================================================================
// OpenSea Types
// ============================================================================

export interface OpenSeaSale {
  event_type: string;
  order_hash: string;
  chain: string;
  protocol_address: string;
  closing_date: number;
  nft: {
    identifier: string;
    collection: string;
    contract: string;
    token_standard: string;
    name: string;
    image_url: string;
  };
  quantity: number;
  seller: string;
  buyer: string;
  payment: {
    quantity: string;
    token_address: string;
    decimals: number;
    symbol: string;
  };
  transaction: string;
  event_timestamp: number;
}
