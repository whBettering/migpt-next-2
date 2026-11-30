/**
 * 联网搜索（不依赖服务商的 Responses API）。
 *
 * 三种后端，通过 `webSearch.provider` 选择：
 * - `exa`：调 Exa 搜索 API，返回标题 + 正文片段。最稳，需要 EXA_API_KEY。
 * - `local`：抓必应搜索结果页并解析 HTML。零成本，但依赖页面结构。
 * - `responses`：交给服务商的 Responses API + `web_search` 工具（需服务商支持）。
 *
 * 前两种都是「先拿到资料，再把资料注入提示词」，因此任何只兼容 chat.completions
 * 的模型（DeepSeek、豆包、GLM、中转站等）都能联网。
 */

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export interface LocalSearchConfig {
  /** 搜索页地址，默认必应中国站（国内可直连） */
  endpoint: string;
  /** 最多取几条结果 */
  limit: number;
  /** 单次请求超时（毫秒） */
  timeout: number;
  /** 每条摘要的最大字符数，避免 prompt 过长 */
  maxSnippetLength: number;
  /** 请求头 User-Agent */
  userAgent: string;
}

export const kDefaultLocalSearchConfig: LocalSearchConfig = {
  endpoint: 'https://cn.bing.com/search',
  limit: 5,
  timeout: 8000,
  maxSnippetLength: 300,
  userAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
};

export interface ExaSearchConfig {
  /** Exa API Key，见 https://dashboard.exa.ai/api-keys */
  apiKey: string;
  /** Exa 搜索接口地址 */
  endpoint: string;
  /** 最多取几条结果 */
  limit: number;
  /** 单次请求超时（毫秒） */
  timeout: number;
  /** 每条正文的最大字符数，避免 prompt 过长 */
  maxSnippetLength: number;
}

export const kDefaultExaSearchConfig: ExaSearchConfig = {
  apiKey: '',
  endpoint: 'https://api.exa.ai/search',
  limit: 4,
  timeout: 10000,
  maxSnippetLength: 600,
};

const kEntityMap: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  middot: '·',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
};

/** 解码 HTML 实体（含数字实体），供搜索结果参与提示词前清洗 */
export function decodeHtmlEntities(text: string) {
  return String(text)
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#[xX]([0-9a-fA-F]+);/g, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/&([a-zA-Z]+);/g, (match, name) => kEntityMap[name] ?? match);
}

/** 去掉标签、脚本和多余空白，只留可读文本 */
export function stripHtml(html: string) {
  return decodeHtmlEntities(
    String(html)
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/** 超时信号：优先 AbortSignal.timeout（Node 17.3+），老版本回落到 AbortController */
function timeoutSignal(ms: number): AbortSignal {
  const timeout = (AbortSignal as any)?.timeout;
  if (typeof timeout === 'function') return timeout.call(AbortSignal, ms);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  if (typeof (timer as any)?.unref === 'function') (timer as any).unref();
  return controller.signal;
}

/**
 * 解析必应搜索结果页。
 *
 * 只依赖 `b_algo` 这个稳定的结果条目 class，取标题、链接和首段摘要；
 * 页面改版导致解析为空时返回空数组，由调用方降级到普通回答。
 */
export function parseBingHtml(html: string, limit = kDefaultLocalSearchConfig.limit): SearchHit[] {
  const hits: SearchHit[] = [];
  const blocks = String(html)
    .split(/class="b_algo"/)
    .slice(1);

  for (const block of blocks) {
    const heading = block.match(/<h2[^>]*>([\s\S]*?)<\/h2>/i);
    if (!heading?.[1]) continue;

    const title = stripHtml(heading[1]);
    const url = heading[1].match(/href="(https?:\/\/[^"]+)"/i)?.[1] ?? '';
    const paragraph = block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    const snippet = paragraph?.[1] ? stripHtml(paragraph[1]) : '';

    if (!title) continue;
    hits.push({ title, url, snippet });
    if (hits.length >= limit) break;
  }

  return hits;
}

/** 抓一次必应搜索结果；失败或解析为空时抛错，由调用方降级 */
export async function searchWeb(
  query: string,
  options?: Partial<LocalSearchConfig>,
): Promise<SearchHit[]> {
  const config = { ...kDefaultLocalSearchConfig, ...options };
  const text = String(query ?? '').trim();
  if (!text) return [];

  if (typeof fetch !== 'function') {
    throw new Error('当前 Node 运行时不支持 fetch，无法自建联网搜索（需要 Node 18+）');
  }

  const url = new URL(config.endpoint);
  url.searchParams.set('q', text);
  url.searchParams.set('setlang', 'zh-cn');
  url.searchParams.set('mkt', 'zh-CN');

  const response = await fetch(url, {
    headers: {
      'user-agent': config.userAgent,
      'accept-language': 'zh-CN,zh;q=0.9',
      accept: 'text/html,application/xhtml+xml',
    },
    signal: timeoutSignal(config.timeout),
  });

  if (!response.ok) {
    throw new Error(`搜索接口返回 ${response.status}`);
  }

  const hits = parseBingHtml(await response.text(), config.limit);
  return hits.map((hit) => ({
    ...hit,
    snippet: hit.snippet.slice(0, config.maxSnippetLength),
  }));
}

/** 把 Exa 的响应规整成统一的 SearchHit */
export function parseExaResponse(
  payload: any,
  limit = kDefaultExaSearchConfig.limit,
  maxSnippetLength = kDefaultExaSearchConfig.maxSnippetLength,
): SearchHit[] {
  const results = Array.isArray(payload?.results) ? payload.results : [];
  const hits: SearchHit[] = [];

  for (const item of results) {
    const title = String(item?.title ?? item?.url ?? '').trim();
    if (!title) continue;
    const url = typeof item?.url === 'string' ? item.url : '';
    const raw = typeof item?.text === 'string' ? item.text : '';
    hits.push({
      title,
      url,
      snippet: raw.replace(/\s+/g, ' ').trim().slice(0, maxSnippetLength),
    });
    if (hits.length >= limit) break;
  }

  return hits;
}

/**
 * 调 Exa 的搜索接口。
 *
 * Exa 自带正文抽取，一次请求就能拿到标题、链接和正文片段，不用自己解析 HTML，
 * 比抓搜索页稳定得多。
 */
export async function searchExa(
  query: string,
  options?: Partial<ExaSearchConfig>,
): Promise<SearchHit[]> {
  const config = { ...kDefaultExaSearchConfig, ...options };
  const text = String(query ?? '').trim();
  if (!text) return [];
  if (!config.apiKey) {
    throw new Error('未配置 EXA_API_KEY，无法使用 Exa 搜索');
  }
  if (typeof fetch !== 'function') {
    throw new Error('当前 Node 运行时不支持 fetch（需要 Node 18+）');
  }

  const response = await fetch(config.endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': config.apiKey,
    },
    body: JSON.stringify({
      query: text,
      type: 'auto',
      numResults: config.limit,
      contents: { text: { maxCharacters: config.maxSnippetLength } },
    }),
    signal: timeoutSignal(config.timeout),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Exa 接口返回 ${response.status}${detail ? `：${detail.slice(0, 200)}` : ''}`);
  }

  return parseExaResponse(await response.json(), config.limit, config.maxSnippetLength);
}

/** 取最后一条用户消息的文本，作为搜索关键词 */
export function latestUserText(messages: any[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.role === 'user' && typeof message?.content === 'string') {
      const text = message.content.trim();
      if (text) return text;
    }
  }
  return '';
}

/** 把搜索结果拼成一段可注入的参考资料文本 */
export function formatSearchContext(hits: SearchHit[]) {
  const reference = hits
    .map((hit, index) => {
      const lines = [`[${index + 1}] ${hit.title}`];
      if (hit.snippet) lines.push(hit.snippet);
      if (hit.url) lines.push(`来源：${hit.url}`);
      return lines.join('\n');
    })
    .join('\n\n');

  return [
    '以下是我刚从互联网检索到的参考资料（可能包含最新的时效信息）：',
    '',
    reference,
    '',
    '请优先依据这些资料回答，用简洁口语化的中文作答，不要朗读网址或链接。',
    '如果资料和问题无关，就按常识回答，并说明没有查到相关信息。',
  ].join('\n');
}

/**
 * 把搜索结果拼进最后一条用户消息。
 *
 * 不新增 system 消息（部分服务商只允许 system 出现在开头），也不改动原始数组：
 * 返回的是新数组，原消息对象不被修改。
 */
export function injectSearchContext(messages: any[], hits: SearchHit[]) {
  const block = formatSearchContext(hits);
  const updated = messages.map((message) => ({ ...message }));

  let lastUserIndex = -1;
  for (let index = updated.length - 1; index >= 0; index--) {
    if (updated[index]?.role === 'user') {
      lastUserIndex = index;
      break;
    }
  }

  if (lastUserIndex < 0) {
    updated.push({ role: 'user', content: block });
    return updated;
  }

  const current = updated[lastUserIndex];
  const original = typeof current?.content === 'string' ? current.content : '';
  updated[lastUserIndex] = {
    ...current,
    content: original ? `${original}\n\n${block}` : block,
  };
  return updated;
}
