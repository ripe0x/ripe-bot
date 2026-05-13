#!/usr/bin/env npx tsx
/**
 * Generate Historical Daily Recap Posts
 *
 * Generates daily recap posts for each day since the project launched.
 * Outputs to stdout and optionally saves to a file.
 *
 * Usage:
 *   npx tsx scripts/generate-historical-recaps.ts
 *   npx tsx scripts/generate-historical-recaps.ts --output recaps.txt
 *   npx tsx scripts/generate-historical-recaps.ts --start 2026-02-15 --end 2026-03-01
 */

import { getAllTokens, getAllEditions, getAllEditionMints, type PonderToken, type PonderEdition, type PonderEditionMint } from '../src/lib/ponderClient.js';
import * as fs from 'fs';

const DISPLAY_BASE_URL = 'https://tbam.ripe.wtf';
const INITIAL_MINT_PRICE_ETH = 0.0042;

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Format large numbers with K/M suffix
 */
function formatNumber(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1)}M`;
  } else if (n >= 10_000) {
    return `${(n / 1_000).toFixed(1)}K`;
  } else if (n >= 1_000) {
    return n.toLocaleString();
  }
  return String(n);
}

/**
 * Get 4:20pm ET for a given date (handles DST correctly)
 */
function get420ETForDate(year: number, month: number, day: number): Date {
  // Create formatter to check actual hour in ET
  const etFormatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  // Start with rough estimate assuming -5 offset (EST)
  let targetDate = new Date(Date.UTC(year, month - 1, day, 16 + 5, 20, 0, 0));

  // Check what hour this actually is in ET
  const parts = etFormatter.formatToParts(targetDate);
  const etHour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10);

  // Adjust if needed (handles DST)
  if (etHour !== 16) {
    const diff = 16 - etHour;
    targetDate = new Date(targetDate.getTime() + diff * 60 * 60 * 1000);
  }

  return targetDate;
}

/**
 * Format date for display
 */
function formatDate(date: Date): string {
  return date.toLocaleDateString('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

// ============================================================================
// Data Structures
// ============================================================================

interface DayData {
  date: Date;
  dateStr: string;
  tokensMinted: PonderToken[];
  tokensSettled: PonderToken[];
  editionsCreated: PonderEdition[];
  editionMints: PonderEditionMint[];
  totalEditionsMintedToday: number;
  // Cumulative stats as of end of day
  totalSupply: number;
  totalLocked: number;
  totalEditionsMintedAllTime: number;
}

// ============================================================================
// Main Logic
// ============================================================================

async function main() {
  // Parse command line args
  const args = process.argv.slice(2);
  let outputFile: string | null = null;
  let startDate: Date | null = null;
  let endDate: Date | null = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--output' && args[i + 1]) {
      outputFile = args[i + 1];
      i++;
    } else if (args[i] === '--start' && args[i + 1]) {
      startDate = new Date(args[i + 1] + 'T00:00:00Z');
      i++;
    } else if (args[i] === '--end' && args[i + 1]) {
      endDate = new Date(args[i + 1] + 'T00:00:00Z');
      i++;
    }
  }

  console.log('Fetching data from Ponder...');

  // Fetch all data
  const [tokens, editions, editionMints] = await Promise.all([
    getAllTokens(),
    getAllEditions(),
    getAllEditionMints(),
  ]);

  console.log(`  Tokens: ${tokens.length}`);
  console.log(`  Editions: ${editions.length}`);
  console.log(`  Edition mints: ${editionMints.length}`);

  if (tokens.length === 0) {
    console.log('No tokens found. Exiting.');
    return;
  }

  // Find launch date (earliest token mint)
  const mintTimestamps = tokens.map(t => parseInt(t.mintTimestamp, 10));
  const earliestMint = Math.min(...mintTimestamps);
  const launchDate = new Date(earliestMint * 1000);

  console.log(`\nProject launch: ${formatDate(launchDate)}`);

  // Determine date range
  const now = new Date();

  // Get the first 4:20pm ET after launch
  const launchET = new Date(launchDate.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  let firstPeriodEnd = get420ETForDate(
    launchET.getFullYear(),
    launchET.getMonth() + 1,
    launchET.getDate()
  );
  // If launch was after 4:20pm, start from next day's 4:20pm
  if (firstPeriodEnd.getTime() <= launchDate.getTime()) {
    const nextDay = new Date(firstPeriodEnd.getTime() + 24 * 60 * 60 * 1000);
    const nextDayET = new Date(nextDay.toLocaleString('en-US', { timeZone: 'America/New_York' }));
    firstPeriodEnd = get420ETForDate(
      nextDayET.getFullYear(),
      nextDayET.getMonth() + 1,
      nextDayET.getDate()
    );
  }

  // Use provided start/end dates if specified
  if (startDate) {
    const startET = new Date(startDate.toLocaleString('en-US', { timeZone: 'America/New_York' }));
    firstPeriodEnd = get420ETForDate(
      startET.getFullYear(),
      startET.getMonth() + 1,
      startET.getDate()
    );
  }

  // Build list of all days to process
  const days: { periodStart: Date; periodEnd: Date }[] = [];
  let currentPeriodEnd = firstPeriodEnd;

  while (currentPeriodEnd.getTime() <= now.getTime()) {
    if (endDate && currentPeriodEnd.getTime() > endDate.getTime()) {
      break;
    }

    const periodStart = new Date(currentPeriodEnd.getTime() - 24 * 60 * 60 * 1000);
    days.push({ periodStart, periodEnd: currentPeriodEnd });

    // Move to next day
    const nextDay = new Date(currentPeriodEnd.getTime() + 24 * 60 * 60 * 1000);
    const nextDayET = new Date(nextDay.toLocaleString('en-US', { timeZone: 'America/New_York' }));
    currentPeriodEnd = get420ETForDate(
      nextDayET.getFullYear(),
      nextDayET.getMonth() + 1,
      nextDayET.getDate()
    );
  }

  console.log(`\nProcessing ${days.length} days...`);

  // Process each day
  const recaps: string[] = [];

  // Track cumulative stats
  let cumulativeSupply = 0;
  let cumulativeLocked = 0;
  let cumulativeEditionMints = 0;

  for (const { periodStart, periodEnd } of days) {
    const periodStartTs = Math.floor(periodStart.getTime() / 1000);
    const periodEndTs = Math.floor(periodEnd.getTime() / 1000);

    // Filter tokens minted in this period
    const tokensMinted = tokens.filter(t => {
      const ts = parseInt(t.mintTimestamp, 10);
      return ts >= periodStartTs && ts < periodEndTs;
    });

    // Filter editions created in this period
    const editionsCreated = editions.filter(e => {
      const ts = parseInt(e.startTimestamp, 10);
      return ts >= periodStartTs && ts < periodEndTs;
    });

    // Get tokens that were settled (became editions) in this period
    const settledTokenIds = new Set(editionsCreated.map(e => e.id));
    const tokensSettled = tokens.filter(t => settledTokenIds.has(t.id));

    // Filter edition mints in this period
    const periodEditionMints = editionMints.filter(m => {
      const ts = parseInt(m.timestamp, 10);
      return ts >= periodStartTs && ts < periodEndTs;
    });

    // Calculate editions minted today
    const totalEditionsMintedToday = periodEditionMints.reduce(
      (sum, m) => sum + parseInt(m.amount, 10),
      0
    );

    // Update cumulative stats
    cumulativeSupply += tokensMinted.length;
    cumulativeLocked += tokensSettled.length;
    cumulativeEditionMints += totalEditionsMintedToday;

    // Calculate stats for the day
    const dayData: DayData = {
      date: periodEnd,
      dateStr: formatDate(periodEnd),
      tokensMinted,
      tokensSettled,
      editionsCreated,
      editionMints: periodEditionMints,
      totalEditionsMintedToday,
      totalSupply: cumulativeSupply,
      totalLocked: cumulativeLocked,
      totalEditionsMintedAllTime: cumulativeEditionMints,
    };

    // Build tweet text
    const tweet = buildDayRecap(dayData);
    recaps.push(tweet);

    // Log progress
    const hasActivity =
      tokensMinted.length > 0 ||
      tokensSettled.length > 0 ||
      totalEditionsMintedToday > 0;

    if (hasActivity) {
      console.log(`  ${dayData.dateStr}: ${tokensMinted.length} minted, ${tokensSettled.length} settled, ${totalEditionsMintedToday} editions`);
    }
  }

  // Output recaps
  const output = recaps.join('\n\n' + '='.repeat(60) + '\n\n');

  if (outputFile) {
    fs.writeFileSync(outputFile, output);
    console.log(`\nRecaps saved to ${outputFile}`);
  } else {
    console.log('\n' + '='.repeat(60) + '\n');
    console.log(output);
  }
}

/**
 * Build the recap tweet for a single day
 */
function buildDayRecap(data: DayData): string {
  const lines: string[] = [`TBAM Daily Recap — ${data.dateStr}`, ''];

  // Machines section
  lines.push('Machines');
  if (data.tokensMinted.length > 0 || data.tokensSettled.length > 0) {
    const parts: string[] = [];
    if (data.tokensMinted.length > 0) parts.push(`${data.tokensMinted.length} minted`);
    if (data.tokensSettled.length > 0) parts.push(`${data.tokensSettled.length} settled`);
    lines.push(`• ${parts.join(', ')}`);
  } else {
    lines.push('• No activity');
  }
  const settledRatio = data.totalSupply > 0
    ? `${data.totalLocked}/${data.totalSupply} (${((data.totalLocked / data.totalSupply) * 100).toFixed(1)}%)`
    : '0/0';
  lines.push(`• ${settledRatio} settled total`);

  // Editions section
  if (data.editionsCreated.length > 0 || data.totalEditionsMintedToday > 0) {
    lines.push('');
    lines.push('Editions');
    if (data.editionsCreated.length > 0) {
      lines.push(`• ${data.editionsCreated.length} new editions opened`);
    }
    if (data.totalEditionsMintedToday > 0) {
      lines.push(`• ${formatNumber(data.totalEditionsMintedToday)} collected today`);
    }
    lines.push(`• ${formatNumber(data.totalEditionsMintedAllTime)} total`);
  }

  lines.push('');
  lines.push(DISPLAY_BASE_URL);

  return lines.join('\n');
}

// Run
main().catch(console.error);
