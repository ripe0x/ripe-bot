// Verification: a chained Machine window transition (prevOpen, stillOpen, new id)
// should fire BOTH the "ended" tweet (for prevWindowId) and the "opened" tweet
// (for currentWindowId). Runs in DRY_RUN mode and mocks the tbam-api state fetch.

import fs from 'fs';
import path from 'path';

process.env.DRY_RUN = 'true';

// Mock fetch before importing the poller so it picks up the stub.
const origFetch = globalThis.fetch;
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input.toString();
  if (url.endsWith('/api/contract/state')) {
    return new Response(
      JSON.stringify({
        currentWindowId: '1155',
        isMachineOpen: true,
        isFirstRun: false,
        windowDuration: '4140',
        printRunOffset: '20',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  return origFetch(input as any, init);
};

// Seed tweetedLog so prev = (1154, open) and ensure neither id is pre-marked.
const tweetedPath = path.join('data', 'tweeted.json');
const origRaw = fs.readFileSync(tweetedPath, 'utf-8');
const log = JSON.parse(origRaw);
log.lastMachineWindowState = {
  windowId: '1154',
  isOpen: true,
  updatedAt: new Date().toISOString(),
};
log.machineWindowEnded = (log.machineWindowEnded || []).filter(
  (id: string) => id !== '1154',
);
log.machineWindowOpened = (log.machineWindowOpened || []).filter(
  (id: string) => id !== '1155',
);
fs.writeFileSync(tweetedPath, JSON.stringify(log, null, 2));

try {
  // Initialize the twitter client in dry-run mode
  const { initTwitterClient } = await import('../src/lib/twitterClient.ts');
  initTwitterClient({ dryRun: true });

  const { processMachineWindowTransitions } = await import(
    '../src/lib/eventPoller.ts'
  );
  await processMachineWindowTransitions();
} finally {
  // Restore original tweeted.json
  fs.writeFileSync(tweetedPath, origRaw);
}
