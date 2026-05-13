/**
 * GIF Rendering API Server
 *
 * Standalone Express server for rendering Value Discovery token GIFs.
 * Can run as a separate process from the main bot.
 *
 * Usage:
 *   npx tsx src/services/gifServer.ts
 *
 * Endpoints:
 *   GET /api/token/:tokenId/gif  - Returns looping GIF (512x288)
 *   GET /api/token/:tokenId/png  - Returns static frame PNG
 *   GET /health                  - Health check
 */

import 'dotenv/config';
import express from 'express';
import {
  renderTokenGif,
  renderTokenPng,
  isGifCached,
  closeBrowser,
} from './gifRenderer.js';
import { mainnet, sepolia } from 'viem/chains';

const app = express();
const PORT = parseInt(process.env.VD_IMAGE_API_PORT || '3001', 10);
const PROJECT_ID = 'value-discovery';

// Determine chain from environment
const CHAIN_ID = process.env.VD_CHAIN_ID === 'sepolia' ? sepolia.id : mainnet.id;

// Health check
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    project: PROJECT_ID,
    chainId: CHAIN_ID,
  });
});

// Render token GIF
app.get('/api/token/:tokenId/gif', async (req, res) => {
  const { tokenId } = req.params;
  const forceRefresh = req.query.refresh === 'true';

  try {
    const gif = await renderTokenGif(PROJECT_ID, tokenId, CHAIN_ID, forceRefresh);

    res.setHeader('Content-Type', 'image/gif');
    res.setHeader('Cache-Control', 'public, max-age=86400'); // 24 hours
    res.send(gif);
  } catch (error) {
    console.error(`[GifServer] Error rendering GIF for token ${tokenId}:`, error);
    res.status(500).json({
      error: 'Failed to render GIF',
      message: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

// Render token PNG
app.get('/api/token/:tokenId/png', async (req, res) => {
  const { tokenId } = req.params;
  const forceRefresh = req.query.refresh === 'true';

  try {
    const png = await renderTokenPng(PROJECT_ID, tokenId, CHAIN_ID, forceRefresh);

    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400'); // 24 hours
    res.send(png);
  } catch (error) {
    console.error(`[GifServer] Error rendering PNG for token ${tokenId}:`, error);
    res.status(500).json({
      error: 'Failed to render PNG',
      message: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

// Check if GIF is cached
app.get('/api/token/:tokenId/status', (req, res) => {
  const { tokenId } = req.params;
  const cached = isGifCached(PROJECT_ID, tokenId);

  res.json({
    tokenId,
    cached,
    gifUrl: `/api/token/${tokenId}/gif`,
    pngUrl: `/api/token/${tokenId}/png`,
  });
});

// Graceful shutdown
async function shutdown(): Promise<void> {
  console.log('[GifServer] Shutting down...');
  await closeBrowser();
  process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Start server
app.listen(PORT, () => {
  console.log(`[GifServer] Value Discovery GIF Renderer running on port ${PORT}`);
  console.log(`[GifServer] Chain: ${CHAIN_ID === mainnet.id ? 'Mainnet' : 'Sepolia'}`);
  console.log(`[GifServer] Endpoints:`);
  console.log(`  GET /api/token/:tokenId/gif - Render animated GIF`);
  console.log(`  GET /api/token/:tokenId/png - Render static PNG`);
  console.log(`  GET /api/token/:tokenId/status - Check cache status`);
  console.log(`  GET /health - Health check`);
});
