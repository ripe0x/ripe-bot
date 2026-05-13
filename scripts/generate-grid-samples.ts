/**
 * Generate Grid Sample Images
 *
 * Creates sample grid composites with various numbers of editions
 * for review before deployment.
 *
 * Usage: npx tsx scripts/generate-grid-samples.ts
 */

import * as fs from 'fs';
import * as path from 'path';
import sharp from 'sharp';
import {
  createGridComposite,
  getGridDimensions,
  calculateGridLayout,
} from '../src/lib/gridComposite.js';

// Configuration
const API_URL = process.env.API_URL || 'https://tbam-api.fly.dev';
const OUTPUT_DIR = './grid-samples';

// Edition IDs to use for samples (using ones that should exist)
const SAMPLE_EDITION_IDS = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];

/**
 * Fetch edition image from API
 */
async function fetchEditionImage(editionId: string): Promise<Buffer | null> {
  const url = `${API_URL}/api/token/edition/${editionId}`;
  console.log(`  Fetching edition ${editionId}...`);

  try {
    const response = await fetch(url);

    if (!response.ok) {
      console.log(`  Warning: Edition ${editionId} returned ${response.status}`);
      return null;
    }

    // Check for placeholder
    if (response.headers.get('X-Placeholder') === 'true') {
      console.log(`  Warning: Edition ${editionId} is still rendering (placeholder)`);
      return null;
    }

    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  } catch (error) {
    console.error(`  Error fetching edition ${editionId}:`, error);
    return null;
  }
}

/**
 * Create a placeholder image for testing when real images unavailable
 */
async function createPlaceholderImage(label: string): Promise<Buffer> {
  const size = 400;
  const hue = (parseInt(label, 10) * 37) % 360; // Different color per edition

  const svg = `
    <svg width="${size}" height="${size}">
      <rect width="${size}" height="${size}" fill="hsl(${hue}, 60%, 25%)"/>
      <text x="${size / 2}" y="${size / 2}"
            font-family="system-ui, -apple-system, sans-serif"
            font-size="120"
            font-weight="bold"
            fill="hsl(${hue}, 70%, 70%)"
            text-anchor="middle"
            dominant-baseline="middle">${label}</text>
      <text x="${size / 2}" y="${size / 2 + 80}"
            font-family="system-ui, -apple-system, sans-serif"
            font-size="24"
            fill="rgba(255,255,255,0.6)"
            text-anchor="middle">Edition</text>
    </svg>
  `;

  return sharp(Buffer.from(svg)).png().toBuffer();
}

/**
 * Generate grid samples
 */
async function generateSamples() {
  console.log('='.repeat(60));
  console.log('GENERATING GRID SAMPLES');
  console.log('='.repeat(60));
  console.log();

  // Create output directory
  if (!fs.existsSync(OUTPUT_DIR)) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  }

  // First, try to fetch real edition images
  console.log('Fetching edition images from API...');
  console.log(`API URL: ${API_URL}`);
  console.log();

  const editionImages: Map<string, Buffer> = new Map();

  for (const editionId of SAMPLE_EDITION_IDS) {
    const image = await fetchEditionImage(editionId);
    if (image) {
      editionImages.set(editionId, image);
      console.log(`  Edition ${editionId}: ${(image.length / 1024).toFixed(1)} KB`);
    }
  }

  console.log();
  console.log(`Fetched ${editionImages.size} real edition images`);

  // If we don't have enough real images, create placeholders
  if (editionImages.size < 9) {
    console.log('Creating placeholder images for missing editions...');
    for (const editionId of SAMPLE_EDITION_IDS) {
      if (!editionImages.has(editionId)) {
        const placeholder = await createPlaceholderImage(editionId);
        editionImages.set(editionId, placeholder);
      }
    }
  }

  console.log();
  console.log('Generating grid samples...');
  console.log();

  // Generate grids with different counts
  const testCounts = [2, 3, 4, 5, 6, 7, 8, 9];

  for (const count of testCounts) {
    const editions = SAMPLE_EDITION_IDS.slice(0, count);
    const images = editions.map((id) => editionImages.get(id)!);

    const dims = getGridDimensions(count);

    console.log(`Grid with ${count} editions:`);
    console.log(`  Layout: ${dims.cols}x${dims.rows} (${dims.width}x${dims.height}px)`);

    // Generate grid
    const grid = await createGridComposite(images);
    const gridPath = path.join(OUTPUT_DIR, `grid-${count}.png`);
    fs.writeFileSync(gridPath, grid);
    console.log(`  Saved: ${gridPath}`);

    console.log();
  }

  // Generate a "real scenario" example
  console.log('Generating realistic scenario example...');
  console.log();

  // Scenario: collector minted editions of #1, #4, #5 (3 different machines)
  const scenarioEditions = ['1', '4', '5'];
  const scenarioImages = scenarioEditions.map((id) => editionImages.get(id)!);

  const scenarioGrid = await createGridComposite(scenarioImages);
  const scenarioPath = path.join(OUTPUT_DIR, 'scenario-collector-batch.png');
  fs.writeFileSync(scenarioPath, scenarioGrid);
  console.log(`Scenario example saved: ${scenarioPath}`);
  console.log('  "vitalik.eth collected editions of TBAM 1, 4, and 5"');

  console.log();
  console.log('='.repeat(60));
  console.log('DONE');
  console.log('='.repeat(60));
  console.log();
  console.log(`All samples saved to: ${OUTPUT_DIR}/`);
  console.log();
  console.log('Files generated:');
  const files = fs.readdirSync(OUTPUT_DIR);
  for (const file of files.sort()) {
    const stats = fs.statSync(path.join(OUTPUT_DIR, file));
    console.log(`  ${file} (${(stats.size / 1024).toFixed(1)} KB)`);
  }
}

// Run
generateSamples().catch(console.error);
