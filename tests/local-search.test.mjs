import assert from 'node:assert/strict';
import test from 'node:test';

import * as OpenAIModule from '../packages/openai/dist/index.js';

const {
  searchWeb,
  searchExa,
  parseBingHtml,
  parseExaResponse,
  stripHtml,
  decodeHtmlEntities,
  injectSearchContext,
  OpenAI,
} = OpenAIModule;

const kFakeBingHtml = `
<html><body>
<li class="b_algo">
  <h2><a href="https://news.example/a">最新新闻：某地发布新政</a></h2>
  <p>这是第一条摘要，包含 &amp; 实体和 &ldquo;引号&rdquo;。</p>
</li>
<li class="b_algo">
  <h2><a href="https://weather.example/b">北京天气 &mdash; 未来一周</a></h2>
  <p>这是第二条摘要。</p>
</li>
<script>window.x = "<li class='b_algo'>不该出现</li>";</script>
</body></html>`;

test('parses search results and cleans HTML for speech', () => {
  const hits = parseBingHtml(kFakeBingHtml);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].title, '最新新闻：某地发布新政');
  assert.equal(hits[0].url, 'https://news.example/a');
  assert.equal(hits[0].snippet, '这是第一条摘要，包含 & 实体和 “引号”。');
  assert.equal(hits[1].title, '北京天气 — 未来一周');
});

test('decodes numeric and named HTML entities', () => {
  assert.equal(decodeHtmlEntities('a &#39;b&#39; &lt;c&gt; &unknown;'), "a 'b' <c> &unknown;");
  assert.equal(stripHtml('<b>加粗</b>\n\n文本'), '加粗 文本');
});

test('injects search results into the last user message without touching the original array', () => {
  const messages = [
    { role: 'system', content: '你是助手' },
    { role: 'user', content: '今天有什么新闻' },
  ];
  const hits = [{ title: '新闻标题', url: 'https://news.example/a', snippet: '新闻摘要' }];

  const injected = injectSearchContext(messages, hits);

  assert.equal(messages[1].content, '今天有什么新闻');
  assert.equal(injected.length, 2);
  assert.equal(injected[0].content, '你是助手');
  assert.match(injected[1].content, /^今天有什么新闻/);
  assert.match(injected[1].content, /新闻标题/);
  assert.match(injected[1].content, /新闻摘要/);
  assert.match(injected[1].content, /不要朗读网址/);
});

test('local provider injects fetched results before calling chat completions', async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = '';
  globalThis.fetch = async (url) => {
    requestedUrl = String(url);
    return new Response(kFakeBingHtml, { status: 200 });
  };

  const chatCalls = [];
  OpenAI.config = {
    model: 'test-model',
    webSearch: {
      enabled: true,
      strategy: 'hybrid',
      provider: 'local',
      fallbackNotice: '联网搜索暂时不可用，以下内容可能不是最新。',
    },
    extra: { requestOptions: {} },
  };
  OpenAI._client = {
    chat: {
      completions: {
        async create(params) {
          chatCalls.push(params);
          return { choices: [{ message: { content: '联网后的回答' } }] };
        },
      },
    },
  };

  try {
    const answer = await OpenAI.chat({
      requestId: 'local-1',
      createParams: { messages: [{ role: 'user', content: '今天有什么新闻' }], stream: false },
    });

    assert.equal(answer, '联网后的回答');
    assert.match(requestedUrl, /cn\.bing\.com\/search\?/);
    assert.match(decodeURIComponent(requestedUrl), /q=今天有什么新闻/);
    assert.equal(chatCalls.length, 1);
    assert.match(chatCalls[0].messages[0].content, /最新新闻：某地发布新政/);
    assert.doesNotMatch(chatCalls[0].messages[0].content, /联网搜索暂时不可用/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('falls back to a plain answer when the search page fails', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('blocked', { status: 503 });

  const chatCalls = [];
  OpenAI.config = {
    model: 'test-model',
    webSearch: {
      enabled: true,
      strategy: 'hybrid',
      provider: 'local',
      fallbackNotice: '联网搜索暂时不可用，以下内容可能不是最新。',
    },
    extra: { requestOptions: {} },
  };
  OpenAI._client = {
    chat: {
      completions: {
        async create(params) {
          chatCalls.push(params);
          return { choices: [{ message: { content: '普通回答' } }] };
        },
      },
    },
  };

  try {
    const answer = await OpenAI.chat({
      requestId: 'local-2',
      createParams: { messages: [{ role: 'user', content: '最新的新闻' }], stream: false },
    });

    assert.equal(answer, '联网搜索暂时不可用，以下内容可能不是最新。普通回答');
    assert.equal(chatCalls.length, 1);
    assert.equal(chatCalls[0].messages[0].content, '最新的新闻');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('searchWeb returns parsed hits from a live-shaped response', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(kFakeBingHtml, { status: 200 });
  try {
    const hits = await searchWeb('北京天气');
    assert.equal(hits.length, 2);
    assert.equal(hits[0].snippet.length <= 300, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('parses Exa results into the shared hit shape', () => {
  const hits = parseExaResponse(
    {
      results: [
        { title: '某公司发布新模型', url: 'https://a.example/1', text: '正文  片段\n\n内容' },
        { url: 'https://b.example/2', text: '没有标题时回落到 url' },
      ],
    },
    4,
    50,
  );
  assert.equal(hits.length, 2);
  assert.equal(hits[0].title, '某公司发布新模型');
  assert.equal(hits[0].url, 'https://a.example/1');
  assert.equal(hits[0].snippet, '正文 片段 内容');
  assert.equal(hits[1].title, 'https://b.example/2');
});

test('searchExa sends the api key and query, then parses the response', async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (url, init) => {
    request = { url: String(url), init };
    return new Response(
      JSON.stringify({
        results: [{ title: '结果一', url: 'https://a.example', text: '摘要一' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  try {
    const hits = await searchExa('今天有什么新闻', { apiKey: 'exa-test-key' });
    assert.equal(hits.length, 1);
    assert.equal(request.url, 'https://api.exa.ai/search');
    assert.equal(request.init.headers['x-api-key'], 'exa-test-key');
    assert.equal(JSON.parse(request.init.body).query, '今天有什么新闻');
    assert.equal(JSON.parse(request.init.body).numResults, 4);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('searchExa refuses to run without an api key', async () => {
  await assert.rejects(() => searchExa('测试', { apiKey: '' }), /EXA_API_KEY/);
});

test('exa provider injects fetched results and labels the log source', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        results: [{ title: 'Exa 结果', url: 'https://a.example', text: 'Exa 的正文摘要' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );

  const chatCalls = [];
  OpenAI.config = {
    model: 'test-model',
    webSearch: {
      enabled: true,
      strategy: 'hybrid',
      provider: 'exa',
      exa: { apiKey: 'exa-test-key' },
      fallbackNotice: '联网搜索暂时不可用，以下内容可能不是最新。',
    },
    extra: { requestOptions: {} },
  };
  OpenAI._client = {
    chat: {
      completions: {
        async create(params) {
          chatCalls.push(params);
          return { choices: [{ message: { content: '基于 Exa 的回答' } }] };
        },
      },
    },
  };

  try {
    const answer = await OpenAI.chat({
      requestId: 'exa-1',
      createParams: { messages: [{ role: 'user', content: '最新的 AI 新闻' }], stream: false },
    });
    assert.equal(answer, '基于 Exa 的回答');
    assert.equal(chatCalls.length, 1);
    assert.match(chatCalls[0].messages[0].content, /Exa 结果/);
    assert.match(chatCalls[0].messages[0].content, /Exa 的正文摘要/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
