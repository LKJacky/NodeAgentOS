#!/usr/bin/env node
// api_server is an HTTP process and a bus node in one: one WebSocket session registers the node and
// is also the connection the listener uses to call agent.chat / agent.chat_no_wait.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  NodeHost,
  WebSocketBusSession,
  nodeAgentDir,
  nodeManifestOfPackage,
  type NodeEntry,
  type ToolArgs,
} from '@node-agent/sdk';
import { ApiServerNode, ApiServerPreferenceUnit } from './index.js';
import { configureApiServer } from './service.js';
import type { ApiCall } from './server.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BUS_URL = process.env.NODE_AGENT_BUS_URL?.trim() || 'ws://127.0.0.1:8788';
const BUS_TOKEN = process.env.NODE_AGENT_TOKEN?.trim() || '';
const API_HOST = process.env.NODE_AGENT_API_BIND?.trim() || '127.0.0.1';
const API_PORT = Number(process.env.NODE_AGENT_API_PORT ?? '8791');
const AGENT_NODE = process.env.NODE_AGENT_API_AGENT?.trim() || 'agent';
const DEADLINE_MS = Number(process.env.NODE_AGENT_API_DEADLINE_MS ?? '') || 600000;
const PUBLIC_URL = process.env.NODE_AGENT_API_URL?.trim() || '';

if (process.argv.includes('--tls-insecure')) process.env.NODE_AGENT_TLS_INSECURE = '1';

function untilStopped(): Promise<void> {
  return new Promise((resolve) => {
    process.once('SIGINT', () => resolve());
    process.once('SIGTERM', () => resolve());
    if (process.connected) process.once('disconnect', () => resolve());
  });
}

async function main(): Promise<void> {
  if (BUS_TOKEN === '') {
    console.error('api_server: NODE_AGENT_TOKEN is required');
    process.exit(1);
  }
  if (!Number.isInteger(API_PORT) || API_PORT < 0 || API_PORT > 65535) {
    console.error(
      `api_server: NODE_AGENT_API_PORT is not a port: ${process.env.NODE_AGENT_API_PORT}`,
    );
    process.exit(1);
  }

  const bus = new WebSocketBusSession();
  const host = new NodeHost({
    definition: { manifest: nodeManifestOfPackage(ROOT), Node: ApiServerNode },
    bus,
  });
  try {
    await host.start(BUS_URL, BUS_TOKEN);
  } catch (error) {
    console.error(
      `api_server failed to join ${BUS_URL}: ${error instanceof Error ? error.message : String(error)}`,
    );
    await host.stop();
    process.exit(1);
  }

  console.log(`${host.manifest.name}: joined ${BUS_URL}`);

  const call: ApiCall = async (node, cap, args, tenantId) => {
    const result = await bus.call({
      id: randomUUID(),
      type: 'call',
      to: node,
      tenantId,
      deadline: Date.now() + DEADLINE_MS,
      payload: { cap, args },
    });
    if (!result.payload.ok) throw new Error(result.payload.error);
    return result.payload.value;
  };

  const self: NodeEntry = {
    name: 'api-server',
    desc: '',
    packageId: 'node-agent-api-server',
    version: '0.0.0',
    icon: '',
    scope: 'shared',
  };
  const preferenceFor = (tenantId: string): ApiServerPreferenceUnit =>
    new ApiServerPreferenceUnit(
      {
        tenantId,
        nodeId: 'api-server',
        home: nodeAgentDir('api-server'),
        call: <T>(node: string, cap: string, args: ToolArgs) =>
          call(node, cap, args, tenantId) as Promise<T>,
        listNodes: async () => [self],
      },
      'enabled',
    );

  const api = configureApiServer({
    busToken: BUS_TOKEN,
    call,
    enabledFor: async (tenantId) => {
      const preference = preferenceFor(tenantId);
      await preference.load();
      return preference.meta?.enabled ?? true;
    },
    host: API_HOST,
    port: API_PORT,
    agentNode: AGENT_NODE,
    publicUrl: PUBLIC_URL,
  });

  try {
    await api.init();
  } catch (error) {
    console.error(
      `api_server failed to listen: ${error instanceof Error ? error.message : String(error)}`,
    );
    await host.stop();
    process.exit(1);
  }

  await untilStopped();
  await api.stop();
  await host.stop();
}

await main();
process.exit(0);
