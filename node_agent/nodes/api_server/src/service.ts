// One HTTP listener serves every tenant. What a tenant owns is a bound view of it: its own
// derived token and its own saved choice about using the service. The listener itself never
// stops for one user's switch; the host keeps each tenant's view in ctx.bind.
import { apiTokenFor, startApiServer, type ApiCall, type ApiServerHandle } from './server.js';

export type ApiStatus = {
  readonly service: 'api_server';
  readonly running: boolean;
  readonly enabled: boolean;
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly agent: string;
  readonly tokenSet: boolean;
  /** The bearer token itself, shown in the page's copyable examples. */
  readonly apiToken: string;
};

/** The answer a page gets before a host has bound a service (or in a unit test). */
export function unboundStatus(port = 8791, tenantId = '', busToken = ''): ApiStatus {
  const publicUrl = process.env.NODE_AGENT_API_URL?.trim() || '';
  return {
    service: 'api_server',
    running: false,
    enabled: false,
    url: publicUrl || `http://127.0.0.1:${port}`,
    host: '127.0.0.1',
    port,
    agent: 'agent',
    tokenSet: busToken !== '',
    apiToken: busToken === '' || tenantId === '' ? '' : apiTokenFor(busToken, tenantId),
  };
}

export type ApiServerConfig = {
  readonly busToken: string;
  readonly call: ApiCall;
  readonly enabledFor: (tenantId: string) => Promise<boolean>;
  readonly host: string;
  readonly port: number;
  readonly agentNode: string;
  readonly publicUrl: string;
};

/** The process-wide listener. It starts once and stays up; each tenant asks for its own view. */
export class SharedApiServer {
  #handle: ApiServerHandle | null = null;

  private readonly config: ApiServerConfig;

  constructor(config: ApiServerConfig) {
    this.config = config;
  }

  status(tenantId = '', enabled = true): ApiStatus {
    const handle = this.#handle;
    return {
      service: 'api_server',
      running: handle !== null,
      enabled,
      url: this.config.publicUrl || handle?.url || `http://${this.config.host}:${this.config.port}`,
      host: this.config.host,
      port: handle?.port ?? this.config.port,
      agent: this.config.agentNode,
      tokenSet: this.config.busToken !== '',
      apiToken:
        this.config.busToken === '' || tenantId === ''
          ? ''
          : apiTokenFor(this.config.busToken, tenantId),
    };
  }

  async init(): Promise<ApiStatus> {
    return await this.start();
  }

  async start(tenantId = ''): Promise<ApiStatus> {
    if (this.#handle !== null) return this.status(tenantId);
    this.#handle = await startApiServer({
      busToken: this.config.busToken,
      call: this.config.call,
      enabledFor: (tenant) => this.config.enabledFor(tenant),
      host: this.config.host,
      port: this.config.port,
      agentNode: this.config.agentNode,
    });
    console.log(`api_server: listening on ${this.#handle.url} (agent ${this.config.agentNode})`);
    return this.status(tenantId);
  }

  async stop(tenantId = ''): Promise<ApiStatus> {
    const handle = this.#handle;
    this.#handle = null;
    if (handle !== null) {
      await handle.stop();
      console.log('api_server: stopped');
    }
    return this.status(tenantId);
  }
}

let shared: SharedApiServer | undefined;

/** The entry configures the process-wide listener once, after the bus is up. */
export function configureApiServer(config: ApiServerConfig): SharedApiServer {
  shared = new SharedApiServer(config);
  return shared;
}

export function sharedApiServer(): SharedApiServer | undefined {
  return shared;
}
