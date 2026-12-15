import { createGateway, type LanguageModel } from 'ai';
import { optionalString, type Fetcher, type JsonObject } from './base.js';

type Options = { baseURL: string; apiKey: string; fetch: Fetcher; workspaceId?: string };
type Factory = (options: Options, model: string) => Promise<LanguageModel>;

// A null prefix means the user must supply an endpoint. Only canonical entries participate
// in detection: multiple incompatible APIs can share a prefix. Load only the chosen adapter.
function route(
  label: string,
  url: string | null,
  build: Factory,
  detect = true,
  anonymous = false,
) {
  return { label, url, build, detect, anonymous };
}
const openai = 'https://api.openai.com/v1';
const google = 'https://generativelanguage.googleapis.com/v1beta';
const deepseek = 'https://api.deepseek.com';
const mistral = 'https://api.mistral.ai/v1';
const deepinfra = 'https://api.deepinfra.com/v1';
const fireworks = 'https://api.fireworks.ai/inference/v1';
const together = 'https://api.together.xyz/v1';

const openResponses: Factory = async ({ baseURL, apiKey, fetch }, model) => {
  const { createOpenResponses } = await import('@ai-sdk/open-responses');
  const url = baseURL.endsWith('/responses') ? baseURL : `${baseURL}/responses`;
  return createOpenResponses({ name: 'open-responses', url, apiKey, fetch })(model);
};
const compatible: Factory = async (options, model) =>
  (await import('@ai-sdk/openai-compatible')).createOpenAICompatible({
    ...options,
    name: 'compatible',
    includeUsage: true,
  })(model);

// Supply the row's access token directly. Never look up ADC or a host Vertex API key.
async function vertexOAuth({ baseURL, apiKey, fetch }: Options) {
  const { OAuth2Client } = await import('google-auth-library');
  const authClient = new OAuth2Client();
  authClient.setCredentials({ access_token: apiKey });
  return { baseURL, fetch, apiKey: '', googleAuthOptions: { authClient } };
}

const routes = {
  gateway: route('Vercel AI Gateway', 'https://ai-gateway.vercel.sh/v4/ai', async (o, m) =>
    createGateway(o)(m),
  ),
  'openai-compatible': route('OpenAI-compatible (Chat)', null, compatible, false, true),
  'compatible-completion': route(
    'OpenAI-compatible (Completions)',
    null,
    async (o, m) =>
      (await import('@ai-sdk/openai-compatible'))
        .createOpenAICompatible({ ...o, name: 'compatible' })
        .completionModel(m),
    false,
    true,
  ),
  'open-responses': route('Open Responses', null, openResponses, false, true),
  openai: route('OpenAI (Chat Completions)', openai, async (o, m) =>
    (await import('@ai-sdk/openai')).createOpenAI(o).chat(m),
  ),
  responses: route(
    'OpenAI (Responses)',
    openai,
    async (o, m) => (await import('@ai-sdk/openai')).createOpenAI(o).responses(m),
    false,
  ),
  'openai-completion': route(
    'OpenAI (Completions)',
    openai,
    async (o, m) => (await import('@ai-sdk/openai')).createOpenAI(o).completion(m),
    false,
  ),
  anthropic: route('Anthropic (Messages)', 'https://api.anthropic.com/v1', async (o, m) =>
    (await import('@ai-sdk/anthropic')).createAnthropic(o)(m),
  ),
  google: route('Google Gemini', google, async (o, m) =>
    (await import('@ai-sdk/google')).createGoogle(o)(m),
  ),
  'google-interactions': route(
    'Google (Interactions)',
    google,
    async (o, m) => (await import('@ai-sdk/google')).createGoogle(o).interactions(m),
    false,
  ),
  deepseek: route('DeepSeek (Chat)', deepseek, async (o, m) =>
    (await import('@ai-sdk/deepseek')).createDeepSeek(o)(m),
  ),
  'deepseek-responses': route(
    'DeepSeek (Responses)',
    deepseek,
    async (o, m) => (await import('@ai-sdk/deepseek')).createDeepSeek(o).responses(m),
    false,
  ),
  alibaba: route(
    'Alibaba (Qwen)',
    'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    async (o, m) => (await import('@ai-sdk/alibaba')).createAlibaba(o)(m),
  ),
  'amazon-bedrock': route(
    'Amazon Bedrock (Converse)',
    'https://bedrock-runtime.us-east-1.amazonaws.com',
    async (o, m) => (await import('@ai-sdk/amazon-bedrock')).createAmazonBedrock(o)(m),
  ),
  'anthropic-aws': route(
    'Anthropic on AWS',
    'https://aws-external-anthropic.us-west-2.api.aws/v1',
    async (o, m) => (await import('@ai-sdk/anthropic-aws')).createAnthropicAws(o)(m),
  ),
  azure: route('Azure (Responses)', null, async (o, m) =>
    (await import('@ai-sdk/azure')).createAzure(o).responses(m),
  ),
  'azure-chat': route('Azure (Chat)', null, async (o, m) =>
    (await import('@ai-sdk/azure')).createAzure(o).chat(m),
  ),
  'azure-completion': route('Azure (Completions)', null, async (o, m) =>
    (await import('@ai-sdk/azure')).createAzure(o).completion(m),
  ),
  'azure-deepseek': route('Azure (DeepSeek)', null, async (o, m) =>
    (await import('@ai-sdk/azure')).createAzure(o).deepseek(m),
  ),
  baseten: route('Baseten', 'https://inference.baseten.co/v1', async (o, m) =>
    (await import('@ai-sdk/baseten')).createBaseten(o)(m),
  ),
  cerebras: route('Cerebras', 'https://api.cerebras.ai/v1', async (o, m) =>
    (await import('@ai-sdk/cerebras')).createCerebras(o)(m),
  ),
  cohere: route('Cohere', 'https://api.cohere.com/v2', async (o, m) =>
    (await import('@ai-sdk/cohere')).createCohere(o)(m),
  ),
  deepinfra: route('DeepInfra (Chat)', deepinfra, async (o, m) =>
    (await import('@ai-sdk/deepinfra')).createDeepInfra(o)(m),
  ),
  'deepinfra-completion': route(
    'DeepInfra (Completions)',
    deepinfra,
    async (o, m) => (await import('@ai-sdk/deepinfra')).createDeepInfra(o).completionModel(m),
    false,
  ),
  fireworks: route('Fireworks (Chat)', fireworks, async (o, m) =>
    (await import('@ai-sdk/fireworks')).createFireworks(o)(m),
  ),
  'fireworks-completion': route(
    'Fireworks (Completions)',
    fireworks,
    async (o, m) => (await import('@ai-sdk/fireworks')).createFireworks(o).completionModel(m),
    false,
  ),
  gmicloud: route('GMI Cloud', 'https://api.gmi-serving.com/v1', async (o, m) =>
    (await import('@ai-sdk/gmicloud')).createGmicloud(o)(m),
  ),
  'google-vertex': route(
    'Vertex AI (Gemini Express)',
    'https://aiplatform.googleapis.com/v1/publishers/google',
    async (o, m) => (await import('@ai-sdk/google-vertex/edge')).createGoogleVertex(o)(m),
  ),
  'vertex-anthropic': route(
    'Vertex AI (Anthropic, OAuth)',
    null,
    async ({ baseURL, fetch, apiKey }, m) =>
      (await import('@ai-sdk/google-vertex/anthropic/edge')).createGoogleVertexAnthropic({
        baseURL,
        fetch,
        generateAuthToken: async () => apiKey,
      })(m),
  ),
  'vertex-gemini': route('Vertex AI (Gemini, OAuth)', null, async (o, m) =>
    (await import('@ai-sdk/google-vertex')).createGoogleVertex(await vertexOAuth(o))(m),
  ),
  'vertex-interactions': route('Vertex AI (Interactions, OAuth)', null, async (o, m) =>
    (await import('@ai-sdk/google-vertex'))
      .createGoogleVertex(await vertexOAuth(o))
      .interactions(m),
  ),
  'vertex-maas': route('Vertex AI (MaaS, OAuth)', null, async (o, m) =>
    (await import('@ai-sdk/google-vertex/maas')).createGoogleVertexMaas(await vertexOAuth(o))(m),
  ),
  'vertex-xai': route('Vertex AI (xAI, OAuth)', null, async (o, m) =>
    (await import('@ai-sdk/google-vertex/xai')).createGoogleVertexXai(await vertexOAuth(o))(m),
  ),
  groq: route('Groq', 'https://api.groq.com/openai/v1', async (o, m) =>
    (await import('@ai-sdk/groq')).createGroq(o)(m),
  ),
  huggingface: route('Hugging Face', 'https://router.huggingface.co/v1', async (o, m) =>
    (await import('@ai-sdk/huggingface')).createHuggingFace(o)(m),
  ),
  meta: route('Meta (Open Responses)', 'https://api.meta.ai/v1', openResponses),
  minimax: route('MiniMax', 'https://api.minimax.io/anthropic/v1', async (o, m) =>
    (await import('@ai-sdk/minimax')).createMiniMax(o)(m),
  ),
  mistral: route('Mistral (Chat)', mistral, async (o, m) =>
    (await import('@ai-sdk/mistral')).createMistral(o)(m),
  ),
  'mistral-conversation': route(
    'Mistral (Conversations)',
    mistral,
    async (o, m) => (await import('@ai-sdk/mistral')).createMistral(o).conversation(m),
    false,
  ),
  moonshotai: route('Moonshot AI (Kimi)', 'https://api.moonshot.ai/v1', async (o, m) =>
    (await import('@ai-sdk/moonshotai')).createMoonshotAI(o)(m),
  ),
  perplexity: route('Perplexity (Agent)', 'https://api.perplexity.ai', async (o, m) =>
    (await import('@ai-sdk/perplexity')).createPerplexity(o)(m),
  ),
  subquadratic: route('Subquadratic', 'https://api.subq.ai/v1', async (o, m) =>
    (await import('@ai-sdk/subquadratic')).createSubquadratic(o)(m),
  ),
  tencent: route(
    'Tencent TokenHub',
    'https://tokenhub-intl.tencentcloudmaas.com/v1',
    async (o, m) => (await import('@ai-sdk/tencent')).createTencent(o)(m),
  ),
  togetherai: route('Together AI (Chat)', together, async (o, m) =>
    (await import('@ai-sdk/togetherai')).createTogetherAI(o)(m),
  ),
  'togetherai-completion': route(
    'Together AI (Completions)',
    together,
    async (o, m) => (await import('@ai-sdk/togetherai')).createTogetherAI(o).completionModel(m),
    false,
  ),
  xai: route('xAI (Grok)', 'https://api.x.ai/v1', async (o, m) =>
    (await import('@ai-sdk/xai')).createXai(o)(m),
  ),
  zai: route('Z.ai (GLM)', 'https://api.z.ai/api/paas/v4', async (o, m) =>
    (await import('@ai-sdk/zai')).createZai(o)(m),
  ),
};

type Protocol = keyof typeof routes;
export const upstreamChoices = Object.entries(routes).map(([id, { label, url, anonymous }]) => ({
  id,
  label,
  url,
  anonymous,
}));

export class UnknownEndpoint extends Error {}

// Resolve locally, without probing, retrying another protocol or inspecting the model ID.
function detect(url: URL): Protocol {
  const path = url.pathname.replace(/\/+$/, '');
  if (url.hostname === 'api.deepseek.com' && ['/v1', '/beta'].includes(path)) return 'deepseek';
  if (url.hostname === 'api.moonshot.cn' && path === '/v1') return 'moonshotai';
  if (url.hostname === 'dashscope.aliyuncs.com' && path === '/compatible-mode/v1') return 'alibaba';
  if (path.endsWith('/openai')) return 'openai-compatible';
  if (url.hostname === 'ai-gateway.vercel.sh' && path === '/v1') return 'openai-compatible';
  for (const [id, route] of Object.entries(routes)) {
    if (!route.detect || !route.url) continue;
    const official = new URL(route.url);
    if (
      url.hostname === official.hostname &&
      (!path || path === official.pathname.replace(/\/+$/, ''))
    )
      return id as Protocol;
  }
  if (/^bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com$/.test(url.hostname) && !path)
    return 'amazon-bedrock';
  if (/^aws-external-anthropic\.[a-z0-9-]+\.api\.aws$/.test(url.hostname) && path === '/v1')
    return 'anthropic-aws';
  if (
    /\.(openai\.azure|services\.ai\.azure|cognitiveservices\.azure)\.com$/.test(url.hostname) &&
    path === '/openai/v1'
  )
    return 'azure';
  if (path.endsWith('/v4/ai')) return 'gateway';
  if (path.endsWith('/anthropic/v1')) return 'anthropic';
  if (path.endsWith('/v1beta')) return 'google';
  if (['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && path === '/v1')
    return 'openai-compatible';
  if (path.endsWith('/responses')) return 'open-responses';
  throw new UnknownEndpoint(
    'Cannot detect AI SDK upstream from base_url; select an explicit upstream protocol',
  );
}

export function resolveUpstream(data: JsonObject) {
  const selected =
    optionalString(data, 'upstream') ?? optionalString(data, 'ai_provider') ?? 'gateway';
  if (selected !== 'auto' && !Object.hasOwn(routes, selected))
    throw new Error(`Unknown AI SDK upstream: ${selected}`);
  const base = optionalString(data, 'base_url')?.trim() || null;
  const url = base ? new URL(base) : null;
  if (
    url &&
    (!['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash)
  )
    throw new Error(
      'AI SDK base_url must be an HTTP(S) API prefix without credentials, query or fragment',
    );
  const protocol = selected === 'auto' ? (url ? detect(url) : 'gateway') : (selected as Protocol);
  const { url: fallback, anonymous } = routes[protocol];
  const baseURL =
    url && url.pathname === '/' && fallback && url.origin === new URL(fallback).origin
      ? fallback
      : base || fallback;
  if (!baseURL) throw new Error(`AI SDK ${selected} requires base_url`);
  const workspaceId =
    protocol === 'anthropic-aws' ? optionalString(data, 'workspace_id')?.trim() : undefined;
  if (protocol === 'anthropic-aws' && !workspaceId)
    throw new Error('Anthropic AWS requires workspace_id');
  return { selected, protocol, workspaceId, baseURL: baseURL.replace(/\/+$/, ''), anonymous };
}

export function upstreamModel(
  upstream: ReturnType<typeof resolveUpstream>,
  model: string,
  key: string | null,
  fetch: Fetcher,
) {
  const apiKey = key?.trim() ?? '';
  if (!apiKey && !upstream.anonymous) throw new Error('AI SDK upstream requires an API key');
  return routes[upstream.protocol].build(
    { baseURL: upstream.baseURL, apiKey, fetch, workspaceId: upstream.workspaceId },
    model,
  );
}
