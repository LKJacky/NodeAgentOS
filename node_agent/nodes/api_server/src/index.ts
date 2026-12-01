// The API server's bus presence. The HTTP listener lives in serve.ts; this node class is what
// registers the package on the bus, renders the usage page, and stores each tenant's choice to
// use the shared listener. The listener itself never stops for one user's switch.
import { readFileSync } from 'node:fs';
import {
  Node,
  Unit,
  loadResource,
  paintPage,
  requireBindings,
  type NodeContext,
  type NodeHandlers,
  type Resource,
  type ToolArgs,
} from '@node-agent/sdk';
import { sharedApiServer, unboundStatus, type ApiStatus } from './service.js';

const API_SERVER_BINDING = 'api-server';
const PAGE = readFileSync(new URL('./ui.html', import.meta.url), 'utf8');
const RESOURCE: Resource = loadResource(new URL('./i18n/', import.meta.url));

/** One tenant's saved choice: whether this user wants to use the shared API. */
export class ApiServerPreferenceUnit extends Unit<{ enabled: boolean }> {}

/** Render the page for one visit. Exported so a test can read it without constructing a whole host. */
export function renderApiPage(nodeId: string, args: ToolArgs): string {
  return paintPage(PAGE, RESOURCE, args).replace(/['"]__NODE__['"]/, () => JSON.stringify(nodeId));
}

export class ApiServerNode extends Node {
  private readonly preference: ApiServerPreferenceUnit;
  private loaded = false;
  readonly handlers: NodeHandlers;

  constructor(ctx: NodeContext) {
    super(ctx);
    // The unit is per tenant and kept by the host under this binding key; its bus survives this call.
    this.preference = requireBindings(ctx).bind(API_SERVER_BINDING, (scope) =>
      scope.unit(ApiServerPreferenceUnit, 'enabled'),
    );
    this.handlers = {
      status: async () => await this.status(),
      'set-enabled': async (args: ToolArgs) => await this.setEnabled(args),
      ui: (args: ToolArgs) => renderApiPage(this.ctx.nodeId, args),
    };
  }

  private async enabled(): Promise<boolean> {
    if (!this.loaded) {
      await this.preference.load();
      this.loaded = true;
    }
    return this.preference.meta?.enabled ?? true;
  }

  private async status(): Promise<ApiStatus> {
    const enabled = await this.enabled();
    return (
      sharedApiServer()?.status(this.ctx.tenantId, enabled) ??
      unboundStatus(
        Number(process.env.NODE_AGENT_API_PORT ?? '8791'),
        this.ctx.tenantId,
        (process.env.NODE_AGENT_TOKEN ?? '').trim(),
      )
    );
  }

  private async setEnabled(args: ToolArgs): Promise<ApiStatus> {
    const enabled = args.enabled === true || args.enabled === 'true';
    await this.enabled();
    this.preference.meta = { enabled };
    await this.preference.save();
    return await this.status();
  }
}

export default ApiServerNode;
