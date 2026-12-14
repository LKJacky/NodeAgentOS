#!/usr/bin/env node
// node-agent-nodes: the nodes node as its own process, against a bus that already exists.
//
// The runtime owns the bus; this file is only the entry a supervisor starts. The SDK's runner reads
// package.json's `node` block, builds the host and keeps the capabilities registered until a signal
// arrives. NODE_AGENT_BUS_URL (+ NODE_AGENT_TOKEN) say which bus to join.
import { fileURLToPath } from 'node:url';
import { servePackage } from '@node-agent/sdk';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUS_URL = process.env.NODE_AGENT_BUS_URL?.trim() || 'ws://127.0.0.1:8788';

/** Resolve when this process should stop -- on a signal, and on nothing else. */
function untilStopped(): Promise<void> {
  return new Promise((resolve) => {
    process.once('SIGINT', () => resolve());
    process.once('SIGTERM', () => resolve());
  });
}

async function main(): Promise<void> {
  let host;
  try {
    host = await servePackage(ROOT);
  } catch (e: unknown) {
    console.error(`nodes failed to join ${BUS_URL}: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }

  console.log(`nodes: joined ${BUS_URL}`);
  await untilStopped();
  await host.stop();
}

await main();
process.exit(0);
