/**
 * dsh-deepseek-tools —— DeepSeek 全家桶六件套（独立 DSH 插件）
 *
 * 六个工具（**注册在插件全局层 ⇒ 所有会话都能用**，不限 QQ）：
 *   ds_search        联网搜索 / 深度思考搜索 / 按图问答（服务端工具）
 *   ds_image_search  DeepSeek Search API 图片搜索（以文搜图 / 以图搜图 / 区域裁剪，返回 7 天直连外链与摘要）
 *   ds_readurl       读网页并作答（一次最多 10 个链接）
 *   ds_ocr           识别 PDF / Word / PPT / 图片里的文字
 *   ds_asr           音频转文字（16bit PCM WAV / Ogg Opus）
 *   ds_tts           文字转语音（返回音频文件路径）
 *
 * 配置：cordis config 或【设置页】的 "deepseek-tools" 命名空间（改完即时生效）。
 * 没配 API Key 时工具仍然存在，调用会返回一句友好提示（不会报 unknown tool）。
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import type { Context } from '@deepseek-ai/cordis';
import {
  DsError,
  asrFile,
  imageSearch,
  ocrFile,
  readUrls,
  ttsText,
  webSearch,
  type DsCfg,
  type ImageSearchResponse,
} from './api.js';
import { EditableConfigSchema, type EditableConfig } from './config.js';

export const name = 'deepseek-tools';
/**
 * ⚠️ 必须声明 `tools` —— Cordis 的 ctx 是**受限访问**的：
 * 没在 inject 里声明就直接读 `ctx.tools` 会抛
 * `cannot get property "tools" without inject`，整个 apply 直接失败（插件静默不激活）。
 * settings 不走这里：它用的是 `ctx.inject(['settings'], cb)` 动态注入。
 */
export const inject = ['tools'];
export const Config = EditableConfigSchema;

/** 插件日志接口（宿主 Logger 的最小子集，避免硬依赖类型） */
interface LoggerLike {
  info?: (m: string) => void;
  warn?: (m: string) => void;
  debug?: (m: string) => void;
}

const ND = 'deepseek-tools';

/** 把「设置页 live 值 + cordis config」合成一次调用用的配置 */
function toCfg(live: EditableConfig): DsCfg {
  let apiKey = String(live.apiKey ?? '').trim();
  if (apiKey === '__FROM_ENV__') {
    apiKey = String(process.env.DEEPSEEK_API_KEY ?? '').trim();
  }
  return {
    apiKey,
    baseUrl: String(live.baseUrl ?? '').trim() || 'https://api.deepseek.com',
    model: String(live.model ?? '').trim() || 'deepseek-flash',
    timeoutMs: Number.isFinite(live.timeoutMs) && (live.timeoutMs as number) > 0 ? Number(live.timeoutMs) : 180_000,
    ...(live.ocrPurpose ? { ocrPurpose: live.ocrPurpose } : {}),
    ...(live.ttsVoice ? { ttsVoice: live.ttsVoice } : {}),
    ...(live.ttsFormat ? { ttsFormat: live.ttsFormat } : {}),
  };
}

/** 没配 Key 时统一返回这句（工具仍然可见，只是调用会说清楚缺什么） */
function noKey(): { ok: false; text: string } {
  return {
    ok: false as const,
    text: `还没配 DeepSeek API Key：请到【设置 → ${ND}】里填一个 sk- 开头的 Key（或装插件时在 cordis.patch.yml 里配 apiKey）。`,
  };
}

/** 把异常转成人话（区分"没 Key / HTTP 错误 / 网络错误"，按官方状态码补重试建议） */
function errText(err: unknown): string {
  if (err instanceof DsError) {
    if (!err.status) return `调用失败：${err.message}`;
    const hint = err.status === 402
      ? '（账号余额不足，请充值后再试）'
      : (err.status === 408 || err.status === 429 || err.status >= 500)
        ? '（临时错误/限流/预处理繁忙，等待后可重试）'
        : (err.status === 400 && /Content Exists Risk/i.test(err.body))
          ? '（输入或查询图片未通过内容审核）'
          : '';
    return `调用失败（HTTP ${err.status}）${hint}：${err.body || err.message}`;
  }
  return `调用失败：${err instanceof Error ? err.message : String(err)}`;
}

function formatImageSearchText(r: ImageSearchResponse): string {
  if (!r.results.length) {
    return `图片搜索完成（${r.type}）：未找到匹配结果（本次不计费）。`;
  }
  const head = `图片搜索结果（${r.type}，共 ${r.results.length} 条；image.url / thumbnail_url 为 7 天有效免鉴权临时外链，请原样使用勿修改）：`;
  const blocks = r.results.map((item, idx) => {
    const meta = [
      `评分 ${item.rerank_score.toFixed(2)}`,
      item.authority >= 0 ? `权威度 ${item.authority}` : '',
      item.site_name || '',
      item.date || '',
    ].filter(Boolean).join(' | ');
    const lines = [
      `${idx + 1}. ${item.title || '(无标题)'}${meta ? ` [${meta}]` : ''}`,
      item.url ? `   来源页: ${item.url}` : '',
      item.image.url ? `   原图外链(7天): ${item.image.url}` : '',
      item.image.thumbnail_url ? `   缩略图外链(7天): ${item.image.thumbnail_url}` : '',
      item.image.originurl && item.image.originurl !== item.image.url ? `   原始图源: ${item.image.originurl}` : '',
      item.image.image_alt ? `   图片描述: ${item.image.image_alt}` : '',
      (item.summary || item.snippet) ? `   摘要: ${item.summary || item.snippet}` : '',
    ].filter(Boolean);
    if (item.content.length) {
      const segs = item.content.slice(0, 12).map((c) =>
        c.type === 'text' ? c.text : `[图: ${c.img_alt || 'image'}](${c.img_url})`,
      );
      const joined = segs.join('\n').slice(0, 1500);
      lines.push(`   图文正文:\n${joined}${item.content.length > 12 ? '\n   ...(已截断)' : ''}`);
    }
    return lines.join('\n');
  });
  return `${head}\n\n${blocks.join('\n\n')}`;
}

/**
 * 注册设置页。
 *
 * 与 dsh-qqbot 同款做法：优先新版 `ctx.inject(['settings'])` + `installSection`，
 * legacy 包在时兜底；都不可用则静默跳过（插件照常工作，只是没有设置页）。
 */
function installSettings(ctx: Context, live: EditableConfig, logger?: LoggerLike): void {
  // ⚠️ 关键：entry 必须带上**全部字段的当前值**。
  //   否则设置服务把 schema 默认值当成"用户值"回灌，首次同步就会把真实配置掀掉
  //   （例：apiKey 被空字符串覆盖）。
  const entry: EditableConfig = {
    apiKey: live.apiKey ?? '',
    baseUrl: live.baseUrl ?? 'https://api.deepseek.com',
    model: live.model ?? 'deepseek-flash',
    timeoutMs: live.timeoutMs ?? 180_000,
    ocrPurpose: live.ocrPurpose ?? 'text_recognition',
    ttsVoice: live.ttsVoice ?? 'stella',
    ttsFormat: live.ttsFormat ?? 'wav',
  };
  let source: () => EditableConfig = () => entry;

  const sync = (): void => {
    try {
      const next = source();
      if (!next) return;
      if (typeof next.apiKey === 'string') live.apiKey = next.apiKey;
      if (typeof next.baseUrl === 'string') live.baseUrl = next.baseUrl;
      if (typeof next.model === 'string') live.model = next.model;
      if (typeof next.timeoutMs === 'number') live.timeoutMs = next.timeoutMs;
      if (next.ocrPurpose === 'text_recognition' || next.ocrPurpose === 'rich_layout_recognition') live.ocrPurpose = next.ocrPurpose;
      if (typeof next.ttsVoice === 'string') live.ttsVoice = next.ttsVoice;
      if (next.ttsFormat === 'wav' || next.ttsFormat === 'pcm') live.ttsFormat = next.ttsFormat;
    } catch {
      /* 同步失败不影响工具运行 */
    }
  };
  const hooks = {
    setSource: (s: () => EditableConfig): void => {
      source = s;
      sync();
    },
    onChange: (): void => sync(),
  };

  const tryInstall = (svc: unknown): boolean => {
    try {
      const s = svc as { installSection?: (c: unknown, ns: string, schema: unknown, entry: unknown, hooks: unknown) => unknown };
      if (!s || typeof s.installSection !== 'function') return false;
      s.installSection(ctx, ND, EditableConfigSchema, entry, hooks);
      logger?.info?.(`[${ND}] 设置页已注册（命名空间 ${ND}）`);
      return true;
    } catch (err) {
      logger?.warn?.(`[${ND}] 设置页注册失败: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  };

  // 新版：声明式注入 settings 服务
  try {
    const injectable = ctx as unknown as { inject?: (deps: string[], cb: (c: { settings?: unknown }) => void) => unknown };
    if (typeof injectable.inject === 'function') {
      injectable.inject(['settings'], (settingsCtx) => {
        if (!tryInstall(settingsCtx?.settings)) {
          logger?.debug?.(`[${ND}] settings 服务不可用 —— 只能通过 cordis 配置改参数`);
        }
      });
      return;
    }
  } catch {
    /* 落到下面的老路径 */
  }

  // 老版：直接从 ctx 上找
  try {
    const legacy = (ctx as unknown as { get?: (k: string) => unknown }).get?.('settings');
    tryInstall(legacy);
  } catch {
    /* ignore */
  }
}

/** 插件入口 */
export function apply(ctx: Context, config?: EditableConfig): void {
  const logger = (ctx as unknown as { logger?: LoggerLike }).logger;
  // ★★ 关键：**不要拷贝 config** ——
  //   Config 里每个字段都标了 `.volatile()`，这类字段在运行时是"实时值"（有 .get()）。
  //   插件页保存后，.get() 立刻返回新值；如果 apply 时拷贝成普通对象，改动就永远不生效。
  const raw = (config ?? {}) as Record<string, unknown>;

  /** volatile 字段用 .get() 现读；普通字段（yml 直填）就是普通值 —— 两种都兼容 */
  const val = <T,>(field: unknown, fallback: T): T => {
    try {
      const g = (field as { get?: () => unknown } | undefined)?.get;
      if (typeof g === 'function') {
        const v = g.call(field);
        return (v === undefined ? fallback : v) as T;
      }
    } catch { /* ignore */ }
    return (field === undefined ? fallback : field) as T;
  };

  /** 每次调用都现读一遍 ⇒ 插件页里改完立刻生效，不用重启 */
  const liveCfg = (): EditableConfig => ({
    apiKey: String(val(raw.apiKey, '') ?? ''),
    baseUrl: String(val(raw.baseUrl, 'https://api.deepseek.com') ?? ''),
    model: String(val(raw.model, 'deepseek-flash') ?? ''),
    timeoutMs: Number(val(raw.timeoutMs, 180000)),
    ocrPurpose: val(raw.ocrPurpose, 'text_recognition' as EditableConfig['ocrPurpose']),
    ttsVoice: String(val(raw.ttsVoice, 'stella') ?? ''),
    ttsFormat: val(raw.ttsFormat, 'wav' as EditableConfig['ttsFormat']),
  });
  installSettings(ctx, liveCfg(), logger);   // 只为给 entry 一个初始快照

  const toolsReg = (ctx as unknown as { tools?: { register?: (t: unknown) => unknown } }).tools;
  if (!toolsReg || typeof toolsReg.register !== 'function') {
    logger?.warn?.(`[${ND}] 拿不到 ctx.tools.register —— 工具没注册（宿主版本可能太老）`);
    return;
  }

  // ── 1) 联网搜索 ────────────────────────────────────────────
  const dsSearch = defineTool({
    name: 'ds_search',
    description:
      'DeepSeek 官方联网搜索：可开深度思考（多步搜索+开页+页内查找），也支持传本地图片做按图搜索。'
      + '返回带引用的答案。',
    parameters: {
      query: { type: 'string', required: true, description: '要查的问题，自然语言即可' },
      thinking: { type: 'boolean', description: '是否开深度思考搜索（慢但更准），默认 false' },
      images: { type: 'string', description: '本地图片路径，逗号分隔（用于按图搜索）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; text: string }) => [{ type: 'text' as const, text: v.text }],
    },
    async execute(args: { query: string; thinking?: boolean; images?: string }) {
      const cfg = toCfg(liveCfg());
      if (!cfg.apiKey) return noKey();
      try {
        const imagePaths = String(args.images ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        const r = await webSearch({
          cfg,
          query: String(args.query ?? ''),
          thinking: args.thinking === true,
          imagePaths,
        });
        const cites = r.citations.length
          ? '\n\n引用来源：\n' + r.citations.map((c, i) => `${i + 1}. ${c.title || '(无标题)'} — ${c.url}`).join('\n')
          : '';
        return { ok: true, text: (r.text || '(没有返回内容)') + cites };
      } catch (err) {
        return { ok: false, text: errText(err) };
      }
    },
  });

  // ── 1b) 图片搜索（Search API /v1/tools/search）──────────────
  const dsImageSearch = defineTool({
    name: 'ds_image_search',
    description:
      'DeepSeek 官方 Search API 图片搜索（POST /v1/tools/search）：支持以文搜图（仅传 query）和以图搜图'
      + '（传 imagePath 本地路径或 imageUrl，支持可选 query 辅助检索与 region 相对坐标 [0,1] 裁剪搜索）。'
      + '返回匹配图片（含 7 天免鉴权直连外链 image.url / thumbnail_url）、评分、来源网页链接与摘要，可选返回图文正文。',
    parameters: {
      query: { type: 'string', description: '搜索词（以文搜图必填；以图搜图可选辅助检索文本，1～10000 字符）' },
      imagePath: { type: 'string', description: '以图搜图：本机图片绝对路径（JPEG/PNG/GIF/WebP，≤32MiB，与 imageUrl 互斥）' },
      imageUrl: { type: 'string', description: '以图搜图：图片 HTTP/HTTPS URL（≤8192 字符且不含账密，与 imagePath 互斥）' },
      region: {
        type: 'string',
        description: '以图搜图可选区域裁剪，相对坐标 [0,1]：支持 JSON（{"x_min":0.15,"y_min":0.1,"x_max":0.85,"y_max":0.9}）或简写 "0.15,0.1,0.85,0.9"',
      },
      count: { type: 'number', description: '返回条数，1～50，默认 10' },
      oriQuestion: { type: 'string', description: '触发搜索的用户原始问题（可选，有助于理解搜索意图）' },
      localization: { type: 'string', description: '可选 IP 地址，用于优先返回本地化搜索结果' },
      needContent: { type: 'boolean', description: '是否返回来源页图文交织正文，默认 false' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; text: string }) => [{ type: 'text' as const, text: v.text }],
    },
    async execute(
      args: {
        query?: string;
        imagePath?: string;
        imageUrl?: string;
        region?: string;
        count?: number;
        oriQuestion?: string;
        localization?: string;
        needContent?: boolean;
      },
      exec?: { signal?: AbortSignal },
    ) {
      const cfg = toCfg(liveCfg());
      if (!cfg.apiKey) return noKey();
      try {
        const r = await imageSearch({
          cfg,
          query: args.query,
          imagePath: args.imagePath,
          imageUrl: args.imageUrl,
          region: args.region,
          count: args.count,
          oriQuestion: args.oriQuestion,
          localization: args.localization,
          needContent: args.needContent === true,
          signal: exec?.signal,
        });
        return { ok: true, text: formatImageSearchText(r) };
      } catch (err) {
        return { ok: false, text: errText(err) };
      }
    },
  });

  // ── 2) 读链接 ──────────────────────────────────────────────
  const dsReadUrl = defineTool({
    name: 'ds_readurl',
    description: 'DeepSeek 官方读链接能力：把网页内容读进来再作答，一次最多 10 个链接。',
    parameters: {
      urls: { type: 'string', required: true, description: '要读的链接，多个用逗号或换行分隔（最多 10 个）' },
      question: { type: 'string', description: '想问什么；不给就总结要点' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; text: string }) => [{ type: 'text' as const, text: v.text }],
    },
    async execute(args: { urls: string; question?: string }) {
      const cfg = toCfg(liveCfg());
      if (!cfg.apiKey) return noKey();
      try {
        const urls = String(args.urls ?? '')
          .split(/[,\n]/)
          .map((s) => s.trim())
          .filter(Boolean);
        const r = await readUrls({ cfg, urls, question: args.question });
        const pages = r.pages.length
          ? '\n\n读到的页面：\n' + r.pages.map((p, i) => `${i + 1}. ${p.title || '(无标题)'} — ${p.url}${p.status ? `（${p.status}）` : ''}`).join('\n')
          : '';
        return { ok: true, text: (r.text || '(没有返回内容)') + pages };
      } catch (err) {
        return { ok: false, text: errText(err) };
      }
    },
  });

  // ── 3) OCR ─────────────────────────────────────────────────
  const dsOcr = defineTool({
    name: 'ds_ocr',
    description: 'DeepSeek 官方 OCR：识别 PDF / Word / PPT / 图片里的文字，按页返回。',
    parameters: {
      path: { type: 'string', required: true, description: '本机文件绝对路径（PDF/DOC/DOCX/PPT/PPTX/PNG/JPG/WebP/GIF/BMP/TIFF）' },
      purpose: {
        type: 'string',
        description: 'text_recognition（默认，纯文字）/ rich_layout_recognition（带版面结构）',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; text: string }) => [{ type: 'text' as const, text: v.text }],
    },
    async execute(args: { path: string; purpose?: string }) {
      const cfg = toCfg(liveCfg());
      if (!cfg.apiKey) return noKey();
      try {
        const purpose = args.purpose === 'rich_layout_recognition' ? 'rich_layout_recognition' : undefined;
        const r = await ocrFile({ cfg, filePath: String(args.path ?? ''), ...(purpose ? { purpose } : {}) });
        const head = `共 ${r.pageCount} 页（${r.purpose ?? 'text_recognition'}）`;
        const body = r.pages
          .map((p) => `— 第 ${p.index + 1} 页${p.truncated ? '（超长已截断）' : ''} —\n${p.text}`)
          .join('\n\n');
        return { ok: true, text: `${head}\n\n${body}` };
      } catch (err) {
        return { ok: false, text: errText(err) };
      }
    },
  });

  // ── 4) ASR ─────────────────────────────────────────────────
  const dsAsr = defineTool({
    name: 'ds_asr',
    description: 'DeepSeek 官方语音转文字。只吃 16bit PCM WAV 或 Ogg Opus，≤8MiB、≤120 秒；超了请先转码。',
    parameters: {
      path: { type: 'string', required: true, description: '本机音频绝对路径（.wav / .ogg）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; text: string }) => [{ type: 'text' as const, text: v.text }],
    },
    async execute(args: { path: string }) {
      const cfg = toCfg(liveCfg());
      if (!cfg.apiKey) return noKey();
      try {
        const r = await asrFile({ cfg, filePath: String(args.path ?? '') });
        const secs = r.durationMs > 0 ? `（${(r.durationMs / 1000).toFixed(1)} 秒）` : '';
        return { ok: true, text: `转写${secs}：\n${r.text || '(没有识别到文字)'}` };
      } catch (err) {
        return { ok: false, text: errText(err) };
      }
    },
  });

  // ── 5) TTS ─────────────────────────────────────────────────
  const dsTts = defineTool({
    name: 'ds_tts',
    description:
      'DeepSeek 官方文字转语音：把文本合成音频并**保存成文件**，返回文件路径（供后续发送/播放）。',
    parameters: {
      text: { type: 'string', required: true, description: '要朗读的文本（≤10,000 个计费字符）' },
      voice: { type: 'string', description: '音色：stella（女声，默认）/ tide（男声）' },
      savePath: { type: 'string', description: '保存到的绝对路径；不传则存到系统临时目录' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean', required: true }, text: { type: 'string', required: true } },
      },
      render: (_a, v: { ok: boolean; text: string }) => [{ type: 'text' as const, text: v.text }],
    },
    async execute(args: { text: string; voice?: string; savePath?: string }) {
      const cfg = toCfg(liveCfg());
      if (!cfg.apiKey) return noKey();
      try {
        const fmt = cfg.ttsFormat === 'pcm' ? 'pcm' : 'wav';
        const r = await ttsText({
          cfg,
          text: String(args.text ?? ''),
          ...(args.voice ? { voice: String(args.voice) } : {}),
          format: fmt,
        });
        const out = String(args.savePath ?? '').trim()
          || join(tmpdir(), `${ND}-${Date.now()}.${fmt}`);
        mkdirSync(dirname(out), { recursive: true });
        writeFileSync(out, r.buffer);
        return {
          ok: true,
          text: `已合成语音（${(r.buffer.length / 1024).toFixed(1)} KB，${r.contentType}）\n文件：${out}`,
        };
      } catch (err) {
        return { ok: false, text: errText(err) };
      }
    },
  });

  for (const t of [dsSearch, dsImageSearch, dsReadUrl, dsOcr, dsAsr, dsTts]) {
    try {
      toolsReg.register(t);
    } catch (err) {
      logger?.warn?.(`[${ND}] 工具注册失败（${(t as { name?: string }).name}）: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  logger?.info?.(`[${ND}] 六个工具已注册到全局层（所有会话可见）：ds_search / ds_image_search / ds_readurl / ds_ocr / ds_asr / ds_tts`);
}
