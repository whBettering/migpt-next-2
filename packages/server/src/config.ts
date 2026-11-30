import type { MiGPTConfig } from '@mi-gpt/next';

/**
 * 判断小爱这次的回答是不是「答不上来」的兜底话术。
 *
 * 命中说明小爱没答上，应该交给外接大模型接管；没命中说明小爱自己能答，
 * 保留原生回答，不打断、不浪费模型调用。
 */
export function isXiaoAIAnswerFailure(text: string) {
  return /(?:我(?:还|暂时|暂不|也)?(?:不知道|不知道咋说|不太清楚|不支持|不会|回答不上)|不太清楚|无法(?:回答|理解|获取|处理)|没法回答|回答不了|没听懂|不明白.{0,8}(?:说|意思)|换个问题|我还在学习|(?:你|我).{0,4}(?:问住|难住)了|被难住了(?:诶|呢|呀|哦)?|暂不支持(?:该|此)?功能|不知道咋说|还.{0,4}(?:支持.{0,6}功能|学习)|不如换.{0,6}(?:方式|问题|说)|超出.{0,6}(?:能力|范围)|(?:没有|无法)找到.{0,8}(?:答案|结果|内容)|(?:暂时|还)回答不)/i.test(
    text,
  );
}

function env(name: string) {
  const v = process.env[name];
  return v?.trim() ? v.trim() : undefined;
}

function envBool(name: string, fallback: boolean) {
  const v = env(name);
  if (v === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

/**
 * 决定联网搜索走哪条后端。
 *
 * 显式设置 `WEB_SEARCH_PROVIDER` 时以它为准（exa / local / responses）；
 * 未设置时：配了 `EXA_API_KEY` 就用 exa，否则回落到 local（抓必应页面）。
 */
function resolveSearchProvider(): 'exa' | 'local' | 'responses' {
  const explicit = env('WEB_SEARCH_PROVIDER')?.toLowerCase();
  if (explicit === 'exa' || explicit === 'local' || explicit === 'responses') {
    return explicit;
  }
  return env('EXA_API_KEY') ? 'exa' : 'local';
}

export const kPort = Number(env('PORT') ?? 3000);
export const kApiToken = env('API_TOKEN');

/**
 * 列出当前缺失的必需环境变量名（只返回变量名，不含任何值）。
 *
 * 让服务在凭据未配置时照常启动并对外报告缺什么，而不是崩溃重启。
 */
export function missingEnv(): string[] {
  const missing: string[] = [];
  const passToken = env('MI_PASS_TOKEN');

  if (!passToken) {
    if (!env('MI_USER_ID')) missing.push('MI_USER_ID');
    if (!env('MI_PASSWORD')) missing.push('MI_PASSWORD');
  }
  if (!env('MI_DID')) missing.push('MI_DID');
  if (!env('OPENAI_BASE_URL')) missing.push('OPENAI_BASE_URL');
  if (!env('OPENAI_API_KEY')) missing.push('OPENAI_API_KEY');
  if (!env('OPENAI_MODEL')) missing.push('OPENAI_MODEL');

  return missing;
}

/**
 * 从环境变量组装 MiGPT 配置。
 *
 * 账号和密钥都来自环境变量（由部署平台注入），镜像里不含任何凭据。
 */
export function createConfig(): MiGPTConfig {
  const passToken = env('MI_PASS_TOKEN');
  const userId = env('MI_USER_ID');
  const password = env('MI_PASSWORD');

  if (!passToken && !(userId && password)) {
    throw new Error('缺少小米账号配置：请设置 MI_USER_ID + MI_PASSWORD，或 MI_PASS_TOKEN');
  }

  const did = env('MI_DID');
  if (!did) {
    throw new Error('缺少音箱名称：请设置 MI_DID（米家里显示的名字）');
  }

  const apiKey = env('OPENAI_API_KEY');
  const baseURL = env('OPENAI_BASE_URL');
  const model = env('OPENAI_MODEL');
  if (!apiKey || !baseURL || !model) {
    throw new Error('缺少模型配置：请设置 OPENAI_BASE_URL、OPENAI_API_KEY、OPENAI_MODEL');
  }

  return {
    debug: envBool('DEBUG', false),
    speaker: {
      did,
      userId,
      password,
      passToken,
      heartbeat: 500,
    },
    openai: {
      baseURL,
      apiKey,
      model,
      // 云端直连，默认不走代理；需要时设 HTTP_PROXY 并把此项设为 true
      enableProxy: envBool('OPENAI_ENABLE_PROXY', false),
      webSearch: {
        enabled: envBool('WEB_SEARCH_ENABLED', false),
        strategy: 'hybrid',
        // 联网方式：exa（Exa 搜索 API，最稳）/ local（抓必应页面）/ responses（服务商自带）。
        // 默认 local；配置了 EXA_API_KEY 就自动优先用 exa。
        provider: resolveSearchProvider(),
        exa: {
          apiKey: env('EXA_API_KEY') ?? '',
          endpoint: env('EXA_ENDPOINT') ?? 'https://api.exa.ai/search',
          limit: Number(env('EXA_LIMIT') ?? 4),
          timeout: Number(env('EXA_TIMEOUT_MS') ?? 10000),
          maxSnippetLength: Number(env('EXA_MAX_CHARS') ?? 600),
        },
        localSearch: {
          endpoint: env('WEB_SEARCH_ENDPOINT') ?? 'https://cn.bing.com/search',
          limit: Number(env('WEB_SEARCH_LIMIT') ?? 5),
          timeout: Number(env('WEB_SEARCH_TIMEOUT_MS') ?? 8000),
        },
        fallbackNotice: '联网搜索暂时不可用，以下内容可能不是最新。',
      },
      extra: {
        requestOptions: {
          timeout: Number(env('OPENAI_TIMEOUT_MS') ?? 60000),
        },
      },
    },
    prompt: {
      system: '你是一个智能助手，请用简洁的语言回答用户的问题，每次回答控制在150字以内。',
    },
    context: {
      historyMaxLength: 10,
    },
    stream: {
      maxReplyLength: 100,
    },
    callAIKeywords: [''],
    async onMessage(engine, msg) {
      const xiaoAIAnswer =
        typeof msg.metadata?.xiaoAIAnswer === 'string' ? msg.metadata.xiaoAIAnswer.trim() : '';
      if (xiaoAIAnswer && !isXiaoAIAnswerFailure(xiaoAIAnswer)) {
        console.log(`🔈 保留小爱原生回答：${xiaoAIAnswer}`);
        return { handled: true };
      }
      if (xiaoAIAnswer) {
        console.log(`🤖 小爱无法回答，切换外接 LLM：${xiaoAIAnswer}`);
      }

      const stopped = await engine.speaker.abortXiaoAI();
      if (!stopped) {
        console.warn('⚠️ 未能确认已停止小爱原生播报，继续切换外接 LLM');
      }

      // 优先走 MiNA TTS：不同型号的 MIoT 指令集不同，
      // xiaomi.wifispeaker.lx06 上 doAction(5, 3) 会返回 -704220025（指令不存在）。
      const say = async (text: string) => {
        if (await engine.speaker.play({ text })) return true;
        try {
          return await engine.MiOT.doAction(5, 3, text);
        } catch {
          return false;
        }
      };

      await say('正在思考中');

      // MiJiaEngine.askAI 本身就是非流式（内部走 ChatBot.chat），不接受 stream 参数
      const { text } = await engine.askAI(msg);
      if (text) {
        console.log(`🔊 ${text}`);
        await say(text);
      }

      // 阻止引擎再走默认的 MiNA TTS 链路。
      return { handled: true };
    },
  };
}
