// A capability call through the bus from a temporary private service node. Both the runtime's
// own `nodes://` package fetch and serve.ts's startup recovery need this same handshake.
import { randomUUID } from 'node:crypto';
import { WebSocketBusSession, type NodeManifest } from '@node-agent/sdk';
import type { BusHandle } from './runtime/index.js';

/** Call one capability on `to` in a tenant's space, then close the temporary caller. */
export async function callNode<T>(
  bus: Pick<BusHandle, 'url' | 'token'>,
  tenantId: string,
  to: string,
  cap: string,
  args: Record<string, unknown>,
  deadlineMs = 10_000,
): Promise<T> {
  const name = `runtime-call-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const manifest: NodeManifest = {
    packageId: name,
    name,
    caps: {},
    desc: 'runtime node call',
    version: '0.0.0',
    publisher: 'node-agent',
    icon: '<svg xmlns="http://www.w3.org/2000/svg"/>',
  };
  const session = new WebSocketBusSession();
  try {
    await session.connect(bus.url, bus.token);
    await session.register(manifest);
    const result = await session.call({
      id: randomUUID(),
      type: 'call',
      to,
      tenantId,
      deadline: Date.now() + deadlineMs,
      payload: { cap, args },
    });
    if (!result.payload.ok) throw new Error(result.payload.error);
    return result.payload.value as T;
  } finally {
    await session.close().catch(() => undefined);
  }
}
