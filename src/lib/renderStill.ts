/**
 * Render a still image of a Value Discovery NFT
 *
 * Fetches the on-chain HTML animation and captures a single frame using Puppeteer.
 * Used as fallback when pre-rendered video doesn't exist.
 */

import puppeteer, { Browser } from 'puppeteer';
import { encodeFunctionData } from 'viem';

const RENDERER = '0xCfD5faD9c558480200565d6E4aD0b8422E5ab5a5';
const WIDTH = 1280;
const HEIGHT = 720;

// Reuse browser instance for efficiency
let browserInstance: Browser | null = null;
let browserPromise: Promise<Browser> | null = null;

async function getBrowser(): Promise<Browser> {
  if (browserInstance && browserInstance.connected) {
    return browserInstance;
  }

  if (browserPromise) {
    return browserPromise;
  }

  browserPromise = puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  browserInstance = await browserPromise;
  browserPromise = null;

  return browserInstance;
}

/**
 * Fetch the HTML animation from the on-chain renderer
 */
async function fetchAnimationHtml(tokenId: bigint, rpcUrl: string): Promise<string> {
  const calldata = encodeFunctionData({
    abi: [{
      name: 'tokenURI',
      type: 'function',
      inputs: [{ name: 'tokenId', type: 'uint256' }],
      outputs: [{ type: 'string' }],
    }],
    functionName: 'tokenURI',
    args: [tokenId],
  });

  const result = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{ to: RENDERER, data: calldata }, 'latest'],
    }),
  });

  const json = await result.json() as { result: string; error?: { message: string } };

  if (json.error) {
    throw new Error(`RPC error: ${json.error.message}`);
  }

  // Decode the hex response
  const hex = json.result.slice(2 + 64 + 64); // Skip offset and length
  const decoded = Buffer.from(hex, 'hex').toString().replace(/\0/g, '');

  // Parse the base64 JSON metadata
  const jsonStr = Buffer.from(
    decoded.replace('data:application/json;base64,', ''),
    'base64'
  ).toString();
  const metadata = JSON.parse(jsonStr);

  // Extract the HTML from animation_url
  const html = Buffer.from(
    metadata.animation_url.replace('data:text/html;base64,', ''),
    'base64'
  ).toString();

  return html;
}

/**
 * Render a still PNG of the NFT artwork
 */
export async function renderStill(tokenId: number | bigint): Promise<Buffer> {
  const rpcUrl = process.env.MAINNET_RPC_URL;
  if (!rpcUrl) {
    throw new Error('MAINNET_RPC_URL not configured');
  }

  console.log(`[RenderStill] Rendering still for token ${tokenId}...`);

  const html = await fetchAnimationHtml(BigInt(tokenId), rpcUrl);

  const browser = await getBrowser();
  const page = await browser.newPage();

  try {
    await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 });
    await page.setContent(html, { waitUntil: 'networkidle0' });

    // Wait a moment for the animation to settle
    await new Promise(r => setTimeout(r, 500));

    // Try to screenshot just the canvas element to crop out black borders
    const canvas = await page.$('#canvas');
    let screenshot: Buffer;

    if (canvas) {
      screenshot = await canvas.screenshot({ type: 'png' }) as Buffer;
      console.log(`[RenderStill] Rendered canvas for token ${tokenId}: ${screenshot.length} bytes`);
    } else {
      // Fallback to full page screenshot
      screenshot = await page.screenshot({ type: 'png' }) as Buffer;
      console.log(`[RenderStill] Rendered full page for token ${tokenId}: ${screenshot.length} bytes`);
    }

    return screenshot;
  } finally {
    await page.close();
  }
}

/**
 * Cleanup browser on shutdown
 */
export async function closeBrowser(): Promise<void> {
  if (browserInstance) {
    await browserInstance.close();
    browserInstance = null;
  }
}
