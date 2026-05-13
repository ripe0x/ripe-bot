/**
 * Bot entrypoint.
 *
 * Wires together every subsystem: loads project configs, initialises the
 * Twitter client, starts the event poller(s) per (project, chain), boots the
 * daily and weekly recap schedulers, and stands up the Express server that
 * exposes the preview dashboard and health/stats/seed API.
 *
 * CLI flags:
 *   --dry-run            Log tweets instead of posting (also set via DRY_RUN env)
 *   --verify             Verify Twitter credentials and exit
 *   --seed=<comma-list>  Pre-populate the tweeted log with these event IDs,
 *                        so backfill events don't get re-tweeted on first run.
 */
import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import net from 'net';
import { initTwitterClient, verifyCredentials } from './lib/twitterClient.js';
import { startPoller, stopPoller, getPollerStats, postManualBatchedEditionMint } from './lib/eventPoller.js';
import { startDailySummaryScheduler, stopDailySummaryScheduler, triggerDailySummary, getSchedulerStatus } from './lib/dailySummaryScheduler.js';
import { startWeeklySummaryScheduler, stopWeeklySummaryScheduler, triggerWeeklySummary, getWeeklySchedulerStatus } from './lib/weeklySummaryScheduler.js';
import { isPonderHealthy } from './lib/ponderClient.js';
import { startAllChainPollers, stopAllChainPollers, getChainPollerStats, postAuctionStatus, getActiveAuctions, registerAuction } from './lib/chainPoller.js';
import { loadLog, getLogStats, seedLog, removeEditionMints } from './lib/tweetedLog.js';
import { getAllProjects, getProject } from './config/projects/index.js';
import { mainnet, base, sepolia } from 'viem/chains';
import {
  formatMintTweet,
  formatAuctionCreatedTweet,
  formatAuctionBidTweet,
  formatAuctionSettledTweet,
  formatSaleTweet,
  formatBatchMintTweet,
  formatBatchSaleTweet,
  formatEditionCreatedTweet,
  formatEditionMintTweet,
  validateTweetLength,
} from './templates/tweetTemplates.js';
import { fetchImage, buildImageUrl, buildMintTweetImageUrl } from './lib/imageService.js';
import type {
  EnrichedMintEvent,
  EnrichedAuctionCreatedEvent,
  EnrichedAuctionBidEvent,
  EnrichedAuctionSettledEvent,
  EnrichedSaleEvent,
  EnrichedEditionCreatedEvent,
  EnrichedEditionMintEvent,
} from './types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const DEFAULT_PORT = parseInt(process.env.PORT || '3000', 10);

/**
 * Check if a port is available
 */
function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close();
      resolve(true);
    });
    server.listen(port);
  });
}

/**
 * Find an available port starting from the default
 */
async function findAvailablePort(startPort: number, maxAttempts = 10): Promise<number> {
  for (let i = 0; i < maxAttempts; i++) {
    const port = startPort + i;
    if (await isPortAvailable(port)) {
      return port;
    }
  }
  throw new Error(`No available port found in range ${startPort}-${startPort + maxAttempts - 1}`);
}

// Serve static files from public directory
app.use(express.static(path.join(__dirname, '../public')));

// Parse CLI arguments
function parseArgs(): {
  dryRun: boolean;
  verify: boolean;
  seed?: string;
} {
  const args = process.argv.slice(2);
  return {
    dryRun: args.includes('--dry-run') || process.env.DRY_RUN === 'true',
    verify: args.includes('--verify'),
    seed: args.find((a) => a.startsWith('--seed='))?.split('=')[1],
  };
}

// Color logging
const colors = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
  gray: '\x1b[90m',
};

function log(message: string, color: keyof typeof colors = 'reset'): void {
  const timestamp = new Date().toISOString();
  console.log(`${colors.gray}[${timestamp}]${colors.reset} ${colors[color]}${message}${colors.reset}`);
}

function logSuccess(message: string): void {
  log(`✓ ${message}`, 'green');
}

function logError(message: string): void {
  log(`✗ ${message}`, 'red');
}

function logInfo(message: string): void {
  log(message, 'cyan');
}

// Health check endpoint
app.get('/health', async (_req, res) => {
  const ponderHealthy = await isPonderHealthy();
  const stats = getPollerStats();
  const chainPollerStats = getChainPollerStats();

  res.json({
    status: ponderHealthy ? 'ok' : 'degraded',
    timestamp: new Date().toISOString(),
    ponder: ponderHealthy ? 'healthy' : 'unhealthy',
    poller: stats,
    chainPollers: chainPollerStats,
  });
});

// Stats endpoint
app.get('/api/stats', (_req, res) => {
  const stats = getLogStats();
  res.json({
    tweeted: stats,
    poller: getPollerStats(),
    dailySummary: getSchedulerStatus(),
    weeklySummary: getWeeklySchedulerStatus(),
  });
});

// Daily summary endpoints
app.get('/api/daily-summary/status', (_req, res) => {
  res.json(getSchedulerStatus());
});

app.post('/api/daily-summary/trigger', async (_req, res) => {
  console.log('[API] Manually triggering daily summary...');
  const result = await triggerDailySummary();
  res.json(result);
});

// Weekly summary endpoints
app.get('/api/weekly-summary/status', (_req, res) => {
  res.json(getWeeklySchedulerStatus());
});

app.post('/api/weekly-summary/trigger', async (_req, res) => {
  console.log('[API] Manually triggering weekly summary...');
  // Run async - respond immediately since image fetching takes minutes
  res.json({ success: true, message: 'Weekly summary triggered, check logs for result' });
  triggerWeeklySummary().then(result => {
    console.log(`[API] Weekly summary result: ${JSON.stringify(result)}`);
  }).catch(error => {
    console.error(`[API] Weekly summary error: ${error}`);
  });
});

// Config endpoint - returns non-secret configuration for monitoring
app.get('/config', (_req, res) => {
  const PONDER_URL = process.env.PONDER_URL || '';
  const IMAGE_API_URL = process.env.TBAM_IMAGE_API_URL || 'https://tbam-api.fly.dev';

  res.json({
    contracts: {
      mainnet: process.env.TBAM_MAINNET_CONTRACT || null,
      sepolia: process.env.TBAM_SEPOLIA_CONTRACT || null,
      mainnetAuctionHouse: process.env.TBAM_MAINNET_AUCTION_HOUSE || null,
      sepoliaAuctionHouse: process.env.TBAM_SEPOLIA_AUCTION_HOUSE || null,
    },
    ponderUrl: PONDER_URL,
    imageApiUrl: IMAGE_API_URL,
    deploymentBlocks: {
      mainnet: process.env.TBAM_MAINNET_DEPLOYMENT_BLOCK || null,
      sepolia: process.env.TBAM_SEPOLIA_DEPLOYMENT_BLOCK || null,
    },
  });
});

// Seed endpoint (for adding IDs to skip)
app.post('/api/seed', express.json(), (req, res) => {
  const { mints, bids, sales } = req.body;
  seedLog(mints, bids, sales);
  res.json({ success: true, stats: getLogStats() });
});

// Manual batched edition mint tweet endpoint
// POST /api/manual-edition-batch
// Body: { minter: "0x...", editions: [{ editionId: "123", amount: 99 }, ...] }
app.post('/api/manual-edition-batch', express.json(), async (req, res) => {
  const { minter, editions } = req.body;

  if (!minter || !editions || !Array.isArray(editions)) {
    res.status(400).json({ error: 'Missing minter or editions array' });
    return;
  }

  console.log(`[API] Manual edition batch tweet: ${minter} with ${editions.length} editions`);

  const result = await postManualBatchedEditionMint(minter, editions);

  if (result.success) {
    res.json({ success: true, tweetId: result.tweetId });
  } else {
    res.status(500).json({ success: false, error: result.error });
  }
});

// Get active auctions
app.get('/api/auctions', (_req, res) => {
  const auctions = getActiveAuctions();
  res.json({ auctions });
});

// Manually trigger auction status post
// ?project=distributions for distributions (defaults to value-discovery)
app.post('/api/auction-status/:tokenId', async (req, res) => {
  const { tokenId } = req.params;
  const projectId = (req.query.project as string) || 'value-discovery';
  const defaultChain = projectId === 'distributions' ? base.id : mainnet.id;
  const chainId = parseInt(req.query.chain as string) || defaultChain;

  const result = await postAuctionStatus(projectId, chainId, tokenId);

  if (result.success) {
    res.json({ success: true, message: `Posted auction status for ${projectId} ${tokenId}` });
  } else {
    res.status(400).json({ success: false, error: result.error });
  }
});

// Manually register an auction for tracking (reads from chain)
// ?project=distributions for distributions (defaults to value-discovery)
app.post('/api/register-auction/:tokenId', async (req, res) => {
  const { tokenId } = req.params;
  const projectId = (req.query.project as string) || 'value-discovery';
  const defaultChain = projectId === 'distributions' ? base.id : mainnet.id;
  const chainId = parseInt(req.query.chain as string) || defaultChain;

  const result = await registerAuction(projectId, chainId, tokenId);

  if (result.success) {
    res.json({
      success: true,
      message: `Registered auction for token ${tokenId}`,
      endTime: result.endTime,
      endsAt: result.endTime ? new Date(result.endTime * 1000).toISOString() : null,
    });
  } else {
    res.status(400).json({ success: false, error: result.error });
  }
});

// Manually post a bid tweet for a token (reads current bid from contract)
app.post('/api/post-bid/:tokenId', async (req, res) => {
  const { tokenId } = req.params;
  const chainId = parseInt(req.query.chain as string) || mainnet.id;
  const project = getProject('value-discovery');
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }

  try {
    const { getAuctionHouseAddress, SPREAD_AUCTION_HOUSE_ABI } = await import('./config/projects/value-discovery.js');
    const { getClient } = await import('./lib/viemClient.js');
    const { postTweet } = await import('./lib/twitterClient.js');
    const { getDisplayNameNoTwitter } = await import('./lib/ensResolver.js');
    const { formatValueDiscoveryBid } = await import('./templates/tweetTemplates.js');
    const { fetchValueDiscoveryMedia } = await import('./lib/imageService.js');
    const { formatEther, parseAbi } = await import('viem');

    const auctionHouseAddress = getAuctionHouseAddress(chainId);
    const client = getClient(chainId);

    // Read auction state
    const GET_AUCTION_ABI = parseAbi([
      'function auctions(uint256 tokenId) view returns (uint256 tokenId, uint256 amount, uint256 startTime, uint256 endTime, uint256 createdAt, address bidder, bool settled, bool exists)',
    ]);
    const auctionData = await client.readContract({
      address: auctionHouseAddress,
      abi: GET_AUCTION_ABI,
      functionName: 'auctions',
      args: [BigInt(tokenId)],
    });

    const [, amount, , endTime, , bidder, settled, exists] = auctionData;
    if (!exists) {
      res.status(400).json({ error: 'No auction exists for this token' });
      return;
    }

    const ethAmount = formatEther(amount).replace(/\.?0+$/, '');
    const bidderName = await getDisplayNameNoTwitter(bidder);
    const auctionEndTime = Number(endTime);

    // Build tweet
    const tweetText = formatValueDiscoveryBid(tokenId, bidderName, ethAmount, auctionEndTime);

    // Fetch video
    const imageUrl = `${project.imageApi.baseUrl}${project.imageApi.tokenEndpoint.replace('{tokenId}', tokenId)}`;
    const imageBuffer = await fetchValueDiscoveryMedia(tokenId, imageUrl);

    // Post tweet
    const spreadNumber = Number(tokenId) - 1;
    const result = await postTweet({
      text: tweetText,
      mediaBuffer: imageBuffer || undefined,
      altText: `Value Discovery Spread ${spreadNumber}`,
    });

    if (result.success) {
      res.json({
        success: true,
        tweetId: result.tweetId,
        tokenId,
        bidder: bidderName,
        amount: ethAmount,
        settled,
      });
    } else {
      res.status(500).json({ success: false, error: result.error });
    }
  } catch (error) {
    console.error(`[API] Error posting bid tweet:`, error);
    res.status(500).json({ error: String(error) });
  }
});

// Test video upload endpoint
app.post('/api/test-video/:tokenId', async (req, res) => {
  const { tokenId } = req.params;
  const project = getProject('value-discovery');
  if (!project) {
    res.status(404).json({ error: 'Project not found' });
    return;
  }

  try {
    const { postTweet } = await import('./lib/twitterClient.js');
    const videoUrl = `${project.imageApi.baseUrl}${project.imageApi.tokenEndpoint.replace('{tokenId}', tokenId)}`;
    console.log(`[Test] Fetching video from ${videoUrl}`);

    const videoBuffer = await fetchImage(videoUrl);
    if (!videoBuffer) {
      res.status(500).json({ error: 'Failed to fetch video' });
      return;
    }

    console.log(`[Test] Fetched ${videoBuffer.length} bytes`);

    const spreadNumber = Number(tokenId) - 1;
    const result = await postTweet({
      text: `test video post for Spread ${spreadNumber} (will delete)`,
      mediaBuffer: videoBuffer,
      altText: `Value Discovery Spread ${spreadNumber}`,
    });

    res.json({ success: result.success, tweetId: result.tweetId, error: result.error });
  } catch (error) {
    console.error('[Test] Error:', error);
    res.status(500).json({ error: String(error) });
  }
});

// Chain ID to name mapping
const chainNames: Record<number, string> = {
  [mainnet.id]: 'Mainnet',
  [sepolia.id]: 'Sepolia',
};

// Projects endpoint - list all registered projects
app.get('/api/projects', (_req, res) => {
  const projects = getAllProjects().map((p) => ({
    id: p.id,
    name: p.name,
    chains: p.chains.map((chainId) => ({
      id: chainId,
      name: chainNames[chainId] || `Chain ${chainId}`,
    })),
    events: p.events,
    display: p.display,
  }));
  res.json({ projects });
});

// Preview endpoint - generate a tweet preview for a given event type
app.get('/api/preview/:projectId/:eventType/:tokenId', async (req, res) => {
  const { projectId, eventType, tokenId } = req.params;

  const project = getProject(projectId);
  if (!project) {
    res.status(404).json({ error: `Project not found: ${projectId}` });
    return;
  }

  // Create mock enriched events for preview
  const mockAddress = '0x1234567890123456789012345678901234567890' as `0x${string}`;
  const zeroAddress = '0x0000000000000000000000000000000000000000' as `0x${string}`;
  const mockDisplayName = 'collector.eth';
  const tokenUrl = `${project.display.baseUrl}${project.display.tokenPath.replace('{tokenId}', tokenId)}`;

  // Common base event fields
  const baseFields = {
    projectId: project.id,
    chainId: project.chains[0] ?? 1,
    tokenId,
    timestamp: Math.floor(Date.now() / 1000),
    transactionHash: '0x0000000000000000000000000000000000000000000000000000000000000000',
    blockNumber: 0n,
  };

  let text: string;
  let imageUrl: string | null = null;
  let imageUrls: string[] | null = null; // For events with multiple images

  try {
    switch (eventType) {
      case 'mint': {
        const mockEvent: EnrichedMintEvent = {
          ...baseFields,
          type: 'mint',
          minter: zeroAddress,
          to: mockAddress,
          minterResolved: {
            address: zeroAddress,
            displayName: 'Null Address',
          },
          toResolved: {
            address: mockAddress,
            ensName: 'collector.eth',
            displayName: mockDisplayName,
          },
          tokenUrl,
        };
        text = formatMintTweet(mockEvent, project);
        break;
      }

      case 'auction_bid': {
        const endTime = Math.floor(Date.now() / 1000) + 7200; // 2 hours from now
        const mockEvent: EnrichedAuctionBidEvent = {
          ...baseFields,
          type: 'auction_bid',
          auctionId: '1',
          bidder: mockAddress,
          amount: 1500000000000000000n, // 1.5 ETH
          endTime,
          extended: false,
          firstBid: false,
          bidderResolved: {
            address: mockAddress,
            ensName: 'collector.eth',
            displayName: mockDisplayName,
          },
          formattedAmount: '1.5',
          tokenUrl,
        };
        text = formatAuctionBidTweet(mockEvent, project);
        break;
      }

      case 'sale': {
        const mockEvent: EnrichedSaleEvent = {
          ...baseFields,
          type: 'sale',
          seller: mockAddress,
          buyer: mockAddress,
          price: 2500000000000000000n, // 2.5 ETH
          currency: 'ETH',
          marketplace: 'OpenSea',
          sellerResolved: {
            address: mockAddress,
            displayName: mockAddress.slice(0, 6) + '...' + mockAddress.slice(-4),
          },
          buyerResolved: {
            address: mockAddress,
            ensName: 'collector.eth',
            displayName: mockDisplayName,
          },
          formattedPrice: '2.5 ETH',
          tokenUrl,
        };
        text = formatSaleTweet(mockEvent, project);
        break;
      }

      case 'auction_created': {
        const mockEvent: EnrichedAuctionCreatedEvent = {
          ...baseFields,
          type: 'auction_created',
          auctionId: '1',
          reservePrice: 500000000000000000n, // 0.5 ETH
          duration: 86400, // 24 hours
          endTime: null, // No bids yet
          formattedReservePrice: '0.5',
          formattedDuration: '24h',
          tokenUrl,
        };
        text = formatAuctionCreatedTweet(mockEvent, project);
        break;
      }

      case 'batch_mint': {
        // Create 4 mock mint events for batch preview (max images Twitter allows)
        const tokenIds = [
          tokenId,
          String(Number(tokenId) + 1),
          String(Number(tokenId) + 2),
          String(Number(tokenId) + 3),
        ];
        const mockEvents: EnrichedMintEvent[] = tokenIds.map((tid) => ({
          ...baseFields,
          tokenId: tid,
          type: 'mint' as const,
          minter: zeroAddress,
          to: mockAddress,
          minterResolved: {
            address: zeroAddress,
            displayName: 'Null Address',
          },
          toResolved: {
            address: mockAddress,
            ensName: 'collector.eth',
            displayName: mockDisplayName,
          },
          tokenUrl: `${project.display.baseUrl}${project.display.tokenPath.replace('{tokenId}', tid)}`,
        }));
        text = formatBatchMintTweet(mockEvents, project);
        // Show slideshow GIFs for up to 4 tokens
        imageUrls = tokenIds.slice(0, 4).map(
          (tid) => `/api/image/${projectId}/${tid}?t=${Date.now()}&type=mint`
        );
        break;
      }

      case 'batch_sale': {
        // Create 3 mock sale events for batch preview
        const tokenIds = [tokenId, String(Number(tokenId) + 1), String(Number(tokenId) + 2)];
        const mockEvents: EnrichedSaleEvent[] = tokenIds.map((tid) => ({
          ...baseFields,
          tokenId: tid,
          type: 'sale' as const,
          seller: mockAddress,
          buyer: mockAddress,
          price: 1000000000000000000n, // 1 ETH each
          currency: 'ETH',
          marketplace: 'OpenSea',
          sellerResolved: {
            address: mockAddress,
            displayName: mockAddress.slice(0, 6) + '...' + mockAddress.slice(-4),
          },
          buyerResolved: {
            address: mockAddress,
            ensName: 'collector.eth',
            displayName: mockDisplayName,
          },
          formattedPrice: '1 ETH',
          tokenUrl: `${project.display.baseUrl}${project.display.tokenPath.replace('{tokenId}', tid)}`,
        }));
        text = formatBatchSaleTweet(mockEvents, project);
        break;
      }

      case 'edition_created': {
        const editionUrl = `${project.display.baseUrl}/editions/${tokenId}`;
        const mockEvent: EnrichedEditionCreatedEvent = {
          ...baseFields,
          type: 'edition_created',
          editionId: tokenId,
          printer: mockAddress,
          duration: 86400, // 24 hours
          printerResolved: {
            address: mockAddress,
            ensName: 'collector.eth',
            displayName: mockDisplayName,
          },
          editionUrl,
          formattedDuration: '24 hours',
        };
        text = formatEditionCreatedTweet(mockEvent, project);
        // Edition created shows TWO images: locked token + edition grid
        imageUrls = [
          `/api/image/${projectId}/${tokenId}?t=${Date.now()}&type=locked`, // Locked token
          `/api/image/${projectId}/${tokenId}?t=${Date.now()}&type=edition`, // Edition grid
        ];
        break;
      }

      case 'edition_mint': {
        const editionUrl = `${project.display.baseUrl}/editions/${tokenId}`;
        const mockPrinterAddress = '0x9876543210987654321098765432109876543210' as `0x${string}`;
        const mockEvent: EnrichedEditionMintEvent = {
          ...baseFields,
          type: 'edition_mint',
          editionId: tokenId,
          minter: mockAddress,
          amount: 3,
          minterResolved: {
            address: mockAddress,
            ensName: 'collector.eth',
            displayName: mockDisplayName,
          },
          printerResolved: {
            address: mockPrinterAddress,
            ensName: 'artist.eth',
            displayName: 'artist.eth',
          },
          editionUrl,
        };
        text = formatEditionMintTweet(mockEvent, project);
        // Edition mint shows the edition grid
        imageUrls = [
          `/api/image/${projectId}/${tokenId}?t=${Date.now()}&type=edition`,
        ];
        break;
      }

      case 'auction_settled': {
        const mockEvent: EnrichedAuctionSettledEvent = {
          ...baseFields,
          type: 'auction_settled',
          auctionId: '0',
          winner: mockAddress,
          amount: 2500000000000000000n, // 2.5 ETH
          winnerResolved: {
            address: mockAddress,
            ensName: 'collector.eth',
            displayName: mockDisplayName,
          },
          tokenUrl,
          formattedAmount: '2.5',
        };
        text = formatAuctionSettledTweet(mockEvent, project);
        // Show the calibration plate for auction settlement
        imageUrl = `/api/image/${projectId}/${tokenId}?t=${Date.now()}`;
        break;
      }

      default:
        res.status(400).json({ error: `Unknown event type: ${eventType}` });
        return;
    }

    // Build image URL - use our proxy endpoint to avoid CORS issues
    // Add timestamp to bust browser cache (unless already set for multi-image events)
    if (!imageUrls) {
      const isMintEvent = eventType === 'mint' || eventType === 'batch_mint';
      const isEditionMintEvent = eventType === 'edition_mint';
      let imageTypeParam = '';
      if (isMintEvent) imageTypeParam = '&type=mint';
      else if (isEditionMintEvent) imageTypeParam = '&type=edition';
      imageUrl = `/api/image/${projectId}/${tokenId}?t=${Date.now()}${imageTypeParam}`;
    }

    const validation = validateTweetLength(text);

    res.json({
      text,
      imageUrl: imageUrls ? imageUrls[0] : imageUrl, // Primary image for backwards compat
      imageUrls, // Multiple images (null for single-image events)
      validation,
      project: {
        id: project.id,
        name: project.name,
      },
    });
  } catch (error) {
    res.status(500).json({ error: `Failed to generate preview: ${(error as Error).message}` });
  }
});

/**
 * Generate a placeholder SVG image with text
 */
function generatePlaceholderSvg(text: string, width = 600, height = 600): Buffer {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
    <rect width="100%" height="100%" fill="#1a1a2e"/>
    <rect x="20" y="20" width="${width - 40}" height="${height - 40}" fill="none" stroke="#4a4a6a" stroke-width="2" stroke-dasharray="10,5"/>
    <text x="50%" y="50%" text-anchor="middle" dominant-baseline="middle" font-family="monospace" font-size="24" fill="#8888aa">[${text}]</text>
  </svg>`;
  return Buffer.from(svg);
}

// Image proxy endpoint - fetches image from project's image API
app.get('/api/image/:projectId/:tokenId', async (req, res) => {
  const { projectId, tokenId } = req.params;
  const imageType = req.query.type as string | undefined;

  const project = getProject(projectId);
  if (!project) {
    res.status(404).json({ error: `Project not found: ${projectId}` });
    return;
  }

  try {
    // Build image URL based on type
    let imageUrl: string;
    if (imageType === 'mint') {
      imageUrl = buildMintTweetImageUrl(project, tokenId);
    } else if (imageType === 'edition') {
      // Edition images use the edition grid endpoint
      imageUrl = `${project.imageApi.baseUrl}/api/token/edition/${tokenId}`;
    } else {
      // Default and 'locked' type use standard token endpoint
      imageUrl = buildImageUrl(project, tokenId);
    }

    const imageBuffer = await fetchImage(imageUrl);

    if (!imageBuffer) {
      // Return placeholder for edition-related images if not available
      if (imageType === 'edition') {
        const placeholder = generatePlaceholderSvg(`Edition grid for #${tokenId}`);
        res.setHeader('Content-Type', 'image/svg+xml');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(placeholder);
        return;
      }
      if (imageType === 'locked') {
        const placeholder = generatePlaceholderSvg(`Locked token #${tokenId}`);
        res.setHeader('Content-Type', 'image/svg+xml');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(placeholder);
        return;
      }
      res.status(404).json({ error: 'Image not found' });
      return;
    }

    // Set appropriate headers - detect content type from URL
    const contentType = imageUrl.includes('slideshow') ? 'image/gif' : 'image/png';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', 'public, max-age=3600'); // Cache for 1 hour
    res.send(imageBuffer);
  } catch (error) {
    // Return placeholder for edition-related images on error
    if (imageType === 'edition') {
      const placeholder = generatePlaceholderSvg(`Edition grid for #${tokenId}`);
      res.setHeader('Content-Type', 'image/svg+xml');
      res.setHeader('Cache-Control', 'no-cache');
      res.send(placeholder);
      return;
    }
    if (imageType === 'locked') {
      const placeholder = generatePlaceholderSvg(`Locked token #${tokenId}`);
      res.setHeader('Content-Type', 'image/svg+xml');
      res.setHeader('Cache-Control', 'no-cache');
      res.send(placeholder);
      return;
    }
    res.status(500).json({ error: `Failed to fetch image: ${(error as Error).message}` });
  }
});

async function start(): Promise<void> {
  const opts = parseArgs();

  console.log('\n');
  console.log('  ╭─────────────────────────────────╮');
  console.log('  │         RIPE BOT v2.0.0         │');
  console.log('  │   Ponder-Powered Twitter Bot    │');
  console.log('  ╰─────────────────────────────────╯');
  console.log('\n');

  // Initialize Twitter client
  initTwitterClient({ dryRun: opts.dryRun });

  if (opts.dryRun) {
    logInfo('Running in DRY RUN mode - no tweets will be posted');
  }

  // Verify mode
  if (opts.verify) {
    logInfo('Verifying Twitter credentials...');
    const result = await verifyCredentials();
    if (result.success) {
      logSuccess(`Verified as @${result.username}`);
    } else {
      logError(`Verification failed: ${result.error}`);
    }
    process.exit(result.success ? 0 : 1);
  }

  // Seed mode - add IDs to skip
  if (opts.seed) {
    logInfo(`Seeding log with mints 0-${opts.seed}`);
    const mintIds = Array.from({ length: parseInt(opts.seed, 10) + 1 }, (_, i) => i.toString());
    seedLog(mintIds);
    logSuccess(`Seeded ${mintIds.length} mint IDs`);
  }

  // Start Express server first so fly-proxy can reach /health while the rest
  // of startup (Ponder health check, log load) is still running.
  const port = await findAvailablePort(DEFAULT_PORT);
  await new Promise<void>((resolve) => {
    app.listen(port, '0.0.0.0', () => {
      if (port !== DEFAULT_PORT) {
        logInfo(`Port ${DEFAULT_PORT} in use, using ${port} instead`);
      }
      logSuccess(`Server running on 0.0.0.0:${port}`);
      console.log(`  Health: http://localhost:${port}/health`);
      console.log(`  Stats:  http://localhost:${port}/api/stats`);
      resolve();
    });
  });

  // Check Ponder health
  const ponderHealthy = await isPonderHealthy();
  if (ponderHealthy) {
    logSuccess('Ponder is healthy');
  } else {
    logError('Ponder is not healthy - will retry on poll');
  }

  // Load the tweeted log
  loadLog();
  const stats = getLogStats();
  logInfo(`Loaded tweeted log: ${stats.mints} mints, ${stats.bids} bids`);

  // Start the event poller (Ponder-based)
  logInfo('Starting event poller...');
  startPoller();
  logSuccess('Event poller started');

  // Start chain pollers (direct on-chain polling for small collections)
  logInfo('Starting chain pollers...');
  await startAllChainPollers();
  logSuccess('Chain pollers started');

  // Start daily summary scheduler (posts at 10:30am ET)
  logInfo('Starting daily summary scheduler...');
  startDailySummaryScheduler();
  logSuccess('Daily summary scheduler started');

  // Start weekly summary scheduler (posts Saturdays at 10:30am ET)
  logInfo('Starting weekly summary scheduler...');
  startWeeklySummaryScheduler();
  logSuccess('Weekly summary scheduler started');
}

// Graceful shutdown
function shutdown(): void {
  log('Shutting down...', 'yellow');
  stopPoller();
  stopAllChainPollers();
  stopDailySummaryScheduler();
  stopWeeklySummaryScheduler();
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Start the bot
start().catch((error) => {
  logError(`Fatal error: ${error.message}`);
  console.error(error);
  process.exit(1);
});
