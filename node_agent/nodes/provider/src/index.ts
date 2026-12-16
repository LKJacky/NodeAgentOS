#!/usr/bin/env node
// provider: the stack's LLM credentials, served to whoever asks.
//
// The node keeps no conversation. A caller sends the whole transcript, gets an answer, and the node
// remembers nothing between requests. Named rows live in history - or, in local mode, in the file
// `mode.ts` names, because that node serves this stack's own endpoint - and, without either, in this
// process; each row selects its own protocol.
//
//   providers {} | save_provider {name, config} | delete_provider {name}
//   chat {name, messages, tools?, max_completion_tokens?, previous_response_id?}
//   start_stream {name, messages, tools?, max_completion_tokens?, previous_response_id?} -> {stream_id, topic}
//   stream_ready {stream_id} -> {started}
//   cancel_stream {stream_id} -> {canceled}
//   ui
//
// A stream is three calls, not one, because a bus event is only delivered to a node that was already
// subscribed when it was published. The caller asks for a stream and is told its id, subscribes to
// `provider.stream.<id>`, and only then says the stream may start: the model is dialled after
// `stream_ready`, so not one delta can be published into a room nobody is in yet. The id is the
// whole address - never the caller's name, which would mix two agents' deltas and outlive the
// request - and it is forgotten as soon as the stream ends, fails or is cancelled.
import { connection } from './providers/connection.js';
import { randomUUID } from 'node:crypto';
import {
  Node,
  loadResource,
  pageLanguage,
  resourceTexts,
  type NodeContext,
  type NodeHandlers,
  type Resource,
  type ToolArgs,
} from '@node-agent/sdk';
import type {
  ChatOutput,
  JsonObject,
  Message,
  Provider,
  ProviderRequest,
  ProviderStore,
  StreamOutput,
  ToolSpec,
} from './core.js';
import { resolveUpstream, upstreamChoices } from './providers/ai-upstream.js';
import {
  blankForm,
  configFromForm,
  formFromArgs,
  formFromProvider,
  providerPanel,
  type ProviderForm,
  type ProviderNotice,
} from './ui.js';
import {
  buildProvider,
  sdkRow,
  localConfigPath,
  providerRequest,
  providerRow,
  providerStore,
  runChat,
  seededRows,
  validateName,
} from './core.js';

export type ProviderConfig = JsonObject;
export type InstalledProvider = { name: string; config: ProviderConfig; has_api_key: boolean };
export type ProviderState = { providers: InstalledProvider[]; persistent: boolean };

const PANEL = 'ui';

/** The page's words, read from beside the compiled JS (`npm run build` copies src/i18n there). */
const RESOURCE: Resource = loadResource(new URL('./i18n/', import.meta.url));
const RESOURCE_TEXTS = resourceTexts(RESOURCE);

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorText(
  key: string,
  language: string,
  params?: Record<string, string | number>,
): string {
  return RESOURCE_TEXTS[key]?.get(language, params) ?? key;
}

function protocolLabel(id: unknown): string {
  return upstreamChoices.find((choice) => choice.id === id)?.label ?? String(id ?? '');
}

let mutation: Promise<void> = Promise.resolve();

/** Serialise provider mutations so two saves never race over one history revision. */
async function withMutation<T>(work: () => Promise<T>): Promise<T> {
  const previous = mutation;
  let release: () => void = () => {};
  mutation = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await work();
  } finally {
    release();
  }
}

/** How long a stream id waits for its `stream_ready` before it is dropped: a caller that asked for a
 *  stream and never opened it must not leave a row of session state behind forever. */
export const STREAM_PENDING_MS = 60_000;

/** One stream this node is serving, or is about to serve. */
type StreamSession = {
  readonly id: string;
  readonly topic: string;
  readonly provider: Provider;
  readonly messages: Message[];
  readonly tools: ToolSpec[] | null;
  readonly limit: number | null;
  readonly previous: string | null;
  readonly controller: AbortController;
  /** True once `stream_ready` said go: the model is being dialled, or has answered. */
  started: boolean;
  /** The timer that drops a stream nobody ever opened. */
  expiry: ReturnType<typeof setTimeout> | null;
};

/** The streams this node is serving, keyed by the id it handed out for each one. */
const activeStreams = new Map<string, StreamSession>();

class ProviderManager {
  readonly ctx: NodeContext;
  /** Where the rows live: this bus's history, or this machine's file (see `persistency/`). */
  readonly store: ProviderStore;
  providers: Record<string, ProviderConfig> = {};
  persistence = false;

  constructor(ctx: NodeContext, store: ProviderStore) {
    this.ctx = ctx;
    this.store = store;
  }

  state(): ProviderState {
    return {
      providers: Object.entries(this.providers).map(([name, config]) => {
        const row = { ...config };
        const apiKey = row.api_key;
        delete row.api_key;
        return { name, config: row, has_api_key: typeof apiKey === 'string' && apiKey !== '' };
      }),
      persistent: this.persistence,
    };
  }

  /** Load the saved rows, then the environment, then one blank row.
   *
   * Which rows are "saved" is the store's business: history for the shared provider, a file for the
   * local one, whose endpoint and credentials belong to the stack that started it. `persistence` is
   * the store's answer to "will these survive this process", which is what the page shows.
   */
  async load(): Promise<void> {
    const saved = await this.store.read();
    this.persistence = this.store.persistent;
    this.providers = Object.fromEntries(
      Object.entries(saved ?? seededRows()).map(([name, row]) => [name, sdkRow(row)]),
    );
  }

  /** The rows as the provider's own `dump()`, which is the shape both stores hold. */
  private dumped(): Record<string, ProviderConfig> {
    return Object.fromEntries(
      Object.entries(this.providers).map(([name, config]) => [
        name,
        buildProvider(config, this.ctx.fetch).dump(),
      ]),
    );
  }

  async persist(): Promise<void> {
    await this.store.write(this.dumped());
  }

  async connection(args: ToolArgs) {
    if (args.mode !== 'test' || !args.name) return connection(args, this.ctx.fetch);
    await this.load();
    const name = validateName(args.name);
    return connection(
      args,
      this.ctx.fetch,
      Object.hasOwn(this.providers, name) ? this.providers[name] : undefined,
    );
  }

  async list(args: ToolArgs): Promise<ProviderState> {
    if (args.action !== undefined && args.action !== 'list')
      throw new Error('providers is read-only');
    await this.load();
    return this.state();
  }

  async mutate(action: 'save' | 'delete', args: ToolArgs): Promise<ProviderState> {
    return await withMutation(async () => {
      await this.load();
      const name = validateName(args.name);
      if (action === 'delete') {
        if (!(name in this.providers)) throw new Error(`provider "${name}" does not exist`);
        const remaining = { ...this.providers };
        delete remaining[name];
        if (Object.keys(remaining).length === 0) throw new Error('cannot delete the last provider');
        this.providers = remaining;
        await this.persist();
        return this.state();
      }
      const raw = args.config;
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw))
        throw new Error('saving a provider needs a config object');
      const config = { ...sdkRow(raw as ProviderConfig) };
      delete config.has_api_key;
      const existing = this.providers[name];
      const sdk = resolveUpstream(config);
      if (!config.api_key && existing && sdk.baseURL === resolveUpstream(existing).baseURL)
        config.api_key = existing.api_key;
      if (!String(config.model_name ?? '').trim())
        throw new Error('provider model_name must be set');
      if (!config.api_key && !sdk?.anonymous)
        throw new Error(
          'this provider needs an API key: leave the field blank only to keep the one it has',
        );
      // Rebuild once before saving: an unknown type or a bad timeout is refused here, not on a call.
      buildProvider(config, this.ctx.fetch);
      this.providers = { ...this.providers, [name]: config };
      await this.persist();
      return this.state();
    });
  }

  /** One row, credentials and all, for a caller that dials the model in its own process.
   *
   *  The rows are filed in history under *this* node's name, so no other node can read them; and a
   *  caller that is told only the row's name and base URL cannot sign a request. This is the one
   *  capability that hands a row over, it is declared for `agent` alone (`callers`), and the reply
   *  is the same document the page saves - never logged, and never published on a topic. */
  async row(args: ToolArgs): Promise<{ name: string; config: ProviderConfig }> {
    await this.load();
    return providerRow(this.providers, args);
  }

  /** The row and the request it names, checked and dialled by the core both this node and an agent
   *  that talks to a `provider` row in its own process use. */
  chatRequest(args: ToolArgs): ProviderRequest {
    return providerRequest(this.providers, args, this.ctx.fetch);
  }

  async chat(args: ToolArgs): Promise<ChatOutput> {
    await this.load();
    return await runChat(this.chatRequest(args));
  }

  /** Ask for a stream: answer with its id, and dial nothing yet.
   *
   *  The row, the transcript and the tools are checked here, so a caller that named an unknown
   *  provider or a broken tool list is told at once instead of through a stream event. What is
   *  deliberately not done here is the request itself: the model must not answer before the caller
   *  has subscribed to `provider.stream.<id>` (see `streamReady`). */
  async startStream(args: ToolArgs): Promise<{ stream_id: string; topic: string }> {
    await this.load();
    const request = this.chatRequest(args);
    const id = randomUUID().replaceAll('-', '');
    const topic = `provider.stream.${id}`;
    const session: StreamSession = {
      id,
      topic,
      provider: request.provider,
      messages: request.messages,
      tools: request.tools,
      limit: request.limit,
      previous: request.previous,
      controller: new AbortController(),
      started: false,
      expiry: null,
    };
    session.expiry = setTimeout(() => {
      void this.#dropStream(session).catch(() => undefined);
    }, STREAM_PENDING_MS);
    session.expiry.unref?.();
    activeStreams.set(id, session);
    return { stream_id: id, topic };
  }

  /** Say the caller is listening: only now is the model dialled, and the answer arrives as events.
   *
   *  Answering before the first delta exists is the whole point, so this never throws for a failure
   *  of the model: that failure is published as `error` on the stream's own topic, where the caller
   *  that is already listening will see it. */
  streamReady(args: ToolArgs): { started: boolean } {
    const session = this.#streamOf(args.stream_id);
    if (session.started) return { started: true };
    session.started = true;
    if (session.expiry !== null) {
      clearTimeout(session.expiry);
      session.expiry = null;
    }
    void this.#runStream(session).catch(() => undefined);
    return { started: true };
  }

  /** Stop the stream the id names, whether it has started or not. */
  cancelStream(args: ToolArgs): { canceled: boolean } {
    const id = String(args.stream_id ?? '').trim();
    const session = activeStreams.get(id);
    if (session === undefined) return { canceled: false };
    if (session.started) {
      session.controller.abort();
      return { canceled: true };
    }
    void this.#dropStream(session, true).catch(() => undefined);
    return { canceled: true };
  }

  /** The stream one id names, or the refusal that says why there is none. */
  #streamOf(value: unknown): StreamSession {
    const id = String(value ?? '').trim();
    if (id === '') throw new Error('a provider stream call needs a stream_id');
    const session = activeStreams.get(id);
    if (session === undefined) throw new Error(`no provider stream "${id}"`);
    return session;
  }

  /** Publish one event of a stream, and never let a bus that has gone away turn a finished stream
   *  into a crash. These publishes happen after the call that asked for the stream was already
   *  answered, so a throw here has no caller to go to: it would end the whole node process, and
   *  every other caller's stream with it. */
  #emit(session: StreamSession, value: Record<string, unknown>): void {
    try {
      this.ctx.publish(session.topic, value);
    } catch {
      // The bus is gone; so is every reader of this event.
    }
  }

  /** Publish one stream's events until it ends, then forget it however it ended. */
  async #runStream(session: StreamSession): Promise<void> {
    const { id, controller } = session;
    let canceled = false;
    try {
      const stream: AsyncGenerator<StreamOutput> = session.provider.chatStream(
        session.messages,
        session.tools,
        session.limit,
        session.previous,
        controller.signal,
      );
      for await (const chunk of stream) {
        if (controller.signal.aborted) {
          canceled = true;
          break;
        }
        this.#emit(session, { stream_id: id, event: 'chunk', chunk });
      }
      // An iterator that ends without throwing after a cancel ended it is still a cancelled stream:
      // the caller asked for it to stop, and the `done` must say so.
      if (controller.signal.aborted) canceled = true;
    } catch (error) {
      if (controller.signal.aborted) canceled = true;
      else
        this.#emit(session, {
          stream_id: id,
          event: 'error',
          error: error instanceof Error ? error.message : String(error),
        });
    } finally {
      if (activeStreams.get(id) === session) activeStreams.delete(id);
      if (session.expiry !== null) {
        clearTimeout(session.expiry);
        session.expiry = null;
      }
      try {
        await session.provider.close();
      } catch {
        // Closing the wire is the provider's business; a stream that already ended says no more.
      }
      this.#emit(session, { stream_id: id, event: 'done', canceled });
    }
  }

  /** Forget a stream that never ran: the caller asked for it and never opened it, or cancelled it
   *  before the model was dialled. The provider row is closed so the wire does not outlive it. */
  async #dropStream(session: StreamSession, canceled = false): Promise<void> {
    if (session.started) return;
    if (activeStreams.get(session.id) === session) activeStreams.delete(session.id);
    if (session.expiry !== null) {
      clearTimeout(session.expiry);
      session.expiry = null;
    }
    try {
      await session.provider.close();
    } catch {
      // Nothing was in flight: a close that cannot answer changes nothing.
    }
    this.#emit(session, { stream_id: session.id, event: 'done', canceled });
  }
}

export class ProviderNode extends Node {
  readonly handlers: NodeHandlers;

  constructor(ctx: NodeContext) {
    super(ctx);
    const manager = new ProviderManager(
      ctx,
      providerStore(ctx, localConfigPath(ctx.nodeId, process.env, ctx.home)),
    );
    this.handlers = {
      connection: (args) => manager.connection(args),
      providers: (args) => manager.list(args),
      save_provider: (args) => manager.mutate('save', args),
      delete_provider: (args) => manager.mutate('delete', args),
      row: (args) => manager.row(args),
      chat: (args) => manager.chat(args),
      start_stream: (args) => manager.startStream(args),
      stream_ready: (args) => manager.streamReady(args),
      cancel_stream: (args) => manager.cancelStream(args),
      // The page is a DivKit card. Its actions come back through this same capability, so a save,
      // a connection test and a reset all answer with an updated card (and keep the visit's
      // language, which the webui wrapper merges into every action).
      [PANEL]: async (args) => {
        const language = pageLanguage(args);
        const say = (key: string, params?: Record<string, string | number>) =>
          errorText(key, language, params);
        let state = await manager.list({});
        let selected = '';
        let form: ProviderForm;
        let notice: ProviderNotice = null;
        const action = typeof args.action === 'string' ? args.action : '';

        if (action === 'save') {
          form = formFromArgs(args);
          const built = configFromForm(form);
          if (!built.ok) {
            notice = { kind: 'bad', text: say(`error.${built.error}`) };
            selected = form.name;
          } else {
            try {
              state = await manager.mutate('save', { name: built.name, config: built.config });
              selected = built.name;
              form = formFromProvider(state.providers.find((item) => item.name === selected));
              notice = { kind: 'ok', text: say('status.saved', { name: selected }) };
            } catch (error) {
              notice = { kind: 'bad', text: messageOf(error) };
              selected = form.name;
            }
          }
        } else if (action === 'test') {
          form = formFromArgs(args);
          selected = form.name;
          const built = configFromForm(form);
          if (!built.ok) {
            notice = { kind: 'bad', text: say(`error.${built.error}`) };
          } else {
            try {
              const result = await manager.connection({
                mode: 'test',
                discover: true,
                name: built.name,
                config: built.config,
              });
              if ('protocol' in result && result.ok) {
                notice = {
                  kind: 'ok',
                  text: say('test.success', { protocol: protocolLabel(result.protocol) }),
                };
              } else {
                const reason = 'reason' in result ? result.reason : 'failed';
                const status =
                  'status' in result && result.status ? ` (HTTP ${result.status})` : '';
                notice = {
                  kind: 'bad',
                  text: say(`test.${reason || 'failed'}`) + status,
                };
              }
            } catch (error) {
              notice = { kind: 'bad', text: messageOf(error) };
            }
          }
        } else if (action === 'delete') {
          form = formFromArgs(args);
          const target = form.name.trim();
          try {
            state = await manager.mutate('delete', { name: target });
            selected = state.providers[0]?.name ?? '';
            form = formFromProvider(state.providers.find((item) => item.name === selected));
            notice = { kind: 'ok', text: say('status.deleted', { name: target }) };
          } catch (error) {
            notice = { kind: 'bad', text: messageOf(error) };
            selected = target;
          }
        } else if (action === 'select') {
          const wanted = typeof args.provider === 'string' ? args.provider : '';
          const chosen = state.providers.find((item) => item.name === wanted) ?? state.providers[0];
          form = formFromProvider(chosen);
          selected = chosen?.name ?? '';
        } else if (action === 'new') {
          form = blankForm();
        } else {
          const wanted = typeof args.provider === 'string' ? args.provider : '';
          const chosen = state.providers.find((item) => item.name === wanted) ?? state.providers[0];
          form = formFromProvider(chosen);
          selected = chosen?.name ?? '';
        }

        return providerPanel({ state, form, selected, notice, language, texts: RESOURCE_TEXTS });
      },
    };
  }
}

export default ProviderNode;
