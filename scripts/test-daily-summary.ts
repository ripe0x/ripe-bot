/**
 * Test Daily Summary
 *
 * Generates a sample daily summary without posting to Twitter.
 * Usage: npx tsx scripts/test-daily-summary.ts
 */

import 'dotenv/config';
import { gatherDailySummaryData, buildDailySummaryTweet, getSummaryPeriodStart } from '../src/lib/dailySummary.js';
import { getAllTokens, getAllEditions, getAllEditionMints } from '../src/lib/ponderClient.js';

async function main() {
  console.log('='.repeat(60));
  console.log('DAILY SUMMARY TEST');
  console.log('='.repeat(60));
  console.log();

  // Debug time calculations
  const now = new Date();
  const periodStart = getSummaryPeriodStart();
  const periodStartTimestamp = Math.floor(periodStart.getTime() / 1000);
  const nowTimestamp = Math.floor(now.getTime() / 1000);

  console.log('TIME DEBUG:');
  console.log(`  Now (UTC): ${now.toISOString()}`);
  console.log(`  Now (ET): ${now.toLocaleString('en-US', { timeZone: 'America/New_York' })}`);
  console.log(`  Now timestamp: ${nowTimestamp}`);
  console.log();
  console.log(`  Period start (UTC): ${periodStart.toISOString()}`);
  console.log(`  Period start (ET): ${periodStart.toLocaleString('en-US', { timeZone: 'America/New_York' })}`);
  console.log(`  Period start timestamp: ${periodStartTimestamp}`);
  console.log();
  console.log(`  Hours of data: ${((nowTimestamp - periodStartTimestamp) / 3600).toFixed(1)}`);
  console.log();

  // Fetch raw data to verify filtering
  console.log('Fetching raw data from Ponder...');
  const [tokens, editions, editionMints] = await Promise.all([
    getAllTokens(),
    getAllEditions(),
    getAllEditionMints(),
  ]);

  console.log();
  console.log('RAW DATA:');
  console.log(`  Total tokens: ${tokens.length}`);
  console.log(`  Total editions: ${editions.length}`);
  console.log(`  Total edition mints: ${editionMints.length}`);
  console.log();

  // Check filtering
  const tokensInPeriod = tokens.filter(t => parseInt(t.mintTimestamp, 10) >= periodStartTimestamp);
  const editionsInPeriod = editions.filter(e => parseInt(e.startTimestamp, 10) >= periodStartTimestamp);
  const mintsInPeriod = editionMints.filter(m => parseInt(m.timestamp, 10) >= periodStartTimestamp);

  console.log('FILTERED DATA (in period):');
  console.log(`  Tokens minted: ${tokensInPeriod.length}`);
  console.log(`  Editions created: ${editionsInPeriod.length}`);
  console.log(`  Edition mints: ${mintsInPeriod.length}`);
  console.log();

  // Show sample timestamps to verify
  if (tokensInPeriod.length > 0) {
    console.log('Sample token timestamps in period:');
    tokensInPeriod.slice(0, 3).forEach(t => {
      const ts = parseInt(t.mintTimestamp, 10);
      const date = new Date(ts * 1000);
      console.log(`  Token ${t.id}: ${date.toISOString()} (${ts})`);
    });
    console.log();
  }

  if (editionsInPeriod.length > 0) {
    console.log('Sample edition timestamps in period:');
    editionsInPeriod.slice(0, 3).forEach(e => {
      const ts = parseInt(e.startTimestamp, 10);
      const date = new Date(ts * 1000);
      console.log(`  Edition ${e.id}: ${date.toISOString()} (${ts})`);
    });
    console.log();
  }

  if (mintsInPeriod.length > 0) {
    console.log('Sample edition mint timestamps in period:');
    mintsInPeriod.slice(0, 3).forEach(m => {
      const ts = parseInt(m.timestamp, 10);
      const date = new Date(ts * 1000);
      console.log(`  Mint ${m.id}: ${date.toISOString()} (${ts})`);
    });
    console.log();
  }

  // Show most recent items to compare
  console.log('Most recent tokens (last 5):');
  const sortedTokens = [...tokens].sort((a, b) => parseInt(b.mintTimestamp, 10) - parseInt(a.mintTimestamp, 10));
  sortedTokens.slice(0, 5).forEach(t => {
    const ts = parseInt(t.mintTimestamp, 10);
    const date = new Date(ts * 1000);
    const inPeriod = ts >= periodStartTimestamp ? '✓' : '✗';
    console.log(`  ${inPeriod} Token ${t.id}: ${date.toISOString()}`);
  });
  console.log();

  console.log('Most recent edition mints (last 5):');
  const sortedMints = [...editionMints].sort((a, b) => parseInt(b.timestamp, 10) - parseInt(a.timestamp, 10));
  sortedMints.slice(0, 5).forEach(m => {
    const ts = parseInt(m.timestamp, 10);
    const date = new Date(ts * 1000);
    const inPeriod = ts >= periodStartTimestamp ? '✓' : '✗';
    console.log(`  ${inPeriod} Mint ${m.id} (edition ${m.editionId}): ${date.toISOString()}`);
  });
  console.log();

  console.log('='.repeat(60));
  console.log('GATHERING FULL SUMMARY DATA...');
  console.log('='.repeat(60));
  console.log();

  const data = await gatherDailySummaryData();

  console.log('Machines:');
  console.log(`  Total supply: ${data.totalSupply}`);
  console.log(`  Total locked: ${data.totalLocked}`);
  console.log(`  Settled ratio: ${data.settledRatio}`);
  console.log(`  Minted in period: ${data.tokensMinted.length}`);
  console.log(`  Settled in period: ${data.tokensSettled.length}`);
  console.log(`  Current window: #${data.currentWindowId}`);
  console.log(`  Queue length: ${data.queueLength} (~${data.queueDurationFormatted})`);
  console.log();

  console.log('Editions:');
  console.log(`  Created in period: ${data.editionsCreated.length}`);
  console.log(`  Currently minting: ${data.editionsCurrentlyMinting}`);
  console.log(`  Edition mints in period: ${data.totalEditionsMintedToday}`);
  console.log(`  Total minted all-time: ${data.totalEditionsMintedAllTime}`);
  console.log(`  Unique collectors: ${data.uniqueEditionCollectors.size}`);
  console.log();

  console.log('Sales:');
  console.log(`  Count: ${data.salesCount}`);
  console.log(`  Volume: ${data.salesVolumeEth.toFixed(4)} ETH`);
  console.log();

  console.log('='.repeat(60));
  console.log('SAMPLE TWEET');
  console.log('='.repeat(60));
  console.log();

  const tweet = buildDailySummaryTweet(data);
  console.log(tweet);
  console.log();
  console.log(`Character count: ${tweet.length}/280`);
}

main().catch(console.error);
