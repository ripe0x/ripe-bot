/**
 * Post Daily Summary Now
 */

import 'dotenv/config';
import { postDailySummary } from '../src/lib/dailySummary.js';

async function main() {
  console.log('Posting daily summary...\n');
  const result = await postDailySummary();

  if (result.success) {
    console.log(`\n✓ Posted successfully!`);
    if (result.tweetId) {
      console.log(`  Tweet: https://twitter.com/i/status/${result.tweetId}`);
    }
  } else {
    console.error(`\n✗ Failed to post: ${result.error}`);
  }
}

main().catch(console.error);
