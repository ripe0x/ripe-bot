/**
 * Preview Daily Summary Images
 *
 * Generates the grid images that would be posted with the daily summary.
 * Saves them to /tmp for viewing.
 */

import 'dotenv/config';
import { gatherDailySummaryData, createDailySummaryImages } from '../src/lib/dailySummary.js';
import { writeFileSync } from 'fs';

async function main() {
  console.log('Gathering daily summary data...');
  const data = await gatherDailySummaryData();

  console.log(`\nTokens settled in period: ${data.tokensSettled.length}`);
  console.log(`Sales in period: ${data.salesCount} (${data.salesTokenIds.length} unique tokens)`);
  console.log(`Editions created in period: ${data.editionsCreated.length}`);

  if (
    data.tokensSettled.length === 0 &&
    data.salesTokenIds.length === 0 &&
    data.editionsCreated.length === 0
  ) {
    console.log('\nNo images to generate (no settled tokens, sales, or new editions)');
    return;
  }

  console.log('\nGenerating grid images...');
  const { primaryGrid, primaryGridKind, editionsGrid } = await createDailySummaryImages(data);

  const primaryPath = '/tmp/daily-summary-primary.png';
  if (primaryGrid) {
    writeFileSync(primaryPath, primaryGrid);
    console.log(`\nPrimary grid (${primaryGridKind}) saved to: ${primaryPath}`);
    if (primaryGridKind === 'settled') {
      console.log(`  Tokens shown: ${data.tokensSettled.length}`);
    } else {
      console.log(`  Tokens shown: ${data.salesTokenIds.length}`);
    }
  }

  if (editionsGrid) {
    const path = '/tmp/daily-summary-editions.png';
    writeFileSync(path, editionsGrid);
    console.log(`\nEditions grid saved to: ${path}`);
    console.log(`  Editions shown: ${data.editionsCreated.length}`);
  }

  console.log('\nDone! Open the images with:');
  if (primaryGrid) console.log(`  open ${primaryPath}`);
  if (editionsGrid) console.log('  open /tmp/daily-summary-editions.png');
}

main().catch(console.error);
