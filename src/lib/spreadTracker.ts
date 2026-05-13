/**
 * Spread State Tracker
 *
 * Tracks spread values between polls to detect significant changes.
 * Tweets when spread changes by more than 1% (100 bps).
 */

import * as fs from 'fs';
import * as path from 'path';

const DATA_DIR = process.env.DATA_DIR || './data';
const SPREAD_STATE_FILE = path.join(DATA_DIR, 'spread-state.json');

// Configuration with env var overrides
const SPREAD_CHANGE_THRESHOLD = parseInt(process.env.VD_SPREAD_CHANGE_THRESHOLD || '100', 10); // bps (default 100 = 1%)
const SPREAD_TWEET_COOLDOWN = parseInt(process.env.VD_SPREAD_TWEET_COOLDOWN || '300', 10) * 1000; // ms (default 300s = 5 min)

// Modal endpoint for spread-grid image generation. The renderer service is
// project-specific; supply your own deployment URL via SPREAD_RENDERER_URL.
// If unset, spread tweets are still posted but without an attached image.
const SPREAD_RENDERER_URL = process.env.SPREAD_RENDERER_URL || '';

export interface SpreadState {
  lastSpreadBps: number;
  lastTweetedSpreadBps: number;
  lastTweetTimestamp: number;
  lastSpreadExceeded: boolean;
  updatedAt: string;
}

/**
 * Ensure data directory exists
 */
function ensureDataDir(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

/**
 * Load spread state from disk
 */
export function loadSpreadState(): SpreadState {
  ensureDataDir();

  if (fs.existsSync(SPREAD_STATE_FILE)) {
    try {
      const raw = fs.readFileSync(SPREAD_STATE_FILE, 'utf-8');
      return JSON.parse(raw) as SpreadState;
    } catch (error) {
      console.error('[SpreadTracker] Failed to load state, starting fresh:', error);
    }
  }

  return {
    lastSpreadBps: 0,
    lastTweetedSpreadBps: 0,
    lastTweetTimestamp: 0,
    lastSpreadExceeded: false,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Save spread state to disk (atomic write)
 */
export function saveSpreadState(state: SpreadState): void {
  ensureDataDir();
  state.updatedAt = new Date().toISOString();

  const tmpFile = `${SPREAD_STATE_FILE}.tmp`;
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2));
    fs.renameSync(tmpFile, SPREAD_STATE_FILE);
  } catch (error) {
    console.error('[SpreadTracker] Failed to save state:', error);
  }
}

/**
 * Check if a spread change should trigger a tweet
 *
 * @param prevBps Previous spread in basis points
 * @param newBps New spread in basis points
 * @param lastTweetTime Timestamp of last tweet
 * @returns Whether to tweet this change
 */
export function shouldTweetSpreadChange(
  prevBps: number,
  newBps: number,
  lastTweetTime: number
): boolean {
  const deltaBps = Math.abs(newBps - prevBps);
  const now = Date.now();
  const cooldownElapsed = now - lastTweetTime > SPREAD_TWEET_COOLDOWN;

  return deltaBps >= SPREAD_CHANGE_THRESHOLD && cooldownElapsed;
}

/**
 * Generate a spread grid image showing before/after spread via Modal
 *
 * @param prevSpreadBps Previous spread in basis points
 * @param newSpreadBps New spread in basis points
 * @param midHue Mid hue value (0-359)
 * @param spreadNum Spread/epoch number
 * @param spreadStartBlock Block number when spread started
 * @returns Buffer containing PNG image, or null on failure
 */
export async function generateSpreadGridImage(
  prevSpreadBps: number,
  newSpreadBps: number,
  midHue: number,
  spreadNum: number,
  spreadStartBlock: number
): Promise<Buffer | null> {
  if (!SPREAD_RENDERER_URL) {
    console.log('[SpreadTracker] SPREAD_RENDERER_URL not configured; skipping image generation');
    return null;
  }

  try {
    console.log(`[SpreadTracker] Generating grid image via Modal: ${prevSpreadBps} -> ${newSpreadBps} bps`);

    const response = await fetch(SPREAD_RENDERER_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        prev_spread_bps: prevSpreadBps,
        new_spread_bps: newSpreadBps,
        mid_hue: midHue,
        spread_num: spreadNum,
        spread_start_block: spreadStartBlock,
        frame_count: 12,
        columns: 2,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Modal API error ${response.status}: ${errorText}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    console.log(`[SpreadTracker] Generated image: ${buffer.length} bytes`);
    return buffer;
  } catch (error) {
    console.error('[SpreadTracker] Failed to generate image:', error);
    return null;
  }
}

/**
 * Get configuration values (for debugging/logging)
 */
export function getSpreadTrackerConfig(): {
  threshold: number;
  cooldownMs: number;
  rendererUrl: string;
} {
  return {
    threshold: SPREAD_CHANGE_THRESHOLD,
    cooldownMs: SPREAD_TWEET_COOLDOWN,
    rendererUrl: SPREAD_RENDERER_URL,
  };
}
