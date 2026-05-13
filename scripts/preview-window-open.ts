import { getAllEditions } from '../src/lib/ponderClient.js';
import { getDisplayNameNoTwitter } from '../src/lib/ensResolver.js';
import { getClient } from '../src/lib/viemClient.js';
import { getProject } from '../src/config/projects/index.js';
import {
  formatMachineWindowOpenedTweet,
  formatEditionCreatedTweet,
  formatExhibitSettledTweet,
} from '../src/templates/tweetTemplates.js';
import type { EnrichedEditionCreatedEvent } from '../src/types.js';
import { parseAbiItem, type Address } from 'viem';
import * as fs from 'fs';

const IMAGE_API_URL = process.env.TBAM_IMAGE_API_URL || 'https://tbam-api.fly.dev';
const DISPLAY_BASE_URL = 'https://tbam.ripe.wtf';

async function main() {
  const project = getProject('tbam');
  if (!project) throw new Error('No TBAM project');

  // 1. Fetch latest edition by startBlock (matches production picker)
  const editions = await getAllEditions();
  let best = editions[0];
  for (const e of editions) {
    if (BigInt(e.startBlock || '0') > BigInt(best.startBlock || '0')) best = e;
  }
  if (!best) throw new Error('No editions');
  console.log(`Latest edition: id=${best.id} startBlock=${best.startBlock} startTimestamp=${best.startTimestamp} printer=${best.printer}`);

  // 2. Resolve settler (exhibit-aware)
  const exhibitionConfig = project.exhibition!;
  const isExhibit = best.printer.toLowerCase() === exhibitionConfig.address.toLowerCase();
  let settlerAddress: Address = best.printer as Address;
  if (isExhibit && best.startBlock) {
    const chainId = project.chains[0] ?? 1;
    const client = getClient(chainId);
    const blockNumber = BigInt(best.startBlock);
    const logs = await client.getLogs({
      address: exhibitionConfig.address,
      event: parseAbiItem('event Settled(uint256 indexed tokenId, address indexed settler, uint256 blockNumber, uint256 nodeId)'),
      args: { tokenId: BigInt(best.id) },
      fromBlock: blockNumber,
      toBlock: blockNumber,
    });
    if (logs.length > 0 && logs[0]!.args.settler) {
      settlerAddress = logs[0]!.args.settler;
    }
  }
  const settlerDisplayName = await getDisplayNameNoTwitter(settlerAddress);
  console.log(`Settler: ${settlerAddress} → ${settlerDisplayName}  (exhibit=${isExhibit})`);

  // 3. Fetch contract state for windowId + mintPrice
  const stateRes = await fetch(`${IMAGE_API_URL}/api/contract/state`);
  const state: any = await stateRes.json();
  const windowId = parseInt(state.currentWindowId, 10);
  const offset = parseInt(state.printRunOffset || '0', 10);
  const displayId = windowId > offset ? windowId - offset : windowId;
  const windowDurationSeconds = parseInt(state.windowDuration, 10);
  const mintPriceWei = BigInt(state.currentMintPrice || state.mintPrice || '0');
  const mintPriceEth = Number(mintPriceWei) / 1e18;
  console.log(`windowId=${windowId} display=${displayId} duration=${windowDurationSeconds}s price=${mintPriceEth}Ξ isOpen=${state.isMachineOpen}`);

  // 4. Build the new mint-window-open tweet
  const openedText = formatMachineWindowOpenedTweet(
    displayId,
    windowDurationSeconds,
    mintPriceEth,
    project,
    { tokenId: best.id, settlerDisplayName }
  );
  console.log('\n========== WINDOW OPENED TWEET ==========');
  console.log(openedText);
  console.log('=========================================\n');

  // 5. Build the settled-post tweet (mirrors processEdition logic)
  let settledText: string;
  if (isExhibit) {
    const editionUrl = `${DISPLAY_BASE_URL}/editions/${best.id}`;
    settledText = formatExhibitSettledTweet(best.id, settlerDisplayName, editionUrl, project);
  } else {
    const enriched: EnrichedEditionCreatedEvent = {
      type: 'edition_created',
      projectId: 'tbam',
      chainId: project.chains[0] ?? 1,
      tokenId: best.id,
      editionId: best.id,
      printer: best.printer as Address,
      duration: 86400,
      timestamp: Math.floor(Date.now() / 1000),
      transactionHash: '0x',
      blockNumber: 0n,
      printerResolved: { address: best.printer as Address, displayName: settlerDisplayName },
      editionUrl: `${DISPLAY_BASE_URL}/editions/${best.id}`,
      formattedDuration: '24 hours',
    };
    settledText = formatEditionCreatedTweet(enriched, project);
  }
  console.log('========== SETTLED POST TWEET ==========');
  console.log(settledText);
  console.log('========================================\n');

  // 6. Fetch 721 image → save locally
  const imgUrl = `${IMAGE_API_URL}/api/token/${best.id}`;
  const imgRes = await fetch(imgUrl);
  console.log(`Image fetch ${imgUrl}: status=${imgRes.status} content-type=${imgRes.headers.get('content-type')}`);
  if (imgRes.ok) {
    const buf = Buffer.from(await imgRes.arrayBuffer());
    const ext = (imgRes.headers.get('content-type') || '').includes('png') ? 'png' : 'bin';
    const imgPath = `/tmp/tbam-test/token-${best.id}.${ext}`;
    fs.writeFileSync(imgPath, buf);
    console.log(`Saved 721 image: ${imgPath} (${buf.length} bytes)`);
  }

  // 7. Also fetch the edition-grid image (what the settled-post attaches)
  const gridUrl = `${IMAGE_API_URL}/api/token/edition/${best.id}`;
  const gridRes = await fetch(gridUrl);
  console.log(`Grid fetch ${gridUrl}: status=${gridRes.status} content-type=${gridRes.headers.get('content-type')}`);
  if (gridRes.ok && !gridRes.headers.get('X-Placeholder')) {
    const buf = Buffer.from(await gridRes.arrayBuffer());
    const ext = (gridRes.headers.get('content-type') || '').includes('png') ? 'png' : 'bin';
    const imgPath = `/tmp/tbam-test/edition-${best.id}.${ext}`;
    fs.writeFileSync(imgPath, buf);
    console.log(`Saved edition grid image: ${imgPath} (${buf.length} bytes)`);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
