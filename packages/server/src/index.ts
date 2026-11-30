import { randomUUID } from 'node:crypto';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';

import type { IMessage } from '@mi-gpt/chat';
import { MiGPT } from '@mi-gpt/next';

import { createConfig, kApiToken, kPort, missingEnv } from './config.js';

/** 轮询与音箱通道的实时状态，供 /health 报告 */
const state = {
  speaker: { ready: false, error: undefined as string | undefined },
  /** 配置不全时的缺失变量名；有值说明服务在线但还不能真正工作 */
  missing: [] as string[],
  startedAt: Date.now(),
  messagesHandled: 0,
};

function json(res: ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req: IncomingMessage, limit = 1024 * 64): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('请求体必须是 JSON 对象');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error('请求体不是合法 JSON');
  }
}

function authorized(req: IncomingMessage) {
  if (!kApiToken) return true;
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return token === kApiToken;
}

function userMessage(text: string): IMessage {
  return { id: randomUUID(), text, timestamp: Date.now(), sender: 'user' };
}

/** 配置不全时拒绝执行需要小米/模型通道的操作，并说明缺什么 */
function assertConfigured() {
  if (state.missing.length === 0) return;
  throw Object.assign(
    new Error(`配置不完整，缺少：${state.missing.join(', ')}（请在应用设置里补齐）`),
    {
      status: 503,
    },
  );
}

/**
 * 让音箱说话。
 *
 * 优先走 MiNA 的 text_to_speech（音箱原生 TTS）——不同型号的 MIoT 指令集差别很大：
 * xiaomi.wifispeaker.lx06 上 siid=5/aiid=3 返回 -704220025（指令不存在），
 * 而 MiNA 通道可用。MiNA 失败时才回落到 MIoT 播放指令。
 */
async function speak(text: string) {
  const viaMiNA = await MiGPT.speaker.play({ text }).catch(() => false);
  if (viaMiNA) return;

  const miot = MiGPT.MiOT;
  if (!miot)
    throw Object.assign(new Error('音箱通道尚未就绪（MiNA / MiOT 均未初始化）'), { status: 503 });
  const viaMIoT = await miot.doAction(5, 3, text).catch(() => false);
  if (!viaMIoT) {
    throw new Error('音箱播放失败：MiNA TTS 与 MIoT 播放指令都未成功');
  }
}

async function handler(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const path = url.pathname.replace(/\/+$/, '') || '/';

  // 探活不需要鉴权，其余接口都要
  if (path === '/health' || path === '/livez') {
    const configured = state.missing.length === 0;
    // start() 是常驻轮询循环，永远不会 resolve，所以这里直接看通道是否已初始化
    const speakerReady = !!(MiGPT.MiOT && MiGPT.MiNA);
    return json(res, 200, {
      ok: configured && speakerReady,
      configured,
      // 只返回变量名，不含任何值
      missingEnv: state.missing,
      uptimeSeconds: Math.round((Date.now() - state.startedAt) / 1000),
      speaker: { ready: speakerReady, error: state.speaker.error },
      messagesHandled: state.messagesHandled,
    });
  }

  if (!authorized(req)) {
    return json(res, 401, { ok: false, error: '未授权：请提供 Authorization: Bearer <API_TOKEN>' });
  }

  if (path === '/say') {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: '请使用 POST' });
    assertConfigured();
    const body = await readJson(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return json(res, 400, { ok: false, error: '缺少 text 字段' });
    await speak(text);
    return json(res, 200, { ok: true, spoke: text });
  }

  if (path === '/ask') {
    if (req.method !== 'POST') return json(res, 405, { ok: false, error: '请使用 POST' });
    assertConfigured();
    const body = await readJson(req);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return json(res, 400, { ok: false, error: '缺少 text 字段' });
    const shouldSpeak = body.speak !== false;

    const msg = userMessage(text);
    if (shouldSpeak) {
      // 抢占小爱原生播报，避免两路声音打架
      await MiGPT.speaker.abortXiaoAI().catch(() => false);
    }
    const { text: answer } = await MiGPT.askAI(msg);
    if (!answer) {
      return json(res, 502, { ok: false, error: '模型没有返回内容', question: text });
    }
    if (shouldSpeak) {
      await speak(answer);
    }
    state.messagesHandled += 1;
    return json(res, 200, { ok: true, question: text, answer, spoke: shouldSpeak });
  }

  return json(res, 404, {
    ok: false,
    error: '未知路径',
    endpoints: ['GET  /health', 'POST /say  {text}', 'POST /ask  {text, speak?}'],
  });
}

async function main() {
  const server = createServer((req, res) => {
    handler(req, res).catch((error) => {
      const message = (error as Error)?.message ?? String(error);
      const status = (error as { status?: number })?.status ?? 500;
      console.error(`❌ ${req.method} ${req.url} -> ${message}`);
      if (!res.headersSent) json(res, status, { ok: false, error: message });
      else res.end();
    });
  });

  // 先起 HTTP：即使凭据没配好，也能通过 /health 看到缺什么，而不是崩溃重启。
  server.listen(kPort, '0.0.0.0', () => {
    console.log(
      `🌐 HTTP API 已启动：0.0.0.0:${kPort}${kApiToken ? '（已启用令牌鉴权）' : '（无鉴权）'}`,
    );
  });

  state.missing = missingEnv();
  if (state.missing.length > 0) {
    console.warn(`⚠️ 配置不完整，缺少：${state.missing.join(', ')}`);
    console.warn('   /health 可查看缺失项；补齐环境变量后重启即可工作。');
    return;
  }

  let config: ReturnType<typeof createConfig>;
  try {
    config = createConfig();
  } catch (error) {
    const message = (error as Error).message;
    state.missing = ['<config>'];
    state.speaker = { ready: false, error: message };
    console.error(`❌ ${message}`);
    return;
  }

  // 轮询是死循环，不能 await；失败只影响音箱通道，HTTP 仍可报告状态
  MiGPT.start(config)
    .then(() => {
      state.speaker = { ready: true, error: undefined };
    })
    .catch((error) => {
      const message = (error as Error)?.message ?? String(error);
      state.speaker = { ready: false, error: message };
      console.error(`❌ MiGPT 轮询启动失败：${message}`);
    });

  console.log('✅ MiGPT 轮询线程已启动，正在连接小米服务…');

  const shutdown = () => {
    console.log('👋 收到退出信号，正在关闭…');
    server.close(() => process.exit(0));
    MiGPT.stop().finally(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main();
