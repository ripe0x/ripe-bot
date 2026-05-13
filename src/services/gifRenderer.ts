/**
 * GIF Renderer Service
 *
 * Renders Value Discovery token animations as looping GIFs.
 * Uses Puppeteer to render the HTML animation and captures frames.
 */

import * as fs from 'fs';
import * as path from 'path';
import { createCanvas, type Canvas, type CanvasRenderingContext2D } from 'canvas';
import GIFEncoder from 'gifencoder';
import type { Browser, Page } from 'puppeteer';
import puppeteer from 'puppeteer';
import { getClient } from '../lib/viemClient.js';
import { getProject } from '../config/projects/index.js';
import { mainnet } from 'viem/chains';
import type { Address } from 'viem';

// Configuration
const CACHE_DIR = process.env.VD_GIF_CACHE_DIR || './data/gif-cache';
const GIF_WIDTH = 768;
const GIF_HEIGHT = 432;
const FRAME_COUNT = 40;
const FRAME_DELAY = 50; // 50ms = 20 FPS
const CAPTURE_INTERVAL = 50; // Capture at 20 FPS
const VIEWPORT_WIDTH = 768;
const VIEWPORT_HEIGHT = 432;

// Browser instance (singleton)
let browser: Browser | null = null;

/**
 * Initialize Puppeteer browser
 */
async function getBrowser(): Promise<Browser> {
  if (!browser) {
    browser = await puppeteer.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-accelerated-2d-canvas',
        '--disable-gpu',
      ],
    });
  }
  return browser;
}

/**
 * Close browser instance
 */
export async function closeBrowser(): Promise<void> {
  if (browser) {
    await browser.close();
    browser = null;
  }
}

/**
 * Ensure cache directory exists
 */
function ensureCacheDir(): void {
  if (!fs.existsSync(CACHE_DIR)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
  }
}

/**
 * Get cached GIF path for a token
 */
function getCachePath(projectId: string, tokenId: string, format: 'gif' | 'png'): string {
  ensureCacheDir();
  return path.join(CACHE_DIR, `${projectId}-${tokenId}.${format}`);
}

/**
 * Check if GIF is cached
 */
export function isGifCached(projectId: string, tokenId: string): boolean {
  const cachePath = getCachePath(projectId, tokenId, 'gif');
  return fs.existsSync(cachePath);
}

/**
 * Get cached GIF
 */
export function getCachedGif(projectId: string, tokenId: string): Buffer | null {
  const cachePath = getCachePath(projectId, tokenId, 'gif');
  if (fs.existsSync(cachePath)) {
    return fs.readFileSync(cachePath);
  }
  return null;
}

/**
 * Get cached PNG
 */
export function getCachedPng(projectId: string, tokenId: string): Buffer | null {
  const cachePath = getCachePath(projectId, tokenId, 'png');
  if (fs.existsSync(cachePath)) {
    return fs.readFileSync(cachePath);
  }
  return null;
}

/**
 * Fetch tokenURI from contract
 */
async function fetchTokenUri(
  contractAddress: Address,
  tokenId: string,
  chainId: number = mainnet.id
): Promise<string> {
  const client = getClient(chainId);

  const tokenUri = await client.readContract({
    address: contractAddress,
    abi: [
      {
        name: 'tokenURI',
        type: 'function',
        stateMutability: 'view',
        inputs: [{ name: 'tokenId', type: 'uint256' }],
        outputs: [{ name: '', type: 'string' }],
      },
    ],
    functionName: 'tokenURI',
    args: [BigInt(tokenId)],
  });

  return tokenUri as string;
}

/**
 * Parse token metadata from tokenURI
 */
interface TokenMetadata {
  name: string;
  description: string;
  image?: string;
  animation_url?: string;
}

function parseTokenMetadata(tokenUri: string): TokenMetadata {
  // Handle data URI (base64 encoded JSON)
  if (tokenUri.startsWith('data:application/json;base64,')) {
    const base64Data = tokenUri.replace('data:application/json;base64,', '');
    const jsonStr = Buffer.from(base64Data, 'base64').toString('utf-8');
    return JSON.parse(jsonStr) as TokenMetadata;
  }

  // Handle data URI (plain JSON)
  if (tokenUri.startsWith('data:application/json,')) {
    const jsonStr = decodeURIComponent(tokenUri.replace('data:application/json,', ''));
    return JSON.parse(jsonStr) as TokenMetadata;
  }

  throw new Error('Unsupported tokenURI format');
}

/**
 * Extract HTML content from animation_url
 */
function extractAnimationHtml(animationUrl: string): string {
  // Handle data URI (base64 encoded HTML)
  if (animationUrl.startsWith('data:text/html;base64,')) {
    const base64Data = animationUrl.replace('data:text/html;base64,', '');
    return Buffer.from(base64Data, 'base64').toString('utf-8');
  }

  // Handle data URI (plain HTML)
  if (animationUrl.startsWith('data:text/html,')) {
    return decodeURIComponent(animationUrl.replace('data:text/html,', ''));
  }

  throw new Error('Unsupported animation_url format');
}

/**
 * Sleep helper
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Capture frames from HTML animation using Puppeteer
 */
async function captureFrames(
  html: string,
  frameCount: number = FRAME_COUNT,
  width: number = VIEWPORT_WIDTH,
  height: number = VIEWPORT_HEIGHT
): Promise<Buffer[]> {
  const browser = await getBrowser();
  const page = await browser.newPage();

  try {
    await page.setViewport({ width, height });

    // Load the HTML content
    await page.setContent(html, { waitUntil: 'networkidle0' });

    // Wait for any initial animations to start
    await sleep(500);

    const frames: Buffer[] = [];

    // Capture frames at 20 FPS
    for (let i = 0; i < frameCount; i++) {
      const screenshot = await page.screenshot({
        type: 'png',
        omitBackground: false,
      });
      frames.push(screenshot as Buffer);

      if (i < frameCount - 1) {
        await sleep(CAPTURE_INTERVAL);
      }
    }

    return frames;
  } finally {
    await page.close();
  }
}

/**
 * Encode frames as GIF
 */
async function encodeGif(
  frames: Buffer[],
  width: number = GIF_WIDTH,
  height: number = GIF_HEIGHT
): Promise<Buffer> {
  const sharp = (await import('sharp')).default;

  const encoder = new GIFEncoder(width, height);
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;

  // Start the GIF
  encoder.start();
  encoder.setRepeat(0); // 0 = loop forever
  encoder.setDelay(FRAME_DELAY);
  encoder.setQuality(10); // Lower = better quality but slower

  // Process each frame
  for (const frameBuffer of frames) {
    // Resize frame to target dimensions
    const resized = await sharp(frameBuffer)
      .resize(width, height, { fit: 'contain', background: { r: 0, g: 0, b: 0 } })
      .raw()
      .toBuffer({ resolveWithObject: true });

    // Draw frame to canvas
    const imageData = ctx.createImageData(width, height);
    for (let i = 0; i < resized.data.length; i++) {
      imageData.data[i] = resized.data[i]!;
    }
    ctx.putImageData(imageData, 0, 0);

    // Add frame to GIF
    encoder.addFrame(ctx as unknown as CanvasRenderingContext2D);
  }

  encoder.finish();

  // Get the GIF buffer
  return Buffer.from(encoder.out.getData());
}

/**
 * Render a token as GIF
 */
export async function renderTokenGif(
  projectId: string,
  tokenId: string,
  chainId: number = mainnet.id,
  forceRefresh: boolean = false
): Promise<Buffer> {
  // Check cache first
  if (!forceRefresh) {
    const cached = getCachedGif(projectId, tokenId);
    if (cached) {
      console.log(`[GifRenderer] Using cached GIF for ${projectId} #${tokenId}`);
      return cached;
    }
  }

  const project = getProject(projectId);
  if (!project) {
    throw new Error(`Project not found: ${projectId}`);
  }

  const contractConfig = project.contracts[chainId];
  if (!contractConfig) {
    throw new Error(`No contract config for chain ${chainId}`);
  }

  console.log(`[GifRenderer] Rendering GIF for ${projectId} #${tokenId}`);

  // Fetch and parse tokenURI
  const tokenUri = await fetchTokenUri(contractConfig.address, tokenId, chainId);
  const metadata = parseTokenMetadata(tokenUri);

  if (!metadata.animation_url) {
    throw new Error('Token does not have animation_url');
  }

  // Extract HTML from animation_url
  const html = extractAnimationHtml(metadata.animation_url);

  // Capture frames
  const frames = await captureFrames(html);

  // Encode as GIF
  const gif = await encodeGif(frames);

  // Cache the GIF
  const cachePath = getCachePath(projectId, tokenId, 'gif');
  fs.writeFileSync(cachePath, gif);
  console.log(`[GifRenderer] Cached GIF: ${cachePath}`);

  return gif;
}

/**
 * Render a token as static PNG (first frame)
 */
export async function renderTokenPng(
  projectId: string,
  tokenId: string,
  chainId: number = mainnet.id,
  forceRefresh: boolean = false
): Promise<Buffer> {
  // Check cache first
  if (!forceRefresh) {
    const cached = getCachedPng(projectId, tokenId);
    if (cached) {
      console.log(`[GifRenderer] Using cached PNG for ${projectId} #${tokenId}`);
      return cached;
    }
  }

  const project = getProject(projectId);
  if (!project) {
    throw new Error(`Project not found: ${projectId}`);
  }

  const contractConfig = project.contracts[chainId];
  if (!contractConfig) {
    throw new Error(`No contract config for chain ${chainId}`);
  }

  console.log(`[GifRenderer] Rendering PNG for ${projectId} #${tokenId}`);

  // Fetch and parse tokenURI
  const tokenUri = await fetchTokenUri(contractConfig.address, tokenId, chainId);
  const metadata = parseTokenMetadata(tokenUri);

  if (!metadata.animation_url) {
    throw new Error('Token does not have animation_url');
  }

  // Extract HTML from animation_url
  const html = extractAnimationHtml(metadata.animation_url);

  // Capture single frame
  const frames = await captureFrames(html, 1);
  const sharp = (await import('sharp')).default;

  // Resize to target dimensions
  const png = await sharp(frames[0])
    .resize(GIF_WIDTH, GIF_HEIGHT, { fit: 'contain', background: { r: 0, g: 0, b: 0 } })
    .png()
    .toBuffer();

  // Cache the PNG
  const cachePath = getCachePath(projectId, tokenId, 'png');
  fs.writeFileSync(cachePath, png);
  console.log(`[GifRenderer] Cached PNG: ${cachePath}`);

  return png;
}

/**
 * Pre-render all tokens for a project (useful for startup)
 */
export async function preRenderAllTokens(
  projectId: string,
  tokenIds: string[],
  chainId: number = mainnet.id
): Promise<void> {
  console.log(`[GifRenderer] Pre-rendering ${tokenIds.length} tokens for ${projectId}`);

  for (const tokenId of tokenIds) {
    try {
      await renderTokenGif(projectId, tokenId, chainId);
      // Also render PNG
      await renderTokenPng(projectId, tokenId, chainId);
    } catch (error) {
      console.error(`[GifRenderer] Failed to pre-render token ${tokenId}:`, error);
    }
  }
}

/**
 * Clear cache for a project
 */
export function clearCache(projectId?: string): void {
  ensureCacheDir();

  const files = fs.readdirSync(CACHE_DIR);
  for (const file of files) {
    if (!projectId || file.startsWith(`${projectId}-`)) {
      fs.unlinkSync(path.join(CACHE_DIR, file));
    }
  }

  console.log(`[GifRenderer] Cleared cache${projectId ? ` for ${projectId}` : ''}`);
}
