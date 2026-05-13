/**
 * Generate OAuth 1.0a user-context access tokens for the account that will
 * post tweets. Run this once per posting account.
 *
 * The Twitter API has two layers of identity:
 *   - The *app* (consumer key/secret) — owned by whoever set up the developer
 *     account and is billed for usage.
 *   - The *user* (access token/secret) — the account that actions are taken
 *     as. This script does the 3-legged PIN flow that grants the app
 *     permission to act as the posting user.
 *
 * Usage:
 *   1. Set TWITTER_API_KEY and TWITTER_API_SECRET in .env (from the app).
 *   2. Run: npx tsx scripts/get-tokens.ts
 *   3. Open the URL in a browser logged in as the posting account.
 *   4. Authorize the app and copy the PIN back into the terminal.
 *   5. Paste the printed TWITTER_ACCESS_TOKEN/SECRET into your .env.
 */

import 'dotenv/config';
import { TwitterApi } from 'twitter-api-v2';
import * as readline from 'readline';

const consumerKey = process.env.TWITTER_API_KEY;
const consumerSecret = process.env.TWITTER_API_SECRET;

if (!consumerKey || !consumerSecret) {
  console.error('Missing TWITTER_API_KEY or TWITTER_API_SECRET in .env');
  process.exit(1);
}

async function main() {
  const client = new TwitterApi({
    appKey: consumerKey,
    appSecret: consumerSecret,
  });

  // Generate auth link (PIN-based flow)
  const authLink = await client.generateAuthLink('oob', { linkMode: 'authorize' });

  console.log('\n' + '='.repeat(60));
  console.log('Step 1: Open this URL in a browser logged in as the posting account:');
  console.log('='.repeat(60));
  console.log('\n' + authLink.url + '\n');
  console.log('='.repeat(60));
  console.log('Step 2: Authorize the app, then enter the PIN below');
  console.log('='.repeat(60) + '\n');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  rl.question('Enter the PIN: ', async (pin) => {
    try {
      // Create a new client with the oauth tokens from authLink
      const tempClient = new TwitterApi({
        appKey: consumerKey,
        appSecret: consumerSecret,
        accessToken: authLink.oauth_token,
        accessSecret: authLink.oauth_token_secret,
      });

      // Exchange the PIN for access tokens
      const { accessToken, accessSecret, client: loggedClient } = await tempClient.login(pin.trim());

      // Verify who we're logged in as
      const me = await loggedClient.v2.me();

      console.log('\n' + '='.repeat(60));
      console.log(`Success! Logged in as @${me.data.username}`);
      console.log('='.repeat(60));
      console.log('\nAdd these to your .env file:\n');
      console.log(`TWITTER_ACCESS_TOKEN=${accessToken}`);
      console.log(`TWITTER_ACCESS_TOKEN_SECRET=${accessSecret}`);
      console.log('\n' + '='.repeat(60));
    } catch (error) {
      console.error('Error:', error);
    }

    rl.close();
  });
}

main();
