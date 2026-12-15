import { buildProvider } from './index.js';
import { resolveUpstream, UnknownEndpoint } from './ai-upstream.js';
import type { Fetcher, JsonObject } from './base.js';

// Preview and real requests use exactly the same resolver. Unknown is distinct from malformed.
export async function connection(args: JsonObject, fetcher: Fetcher, existing?: JsonObject) {
  const config = args.config as JsonObject;
  const fail = (reason: string, status?: number) => ({ ok: false, reason, status });
  try {
    let route;
    try {
      route = resolveUpstream(config);
    } catch (error) {
      if (!(error instanceof UnknownEndpoint)) throw error;
    }
    if (args.mode === 'preview') return { ok: true, protocol: route?.protocol ?? null };
    if (args.mode !== 'test' || (!route && args.discover !== true)) return fail('invalid');
    const model = String(config.model_name ?? '').trim();
    if (!model) return fail('invalid');
    const base = route?.baseURL ?? String(config.base_url).trim();
    const origin = new URL(base).origin;
    const saved = existing && resolveUpstream(existing);
    const key =
      config.api_key || (saved?.baseURL === base.replace(/\/+$/, '') ? existing?.api_key : null);
    const candidates = route
      ? [route.protocol]
      : ['openai-compatible', 'anthropic', 'google', 'open-responses'];
    const deadline = AbortSignal.timeout(15000);
    for (const upstream of candidates) {
      const row = {
        type: 'ai-sdk',
        upstream,
        base_url: base,
        model_name: model,
        api_key: key,
        workspace_id: config.workspace_id,
        organization: config.organization,
        timeout: 5,
      };
      if (!key && !resolveUpstream(row).anonymous) {
        if (route) return fail('key');
        continue;
      }
      const timer = AbortSignal.timeout(5000);
      let status = 0;
      let sent = false;
      const guard: Fetcher = async (input, init) => {
        const target = new URL(input instanceof Request ? input.url : String(input));
        if (sent || target.origin !== origin) throw new Error('Unexpected test destination');
        const signal = AbortSignal.any([deadline, timer, ...(init?.signal ? [init.signal] : [])]);
        signal.throwIfAborted();
        sent = true;
        const response = await fetcher(input, { ...init, signal, redirect: 'manual' });
        status = response.status;
        return response;
      };
      const provider = buildProvider(row, guard);
      provider.policy = { ...provider.policy, attempts: 1 };
      try {
        await provider.chat([{ role: 'user', content: 'Reply OK.' }], null, 8);
        return { ok: true, protocol: upstream, discovered: !route };
      } catch {
        if (deadline.aborted || timer.aborted) return fail('timeout');
        if (!route && (status === 404 || status === 405)) continue;
        return fail(
          status === 401 || status === 403 ? 'auth' : status === 429 ? 'limit' : 'failed',
          status || undefined,
        );
      } finally {
        await provider.close();
      }
    }
    return fail('unknown');
  } catch {
    return fail('invalid');
  }
}
