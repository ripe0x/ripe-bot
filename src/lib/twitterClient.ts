/**
 * Twitter / X client wrapper.
 *
 * Wraps `twitter-api-v2` with:
 *   - One-time initialisation against OAuth 1.0a user-context credentials
 *     (the only auth that lets the API upload media).
 *   - Dry-run mode that short-circuits posts so events still flow through
 *     the full pipeline (template rendering, image fetch) without going live.
 *   - A single `postTweet` entry point that handles both text-only and
 *     multi-media tweets.
 */
import { TwitterApi, type TweetV2PostTweetResult } from 'twitter-api-v2';
import type { TweetContent, TweetResult } from '../types.js';

let client: TwitterApi | null = null;
let dryRunMode = false;

/**
 * Initialize the Twitter client with OAuth 1.0a credentials
 */
export function initTwitterClient(options?: { dryRun?: boolean }): void {
  dryRunMode = options?.dryRun ?? process.env.DRY_RUN === 'true';

  if (dryRunMode) {
    console.log('[Twitter] Running in DRY RUN mode - no tweets will be posted');
    return;
  }

  const consumerKey = process.env.TWITTER_API_KEY;
  const consumerSecret = process.env.TWITTER_API_SECRET;
  const accessToken = process.env.TWITTER_ACCESS_TOKEN;
  const accessTokenSecret = process.env.TWITTER_ACCESS_TOKEN_SECRET;

  if (!consumerKey || !consumerSecret || !accessToken || !accessTokenSecret) {
    console.warn('[Twitter] Missing credentials - tweets will not be posted');
    console.warn('[Twitter] Required env vars: TWITTER_API_KEY, TWITTER_API_SECRET, TWITTER_ACCESS_TOKEN, TWITTER_ACCESS_TOKEN_SECRET');
    return;
  }

  client = new TwitterApi({
    appKey: consumerKey,
    appSecret: consumerSecret,
    accessToken,
    accessSecret: accessTokenSecret,
  });

  console.log('[Twitter] Client initialized');
}

/**
 * Verify Twitter credentials
 */
export async function verifyCredentials(): Promise<{
  success: boolean;
  username?: string;
  error?: string;
}> {
  if (dryRunMode) {
    return { success: true, username: 'dry-run-mode' };
  }

  if (!client) {
    return { success: false, error: 'Twitter client not initialized' };
  }

  try {
    const me = await client.v2.me();
    return { success: true, username: me.data.username };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}

/**
 * Post a tweet with optional media
 */
export async function postTweet(content: TweetContent): Promise<TweetResult> {
  // Validate character count
  if (content.text.length > 280) {
    return {
      success: false,
      error: `Tweet text exceeds 280 characters (${content.text.length})`,
    };
  }

  // Dry run mode - just log the tweet
  if (dryRunMode) {
    console.log('\n' + '='.repeat(50));
    console.log('[DRY RUN] Would post tweet:');
    console.log('-'.repeat(50));
    console.log(content.text);
    console.log('-'.repeat(50));
    console.log(`Characters: ${content.text.length}/280`);
    // Log single media (backwards compatible)
    if (content.mediaBuffer && !content.mediaBuffers) {
      console.log(`Media: ${content.mediaBuffer.length} bytes`);
      if (content.altText) {
        console.log(`Alt text: ${content.altText}`);
      }
    }
    // Log multiple media
    if (content.mediaBuffers && content.mediaBuffers.length > 0) {
      console.log(`Media: ${content.mediaBuffers.length} images`);
      for (let i = 0; i < content.mediaBuffers.length; i++) {
        const buffer = content.mediaBuffers[i];
        if (buffer) {
          const altText = content.altTexts?.[i];
          console.log(`  [${i + 1}] ${buffer.length} bytes${altText ? ` - ${altText}` : ''}`);
        }
      }
    }
    console.log('='.repeat(50) + '\n');

    return { success: true, tweetId: 'dry-run-tweet-id', dryRun: true };
  }

  // Real mode - post to Twitter
  if (!client) {
    return { success: false, error: 'Twitter client not initialized' };
  }

  try {
    const mediaIds: string[] = [];

    // Upload single media (backwards compatible)
    if (content.mediaBuffer && !content.mediaBuffers) {
      const mediaId = await uploadMedia(content.mediaBuffer, content.altText);
      mediaIds.push(mediaId);
    }

    // Upload multiple media (Twitter allows 1-4 images per tweet)
    if (content.mediaBuffers && content.mediaBuffers.length > 0) {
      for (let i = 0; i < Math.min(content.mediaBuffers.length, 4); i++) {
        const buffer = content.mediaBuffers[i];
        if (buffer) {
          const altText = content.altTexts?.[i];
          const mediaId = await uploadMedia(buffer, altText);
          mediaIds.push(mediaId);
        }
      }
    }

    // Post the tweet (Twitter accepts 1-4 media IDs)
    // Type assertion needed because Twitter API types require specific tuple lengths
    const tweet: TweetV2PostTweetResult = await client.v2.tweet({
      text: content.text,
      ...(mediaIds.length > 0 && {
        media: { media_ids: mediaIds as [string] | [string, string] | [string, string, string] | [string, string, string, string] }
      }),
    });

    console.log(`[Twitter] Posted tweet: ${tweet.data.id}`);
    return { success: true, tweetId: tweet.data.id };
  } catch (error) {
    // Log full error details for debugging
    if (error && typeof error === 'object') {
      const apiError = error as { data?: { detail?: string; title?: string; errors?: Array<{ message: string }> }; code?: number };
      if (apiError.data) {
        console.error('[Twitter] API Error details:', JSON.stringify(apiError.data, null, 2));
      }
      if (apiError.code) {
        console.error('[Twitter] Error code:', apiError.code);
      }
    }
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('[Twitter] Failed to post tweet:', message);
    return { success: false, error: message };
  }
}

/**
 * Detect media mime type from buffer
 */
function detectMimeType(buffer: Buffer): string {
  // Check magic bytes
  // GIF: 47 49 46 38 (GIF8)
  // PNG: 89 50 4E 47 (‰PNG)
  // MP4: bytes 4-7 are "ftyp"
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46) {
    return 'image/gif';
  }
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
    return 'image/png';
  }
  // MP4/M4V: ftyp at bytes 4-7
  if (buffer.length > 7 &&
      buffer[4] === 0x66 && buffer[5] === 0x74 && buffer[6] === 0x79 && buffer[7] === 0x70) {
    return 'video/mp4';
  }
  // Default to PNG
  return 'image/png';
}

/**
 * Upload media to Twitter
 */
async function uploadMedia(buffer: Buffer, altText?: string): Promise<string> {
  if (!client) {
    throw new Error('Twitter client not initialized');
  }

  // Detect mime type from buffer
  const mimeType = detectMimeType(buffer);
  console.log(`[Twitter] Uploading media: ${buffer.length} bytes, type: ${mimeType}`);

  // Upload the media
  const mediaId = await client.v1.uploadMedia(buffer, {
    mimeType,
  });

  // Set alt text if provided
  if (altText) {
    await client.v1.createMediaMetadata(mediaId, {
      alt_text: { text: altText.slice(0, 1000) }, // Max 1000 chars
    });
  }

  console.log(`[Twitter] Uploaded media: ${mediaId}`);
  return mediaId;
}

/**
 * Check if we're in dry run mode
 */
export function isDryRun(): boolean {
  return dryRunMode;
}

/**
 * Check if the client is initialized
 */
export function isInitialized(): boolean {
  return dryRunMode || client !== null;
}
