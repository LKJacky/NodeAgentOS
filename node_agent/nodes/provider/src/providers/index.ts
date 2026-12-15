import { AiSdkProvider } from './ai-sdk.js';
import { type Fetcher, type JsonObject, OPENAI_BASE_URL, type Provider } from './base.js';

// Migrate stored rows at the read boundary. Never redirect a custom endpoint to Gateway.
export function sdkRow(data: JsonObject): JsonObject {
  const type = data.type;
  if (type === 'ai-sdk') return data;
  const row = { ...data, type: 'ai-sdk' };
  if (type === 'openai')
    return { ...row, upstream: 'openai-compatible', base_url: data.base_url || OPENAI_BASE_URL };
  if (type === 'anthropic' || type === 'claude') {
    const root = String(data.base_url || 'https://api.anthropic.com').replace(/\/+$/, '');
    return { ...row, upstream: 'anthropic', base_url: root.endsWith('/v1') ? root : `${root}/v1` };
  }
  if (type === 'deepseek' || type === 'responses') return { ...row, upstream: type };
  throw new Error(`unknown provider type: ${JSON.stringify(type)}`);
}

export function buildProvider(data: JsonObject, fetcher: Fetcher, name = ''): Provider {
  const provider = new AiSdkProvider(sdkRow(data), fetcher);
  provider.name = name;
  return provider;
}
export { AiSdkProvider };
export * from './base.js';
