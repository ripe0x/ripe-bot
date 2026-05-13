/**
 * Image fetcher.
 *
 * Each project declares its image endpoints in `ProjectConfig.imageApi`.
 * This module turns (project, tokenId, event type) into a Buffer of bytes
 * the Twitter client can upload — handling timeouts, retries, and the
 * special case of edition grids that can take several minutes to render.
 *
 * Falls back to in-process puppeteer rendering (`renderStill`) for projects
 * that don't have a pre-rendered image service.
 */
import type { ProjectConfig } from '../types.js';
import type { Address } from 'viem';
import { parseAbi } from 'viem';
import { renderStill } from './renderStill.js';

// Standard image fetch timeout (3 minutes)
const IMAGE_FETCH_TIMEOUT = 180_000;

// Edition grid fetch settings - these can take up to 20 minutes for 100-cell grids
const EDITION_GRID_POLL_INTERVAL = 30_000; // 30 seconds between polls
const EDITION_GRID_MAX_POLLS = 40; // 40 polls * 30 seconds = 20 minutes max wait

/**
 * Sleep helper for retry delays
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetch an image once with timeout
 * Returns: { buffer, status, isPlaceholder } where:
 *   - status is the HTTP status code
 *   - isPlaceholder indicates if this is a placeholder image (still rendering)
 */
async function fetchImageOnce(url: string): Promise<{ buffer: Buffer | null; status: number; isPlaceholder: boolean }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), IMAGE_FETCH_TIMEOUT);

  try {
    const response = await fetch(url, {
      signal: controller.signal,
    });

    // Legacy: Return status code for 202 handling
    if (response.status === 202) {
      console.log(`[ImageService] Got 202 (rendering in progress) from ${url}`);
      return { buffer: null, status: 202, isPlaceholder: true };
    }

    if (!response.ok) {
      console.error(`[ImageService] HTTP error: ${response.status}`);
      return { buffer: null, status: response.status, isPlaceholder: false };
    }

    // Check content type to ensure it's an image or video
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.includes('image/') && !contentType.includes('video/')) {
      console.error(`[ImageService] Unexpected content-type: ${contentType}`);
      return { buffer: null, status: response.status, isPlaceholder: false };
    }

    // Check for X-Placeholder header - indicates this is a placeholder image while rendering
    const isPlaceholder = response.headers.get('X-Placeholder') === 'true';
    if (isPlaceholder) {
      console.log(`[ImageService] Got placeholder image (rendering in progress) from ${url}`);
      return { buffer: null, status: 200, isPlaceholder: true };
    }

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    console.log(`[ImageService] Fetched ${buffer.length} bytes from ${url}`);
    return { buffer, status: 200, isPlaceholder: false };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      console.error(`[ImageService] Timeout fetching ${url}`);
    } else {
      console.error(`[ImageService] Error fetching ${url}:`, error);
    }
    return { buffer: null, status: 0, isPlaceholder: false };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Fetch an image with polling support for placeholder responses.
 * For edition grid images that return a placeholder (X-Placeholder: true header),
 * this will poll every 30 seconds until the real image is ready or max polls reached.
 *
 * @param url - The image URL to fetch
 * @param options.noWait - If true, return null immediately on placeholder instead of polling.
 *                         Useful for non-blocking edition processing.
 */
export async function fetchImage(url: string, options?: { noWait?: boolean }): Promise<Buffer | null> {
  console.log(`[ImageService] Fetching image from ${url}`);

  const isEditionGrid = url.includes('/edition/');
  const noWait = options?.noWait ?? false;

  // If noWait is set, don't poll - just try once
  const maxPolls = noWait ? 1 : (isEditionGrid ? EDITION_GRID_MAX_POLLS : 3);
  const pollInterval = isEditionGrid ? EDITION_GRID_POLL_INTERVAL : 5_000;

  for (let poll = 1; poll <= maxPolls; poll++) {
    const { buffer, status, isPlaceholder } = await fetchImageOnce(url);

    // Success - return the image (only if it's NOT a placeholder)
    if (buffer && !isPlaceholder) {
      return buffer;
    }

    // Placeholder or 202 = rendering in progress
    if (isPlaceholder || status === 202) {
      // If noWait mode, return null immediately - let caller retry later
      if (noWait) {
        console.log(`[ImageService] Image still rendering, noWait mode - returning null`);
        return null;
      }

      if (poll < maxPolls) {
        console.log(
          `[ImageService] Image rendering (poll ${poll}/${maxPolls}), waiting ${pollInterval / 1000}s...`
        );
        await sleep(pollInterval);
        continue;
      } else {
        console.error(`[ImageService] Image still rendering after ${maxPolls} polls, giving up`);
        return null;
      }
    }

    // Other error - retry a few times for non-edition images
    if (!isEditionGrid && poll < 3) {
      console.log(`[ImageService] Retry ${poll}/3 in 5s...`);
      await sleep(5_000);
      continue;
    }

    // Give up
    break;
  }

  console.error(`[ImageService] Failed to fetch image from ${url}`);
  return null;
}

/**
 * Build image URL from project config and token ID
 */
export function buildImageUrl(project: ProjectConfig, tokenId: string): string {
  const endpoint = project.imageApi.tokenEndpoint.replace('{tokenId}', tokenId);
  return project.imageApi.baseUrl + endpoint;
}

/**
 * Build mint tweet image URL (animated GIF) from project config and token ID.
 * Uses mintTweetEndpoint for the animated DNA card GIF used in tweets.
 */
export function buildMintTweetImageUrl(project: ProjectConfig, tokenId: string): string {
  // Use mintTweetEndpoint for animated GIF (DNA card with multiple frames)
  if (project.imageApi.mintTweetEndpoint) {
    const endpoint = project.imageApi.mintTweetEndpoint.replace('{tokenId}', tokenId);
    return project.imageApi.baseUrl + endpoint;
  }
  // Fallback to token endpoint
  const endpoint = project.imageApi.tokenEndpoint.replace('{tokenId}', tokenId);
  return project.imageApi.baseUrl + endpoint;
}

/**
 * Fetch token image from project's image API
 */
export async function fetchTokenImage(project: ProjectConfig, tokenId: string): Promise<Buffer | null> {
  const url = buildImageUrl(project, tokenId);
  return fetchImage(url);
}

/**
 * Fetch mint tweet image (animated GIF) from project's image API.
 * Falls back to static PNG thumbnail if GIF fetch fails.
 */
export async function fetchMintTweetImage(project: ProjectConfig, tokenId: string): Promise<Buffer | null> {
  // Try animated GIF first
  const gifUrl = buildMintTweetImageUrl(project, tokenId);
  const gif = await fetchImage(gifUrl);
  if (gif && gif.length > 0) {
    return gif;
  }

  // Fall back to static PNG thumbnail
  if (project.imageApi.thumbnailEndpoint) {
    const pngUrl = project.imageApi.baseUrl + project.imageApi.thumbnailEndpoint.replace('{tokenId}', tokenId);
    console.log(`[ImageService] GIF fetch failed, falling back to static PNG: ${pngUrl}`);
    return fetchImage(pngUrl);
  }

  return null;
}

/**
 * Fetch Value Discovery media - tries video first, falls back to rendering a still
 */
export async function fetchValueDiscoveryMedia(tokenId: string, videoUrl: string): Promise<Buffer | null> {
  // Try to fetch the pre-rendered video
  console.log(`[ImageService] Trying video for token ${tokenId}: ${videoUrl}`);
  const video = await fetchImage(videoUrl);

  if (video) {
    return video;
  }

  // Video doesn't exist - render a still image
  console.log(`[ImageService] Video not found for token ${tokenId}, rendering still...`);
  try {
    const still = await renderStill(Number(tokenId));
    return still;
  } catch (error) {
    console.error(`[ImageService] Failed to render still for token ${tokenId}:`, error);
    return null;
  }
}

// ABI for calling tokenURI on the Funding Works Ripe contract
const RIPE_TOKEN_URI_ABI = parseAbi([
  'function tokenURI(uint256 tokenId) view returns (string)',
]);

interface TokenMetadata {
  name?: string;
  description?: string;
  image?: string;
  animation_url?: string;
}

function parseDataUriJson(uri: string): TokenMetadata | null {
  if (uri.startsWith('data:application/json;base64,')) {
    const b64 = uri.replace('data:application/json;base64,', '');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf-8')) as TokenMetadata;
  }
  if (uri.startsWith('data:application/json,')) {
    return JSON.parse(decodeURIComponent(uri.replace('data:application/json,', ''))) as TokenMetadata;
  }
  return null;
}

function decodeSvgDataUri(image: string): Buffer | null {
  if (image.startsWith('data:image/svg+xml;base64,')) {
    return Buffer.from(image.replace('data:image/svg+xml;base64,', ''), 'base64');
  }
  if (image.startsWith('data:image/svg+xml;utf8,')) {
    return Buffer.from(decodeURIComponent(image.replace('data:image/svg+xml;utf8,', '')), 'utf-8');
  }
  if (image.startsWith('data:image/svg+xml,')) {
    return Buffer.from(decodeURIComponent(image.replace('data:image/svg+xml,', '')), 'utf-8');
  }
  return null;
}

/**
 * Fetch the per-token generative SVG for a Funding Works Ripe token and
 * rasterize it to a 1200×1200 PNG. Returns null on any failure so callers
 * can fall back to the static hero image.
 *
 * Pass `blockNumber` to read the contract at a specific historical block —
 * useful for burned tokens, where `tokenURI(tokenId)` reverts at HEAD but
 * still resolves at any block before the burn.
 */
export async function fetchRipeTokenImage(
  contractAddress: Address,
  tokenId: bigint,
  chainId: number,
  blockNumber?: bigint
): Promise<Buffer | null> {
  try {
    const { getClient } = await import('./viemClient.js');
    const client = getClient(chainId);

    const tokenUri = (await client.readContract({
      address: contractAddress,
      abi: RIPE_TOKEN_URI_ABI,
      functionName: 'tokenURI',
      args: [tokenId],
      ...(blockNumber !== undefined ? { blockNumber } : {}),
    })) as string;

    const metadata = parseDataUriJson(tokenUri);
    if (!metadata?.image) {
      console.error(`[ImageService] Ripe token ${tokenId}: no image in metadata`);
      return null;
    }

    const svgBuffer = decodeSvgDataUri(metadata.image);
    if (!svgBuffer) {
      console.error(`[ImageService] Ripe token ${tokenId}: unsupported image format`);
      return null;
    }

    const sharp = (await import('sharp')).default;
    // Render SVG at high density (~4x default 72 DPI) for crisp rasterization,
    // then downsize to a 2400 long-edge PNG via Lanczos3. This supersampling
    // step matters: rendering at 72 DPI and stretching looks soft, especially
    // when later composited and viewed scaled-down.
    const pngBuffer = await sharp(svgBuffer, { density: 300 })
      .resize(2400, 2400, { fit: 'inside', kernel: 'lanczos3' })
      .png({ compressionLevel: 9 })
      .toBuffer();

    console.log(`[ImageService] Rendered Ripe token ${tokenId} PNG: ${pngBuffer.length} bytes`);
    return pngBuffer;
  } catch (error) {
    console.error(`[ImageService] Failed to fetch Ripe token ${tokenId} image:`, error);
    return null;
  }
}

// ABI for reading on-chain SVG from Renderer and distribution count from Distributor
const RENDERER_ABI = parseAbi([
  'function generateSVG(uint256 totalDistributed) view returns (string)',
]);
const DISTRIBUTOR_COUNT_ABI = parseAbi([
  'function distributionCount() view returns (uint256)',
]);

// Cache the distribution SVG PNG to avoid re-rendering on every tweet
// Invalidated when distributionCount changes
let cachedDistributionPng: { buffer: Buffer; distributionCount: number } | null = null;

/**
 * Fetch the distributions NFT image by reading on-chain SVG and converting to PNG.
 * The SVG is generated by the Renderer contract based on current distribution progress.
 * Result is cached until distributionCount changes.
 */
export async function fetchDistributionImage(
  rendererAddress: Address,
  distributorAddress: Address,
  chainId: number
): Promise<Buffer | null> {
  try {
    const { getClient } = await import('./viemClient.js');
    const client = getClient(chainId);

    // Get current distribution count
    const count = await client.readContract({
      address: distributorAddress,
      abi: DISTRIBUTOR_COUNT_ABI,
      functionName: 'distributionCount',
    });
    const countNum = Number(count);

    // Return cached PNG if count hasn't changed
    if (cachedDistributionPng && cachedDistributionPng.distributionCount === countNum) {
      console.log(`[ImageService] Using cached distribution PNG (count=${countNum})`);
      return cachedDistributionPng.buffer;
    }

    // Generate SVG from Renderer contract
    const svg = await client.readContract({
      address: rendererAddress,
      abi: RENDERER_ABI,
      functionName: 'generateSVG',
      args: [BigInt(countNum)],
    });

    if (!svg) {
      console.error(`[ImageService] Renderer returned empty SVG`);
      return null;
    }

    // Convert SVG to PNG via sharp
    const sharp = (await import('sharp')).default;
    const pngBuffer = await sharp(Buffer.from(svg))
      .resize(1200, 1200)
      .png()
      .toBuffer();

    console.log(`[ImageService] Rendered distribution PNG: ${pngBuffer.length} bytes (count=${countNum})`);

    // Cache it
    cachedDistributionPng = { buffer: pngBuffer, distributionCount: countNum };

    return pngBuffer;
  } catch (error) {
    console.error(`[ImageService] Failed to fetch distribution image:`, error);
    return null;
  }
}
