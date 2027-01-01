/**
 * DeepSeek「全家桶应用 API」的最小封装（TypeScript 版）。
 *
 * 六个能力（官方文档 2026-12 线）：
 *   1. 联网搜索 / 深度思考搜索（服务端工具 `deepseek_web_search`）
 *   2. 图片搜索 POST /v1/tools/search（以文搜图 `text_to_image` / 以图搜图 `image_to_image`，支持区域裁剪与图文正文）
 *   3. 阅读链接（服务端工具 `deepseek_read_url`）
 *   4. OCR   POST /v1/tools/ocr   （multipart：file + purpose）
 *   5. ASR   POST /v1/tools/asr   （multipart：file；16bit PCM WAV 或 Ogg Opus，≤8MiB/≤120s）
 *   6. TTS   POST /v1/tools/tts   （JSON：text / voice_id / format / filter_markdown）
 *
 * 只依赖 Node 内置（fetch / FormData / Blob，需 Node ≥ 18）。
 */
import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';

/** 调用配置（由插件把「设置页 + cordis config」合成后传进来） */
export interface DsCfg {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  /** OCR 的默认 purpose */
  ocrPurpose?: string;
  /** TTS 默认音色 */
  ttsVoice?: string;
  /** TTS 默认格式 */
  ttsFormat?: string;
}

/** 统一错误：带上 HTTP 状态与服务端原文，便于 AI 自己判断要不要重试 */
export class DsError extends Error {
  status: number;
  body: string;
  constructor(message: string, extra: { status?: number; body?: string } = {}) {
    super(message);
    this.name = 'DsError';
    this.status = extra.status ?? 0;
    this.body = extra.body ?? '';
  }
}

function authHeaders(cfg: DsCfg, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${cfg.apiKey}`, ...extra };
}

function timeoutSignal(ms: number, parent?: AbortSignal): AbortSignal | undefined {
  let t: AbortSignal | undefined;
  try {
    t = AbortSignal.timeout(ms);
  } catch {
    t = undefined;
  }
  if (!parent) return t;
  if (!t) return parent;
  try {
    return AbortSignal.any([t, parent]);
  } catch {
    return parent.aborted ? parent : t;
  }
}

async function readErr(res: Response): Promise<string> {
  let body = '';
  try {
    body = await res.text();
  } catch {
    /* ignore */
  }
  return body.slice(0, 600);
}

/** JSON 请求（chat/completions、tools/search、tts） */
async function postJson(
  cfg: DsCfg,
  path: string,
  body: unknown,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Response> {
  const url = `${cfg.baseUrl.replace(/\/+$/, '')}${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: authHeaders(cfg, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
      signal: timeoutSignal(opts.timeoutMs ?? cfg.timeoutMs, opts.signal),
    });
  } catch (err) {
    throw new DsError(`请求 ${path} 失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) {
    const b = await readErr(res);
    throw new DsError(`HTTP ${res.status} (${path}): ${b}`, { status: res.status, body: b });
  }
  return res;
}

/** multipart 请求（ocr、asr） */
async function postForm(
  cfg: DsCfg,
  path: string,
  form: FormData,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Response> {
  const url = `${cfg.baseUrl.replace(/\/+$/, '')}${path}`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: authHeaders(cfg), // 不要手写 Content-Type，让 fetch 自己带 boundary
      body: form,
      signal: timeoutSignal(opts.timeoutMs ?? cfg.timeoutMs, opts.signal),
    });
  } catch (err) {
    throw new DsError(`上传 ${path} 失败: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!res.ok) {
    const b = await readErr(res);
    throw new DsError(`HTTP ${res.status} (${path}): ${b}`, { status: res.status, body: b });
  }
  return res;
}

// ══════════════════════════════════════════════════════════════════
// 1) 联网搜索 / 深度思考搜索 / 图片搜索
// ══════════════════════════════════════════════════════════════════

/** 本地图片 → data URL（图片搜索要把它放进 user content） */
export function imageToDataUrl(path: string): string {
  const buf = readFileSync(path);
  const name = basename(path).toLowerCase();
  const mime = name.endsWith('.png') ? 'image/png'
    : name.endsWith('.gif') ? 'image/gif'
      : name.endsWith('.webp') ? 'image/webp'
        : 'image/jpeg';
  return `data:${mime};base64,${buf.toString('base64')}`;
}

export interface SearchResult {
  text: string;
  citations: Array<{ url: string; title: string }>;
  calls: unknown[];
  usage: unknown;
}

/**
 * 跑一次 chat/completions，声明服务端联网工具。
 * 联网由模型自己判断，搜索 / 开页 / 页内查找都在服务端完成，客户端只是收结果。
 */
export async function webSearch(opt: {
  cfg: DsCfg;
  query: string;
  thinking?: boolean;
  imagePaths?: string[];
  withReadUrl?: boolean;
}): Promise<SearchResult> {
  const { cfg, query, thinking = false, imagePaths = [], withReadUrl = true } = opt;
  const tools: Array<{ type: string }> = [{ type: 'deepseek_web_search' }];
  if (withReadUrl) tools.push({ type: 'deepseek_read_url' });

  const content: Array<Record<string, unknown>> = [{ type: 'text', text: String(query || '').trim() }];
  for (const p of imagePaths) {
    try {
      content.push({ type: 'image_url', image_url: { url: imageToDataUrl(p) } });
    } catch {
      /* 单张图读失败不影响搜索 */
    }
  }

  const body: Record<string, unknown> = {
    model: cfg.model || 'deepseek-flash',
    messages: [{ role: 'user', content: content.length === 1 ? content[0]!.text : content }],
    tools,
    stream: false,
  };
  if (thinking) body.thinking = { type: 'enabled' };

  const res = await postJson(cfg, '/chat/completions', body, { timeoutMs: 240_000 });
  const data = (await res.json()) as {
    error?: { message?: string };
    choices?: Array<{ message?: { content?: unknown; annotations?: unknown[]; server_tool_calls?: unknown[] } }>;
    usage?: unknown;
  };
  if (data?.error) throw new DsError(`模型返回错误: ${data.error.message ?? JSON.stringify(data.error)}`);

  const msg = data?.choices?.[0]?.message ?? {};
  const text = String(msg.content ?? '').trim();
  const annotations = Array.isArray(msg.annotations) ? msg.annotations : [];
  const citations = annotations
    .map((a) => a as { type?: string; url_citation?: { url?: string; title?: string } })
    .filter((a) => a?.type === 'url_citation' && a?.url_citation?.url)
    .map((a) => ({ url: String(a.url_citation!.url), title: String(a.url_citation!.title ?? '') }));
  const calls = Array.isArray(msg.server_tool_calls) ? msg.server_tool_calls : [];
  return { text, citations, calls, usage: data?.usage ?? null };
}

/** 只读链接（不搜索）：把 URL 喂给模型，让它读网页后作答 */
export async function readUrls(opt: { cfg: DsCfg; urls: string | string[]; question?: string }): Promise<{
  text: string;
  pages: Array<{ url: string; title: string; status: string }>;
  usage: unknown;
}> {
  const { cfg, urls, question } = opt;
  const list = (Array.isArray(urls) ? urls : [urls]).map((u) => String(u || '').trim()).filter(Boolean).slice(0, 10);
  if (!list.length) throw new DsError('没有可读取的链接');
  const text = [String(question || '').trim(), ...list].filter(Boolean).join('\n');
  const body = {
    model: cfg.model || 'deepseek-flash',
    messages: [{ role: 'user', content: text }],
    tools: [{ type: 'deepseek_read_url' }],
    stream: false,
  };
  const res = await postJson(cfg, '/chat/completions', body, { timeoutMs: 240_000 });
  const data = (await res.json()) as {
    error?: { message?: string };
    choices?: Array<{ message?: { content?: unknown; server_tool_calls?: unknown[] } }>;
    usage?: unknown;
  };
  if (data?.error) throw new DsError(`模型返回错误: ${data.error.message ?? JSON.stringify(data.error)}`);
  const msg = data?.choices?.[0]?.message ?? {};
  const pages: Array<{ url: string; title: string; status: string }> = [];
  for (const step of Array.isArray(msg.server_tool_calls) ? msg.server_tool_calls : []) {
    const calls = (step as { calls?: unknown[] })?.calls;
    for (const c of Array.isArray(calls) ? calls : []) {
      const cc = c as { page?: { url?: string; title?: string }; status?: string };
      if (cc?.page?.url) pages.push({ url: String(cc.page.url), title: String(cc.page.title ?? ''), status: String(cc.status ?? '') });
    }
  }
  return { text: String(msg.content ?? '').trim(), pages, usage: data?.usage ?? null };
}

export interface ImageSearchRegion {
  x_min?: number;
  y_min?: number;
  x_max?: number;
  y_max?: number;
}

export type ImageSearchContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; img_url: string; img_alt: string };

export interface ImageSearchResultItem {
  image: {
    originurl?: string;
    image_alt: string;
    /** 7 天有效期的免鉴权原图临时外链（不透明字符串，原样使用、不可修改） */
    url: string | null;
    /** 7 天有效期的免鉴权缩略图临时外链（不透明字符串，原样使用、不可修改） */
    thumbnail_url: string | null;
  };
  rerank_score: number;
  title: string;
  url: string;
  snippet: string;
  summary: string;
  content: ImageSearchContentBlock[];
  site_name: string | null;
  site_icon: string | null;
  date: string | null;
  authority: number;
}

export interface ImageSearchResponse {
  type: 'text_to_image' | 'image_to_image';
  results: ImageSearchResultItem[];
}

export interface ImageSearchOptions {
  cfg: DsCfg;
  /** 不传时自动推断：传了图片走 image_to_image，否则走 text_to_image */
  type?: 'text_to_image' | 'image_to_image';
  query?: string;
  /** 本地图片路径（自动转纯 Base64，≤32 MiB，与 imageUrl / imageBase64 互斥） */
  imagePath?: string;
  /** 图片 HTTP/HTTPS URL（≤8192 字符且不含账密，与 imagePath / imageBase64 互斥） */
  imageUrl?: string;
  /** 图片纯 Base64（自动剥离意外的 data: 前缀，解码后 ≤32 MiB，与 imagePath / imageUrl 互斥） */
  imageBase64?: string;
  /** 仅 image_to_image 有效：相对坐标 [0, 1] 裁剪区域 */
  region?: ImageSearchRegion | string;
  /** 返回条数，1～50，默认 10 */
  count?: number;
  /** 触发搜索的用户原始问题（1～10000 字符） */
  oriQuestion?: string;
  /** 本地化优先 IP 地址 */
  localization?: string;
  /** 是否返回图文交织页面正文（默认 false） */
  needContent?: boolean;
  signal?: AbortSignal;
}

const IMAGE_SEARCH_MAX_BYTES = 32 * 1024 * 1024; // 32 MiB
const IMAGE_SEARCH_MAX_URL_LEN = 8192;
const IMAGE_SEARCH_MAX_QUERY_CHARS = 10_000;

/** 解析 region（支持对象、JSON 字符串、或 "x_min,y_min,x_max,y_max" 简写） */
export function parseImageRegion(raw: ImageSearchRegion | string | undefined): {
  x_min: number;
  y_min: number;
  x_max: number;
  y_max: number;
} | undefined {
  if (raw === undefined || raw === null) return undefined;
  let obj: ImageSearchRegion;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return undefined;
    if (s.startsWith('{')) {
      try {
        obj = JSON.parse(s) as ImageSearchRegion;
      } catch {
        throw new DsError('region 不是合法 JSON 对象（应为 {"x_min":0.15,"y_min":0.1,"x_max":0.85,"y_max":0.9} 或 "0.15,0.1,0.85,0.9"）');
      }
    } else {
      const parts = s.split(/[,\s]+/).filter(Boolean).map(Number);
      if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
        throw new DsError('region 简写格式需为 4 个数字：x_min,y_min,x_max,y_max（均在 [0, 1] 之间）');
      }
      obj = { x_min: parts[0], y_min: parts[1], x_max: parts[2], y_max: parts[3] };
    }
  } else if (typeof raw === 'object') {
    obj = raw;
  } else {
    throw new DsError('region 参数类型无效');
  }

  const xMin = obj.x_min === undefined ? 0 : Number(obj.x_min);
  const yMin = obj.y_min === undefined ? 0 : Number(obj.y_min);
  const xMax = obj.x_max === undefined ? 1 : Number(obj.x_max);
  const yMax = obj.y_max === undefined ? 1 : Number(obj.y_max);
  for (const [k, v] of [['x_min', xMin], ['y_min', yMin], ['x_max', xMax], ['y_max', yMax]] as const) {
    if (!Number.isFinite(v) || v < 0 || v > 1) {
      throw new DsError(`region.${k} 必须在 [0, 1] 范围内，当前为 ${String(v)}`);
    }
  }
  if (!(xMax > xMin) || !(yMax > yMin)) {
    throw new DsError(`region 要求 x_max > x_min 且 y_max > y_min（当前 [${xMin}, ${yMin}, ${xMax}, ${yMax}]）`);
  }
  return { x_min: xMin, y_min: yMin, x_max: xMax, y_max: yMax };
}

function validateImageHttpUrl(raw: string): string {
  const s = raw.trim();
  if (s.length > IMAGE_SEARCH_MAX_URL_LEN) {
    throw new DsError(`image.url 长度超过 ${IMAGE_SEARCH_MAX_URL_LEN} 个字符上限`);
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new DsError('image.url 不是合法的 HTTP/HTTPS URL');
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) {
    throw new DsError('image.url 必须是含 host 的 HTTP/HTTPS URL');
  }
  if (u.username || u.password) {
    throw new DsError('image.url 不能携带用户名或密码');
  }
  return s;
}

function normalizeImageBase64(raw: string): string {
  let s = raw.trim();
  const dataPrefix = /^data:[^;,]+;base64,/i;
  if (dataPrefix.test(s)) s = s.replace(dataPrefix, '');
  s = s.replace(/\s+/g, '');
  if (!s) throw new DsError('image.base64 不能为空');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s) || s.length % 4 !== 0) {
    throw new DsError('image.base64 必须是标准字母表的纯 Base64 字符串');
  }
  const decodedBytes = Buffer.byteLength(s, 'base64');
  if (decodedBytes > IMAGE_SEARCH_MAX_BYTES) {
    throw new DsError(`图片解码后超过 32 MiB 上限（当前 ${(decodedBytes / 1048576).toFixed(1)} MiB）`);
  }
  return s;
}

/**
 * DeepSeek Search API 图片搜索（POST /v1/tools/search，2026-12-25 上线）。
 * 支持以文搜图（text_to_image）与以图搜图（image_to_image，支持 URL / 本地文件 Base64 / 相对坐标区域裁剪）。
 */
export async function imageSearch(opt: ImageSearchOptions): Promise<ImageSearchResponse> {
  const { cfg, signal } = opt;
  const imgPath = String(opt.imagePath ?? '').trim();
  const imgUrl = String(opt.imageUrl ?? '').trim();
  const imgB64 = String(opt.imageBase64 ?? '').trim();
  const providedImages = [imgPath, imgUrl, imgB64].filter(Boolean).length;
  if (providedImages > 1) {
    throw new DsError('imagePath / imageUrl / imageBase64 只能传其中一个（url 与 base64 互斥）');
  }

  const mode: 'text_to_image' | 'image_to_image' = opt.type
    ?? (providedImages === 1 ? 'image_to_image' : 'text_to_image');

  if (mode === 'text_to_image' && providedImages > 0) {
    throw new DsError('text_to_image（以文搜图）不接受图片参数；要以图搜图请使用 image_to_image 或省略 type 自动推断');
  }
  if (mode === 'image_to_image' && providedImages === 0) {
    throw new DsError('image_to_image（以图搜图）必须提供 imagePath、imageUrl 或 imageBase64 之一');
  }

  const region = parseImageRegion(opt.region);
  if (mode === 'text_to_image' && region) {
    throw new DsError('region 区域裁剪参数仅支持 image_to_image（以图搜图）');
  }

  const queryRaw = opt.query === undefined || opt.query === null ? '' : String(opt.query);
  const queryTrimmed = queryRaw.trim();
  if (mode === 'text_to_image') {
    if (!queryTrimmed) throw new DsError('text_to_image（以文搜图）的 query 不能为空或全空白');
    if ([...queryRaw].length > IMAGE_SEARCH_MAX_QUERY_CHARS) {
      throw new DsError(`query 超过 ${IMAGE_SEARCH_MAX_QUERY_CHARS} 个字符上限`);
    }
  } else if (queryTrimmed) {
    if ([...queryRaw].length > IMAGE_SEARCH_MAX_QUERY_CHARS) {
      throw new DsError(`query 超过 ${IMAGE_SEARCH_MAX_QUERY_CHARS} 个字符上限`);
    }
  }

  let count = 10;
  if (opt.count !== undefined && opt.count !== null) {
    const n = Number(opt.count);
    if (!Number.isInteger(n) || n < 1 || n > 50) {
      throw new DsError(`count 必须是 1～50 之间的整数（当前为 ${String(opt.count)}）`);
    }
    count = n;
  }

  const oriRaw = opt.oriQuestion === undefined || opt.oriQuestion === null ? '' : String(opt.oriQuestion);
  const oriTrimmed = oriRaw.trim();
  if (oriTrimmed && [...oriRaw].length > IMAGE_SEARCH_MAX_QUERY_CHARS) {
    throw new DsError(`ori_question 超过 ${IMAGE_SEARCH_MAX_QUERY_CHARS} 个字符上限`);
  }

  const body: Record<string, unknown> = {
    type: mode,
    count,
  };
  if (mode === 'text_to_image' || queryTrimmed) {
    body.query = queryRaw;
  }
  if (oriTrimmed) body.ori_question = oriRaw;
  const loc = String(opt.localization ?? '').trim();
  if (loc) body.localization = loc;
  if (opt.needContent === true) body.need_content = true;

  if (mode === 'image_to_image') {
    const imageObj: Record<string, unknown> = {};
    if (imgUrl) {
      imageObj.url = validateImageHttpUrl(imgUrl);
    } else if (imgPath) {
      const st = statSync(imgPath);
      if (st.size <= 0) throw new DsError(`查询图片为空文件: ${imgPath}`);
      if (st.size > IMAGE_SEARCH_MAX_BYTES) {
        throw new DsError(`查询图片超过 32 MiB 上限（当前 ${(st.size / 1048576).toFixed(1)} MiB）`);
      }
      imageObj.base64 = readFileSync(imgPath).toString('base64');
    } else {
      imageObj.base64 = normalizeImageBase64(imgB64);
    }
    if (region) imageObj.region = region;
    body.image = imageObj;
  }

  const res = await postJson(cfg, '/v1/tools/search', body, {
    timeoutMs: Math.max(cfg.timeoutMs || 0, 120_000),
    signal,
  });
  const data = (await res.json()) as {
    error?: { message?: string };
    type?: string;
    results?: Array<Record<string, unknown>>;
  };
  if (data?.error) {
    throw new DsError(`图片搜索失败: ${data.error.message ?? JSON.stringify(data.error)}`);
  }

  const results: ImageSearchResultItem[] = (Array.isArray(data?.results) ? data.results : []).map((r) => {
    const img = (r?.image && typeof r.image === 'object' ? r.image : {}) as Record<string, unknown>;
    const rawContent = Array.isArray(r?.content) ? r.content : [];
    const content: ImageSearchContentBlock[] = [];
    for (const block of rawContent) {
      if (!block || typeof block !== 'object') continue;
      const b = block as Record<string, unknown>;
      if (b.type === 'text') {
        content.push({ type: 'text', text: String(b.text ?? '') });
      } else if (b.type === 'image') {
        content.push({ type: 'image', img_url: String(b.img_url ?? ''), img_alt: String(b.img_alt ?? '') });
      }
    }
    return {
      image: {
        ...(typeof img.originurl === 'string' && img.originurl ? { originurl: img.originurl } : {}),
        image_alt: String(img.image_alt ?? ''),
        url: typeof img.url === 'string' ? img.url : null,
        thumbnail_url: typeof img.thumbnail_url === 'string' ? img.thumbnail_url : null,
      },
      rerank_score: Number(r?.rerank_score ?? 0),
      title: String(r?.title ?? ''),
      url: String(r?.url ?? ''),
      snippet: String(r?.snippet ?? ''),
      summary: String(r?.summary ?? ''),
      content,
      site_name: typeof r?.site_name === 'string' ? r.site_name : null,
      site_icon: typeof r?.site_icon === 'string' ? r.site_icon : null,
      date: typeof r?.date === 'string' ? r.date : null,
      authority: Number(r?.authority ?? -1),
    };
  });

  return {
    type: data?.type === 'image_to_image' ? 'image_to_image' : mode,
    results,
  };
}

// ══════════════════════════════════════════════════════════════════
// 2) OCR
// ══════════════════════════════════════════════════════════════════

export interface OcrResult {
  id?: string;
  purpose?: string;
  pageCount: number;
  pages: Array<{ index: number; text: string; truncated: boolean }>;
}

/** 识别 PDF / Word / PPT / 图片里的文字，按页返回 */
export async function ocrFile(opt: { cfg: DsCfg; filePath: string; purpose?: string }): Promise<OcrResult> {
  const { cfg, filePath, purpose } = opt;
  const st = statSync(filePath);
  if (st.size > 100 * 1024 * 1024) throw new DsError('文件超过 100 MiB，OCR 接口上限');
  const buf = readFileSync(filePath);
  const form = new FormData();
  form.append('purpose', purpose || cfg.ocrPurpose || 'text_recognition');
  form.append('file', new Blob([new Uint8Array(buf)]), basename(filePath));
  // 官方：识别期间服务端会发换行符保活，响应体前面可能有一堆空白 ⇒ 先 trim 再 parse
  const res = await postForm(cfg, '/v1/tools/ocr', form, { timeoutMs: 300_000 });
  const raw = (await res.text()).trim();
  let data: {
    error?: { message?: string };
    id?: string;
    purpose?: string;
    page_count?: number;
    pages?: Array<{ index?: number; text?: string; finish_reason?: string }>;
  };
  try {
    data = JSON.parse(raw) as typeof data;
  } catch {
    throw new DsError('OCR 返回不是合法 JSON: ' + raw.slice(0, 200));
  }
  if (data?.error) throw new DsError(`OCR 失败: ${data.error.message ?? JSON.stringify(data.error)}`);
  const pages = (Array.isArray(data?.pages) ? data.pages : []).map((p) => ({
    index: Number(p?.index ?? 0),
    text: String(p?.text ?? ''),
    truncated: p?.finish_reason === 'length',
  }));
  return { id: data?.id, purpose: data?.purpose, pageCount: Number(data?.page_count ?? pages.length), pages };
}

// ══════════════════════════════════════════════════════════════════
// 3) ASR
// ══════════════════════════════════════════════════════════════════

export interface AsrResult {
  text: string;
  durationMs: number;
  requestId?: string;
}

/** 语音转文字（只吃 16bit PCM WAV 或 Ogg Opus，≤8MiB/≤120s） */
export async function asrFile(opt: { cfg: DsCfg; filePath: string }): Promise<AsrResult> {
  const { cfg, filePath } = opt;
  const st = statSync(filePath);
  if (st.size > 8 * 1024 * 1024) throw new DsError('音频超过 8 MiB；请先转成 16k 单声道 WAV 或 Ogg Opus');
  const buf = readFileSync(filePath);
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(buf)]), basename(filePath));
  const res = await postForm(cfg, '/v1/tools/asr', form, { timeoutMs: 180_000 });
  const data = (await res.json()) as { text?: string; duration_ms?: number; request_id?: string };
  return { text: String(data?.text ?? ''), durationMs: Number(data?.duration_ms ?? 0), requestId: data?.request_id };
}

// ══════════════════════════════════════════════════════════════════
// 4) TTS
// ══════════════════════════════════════════════════════════════════

/** 文字转语音，返回音频字节 */
export async function ttsText(opt: {
  cfg: DsCfg;
  text: string;
  voice?: string;
  format?: 'wav' | 'pcm';
  filterMarkdown?: boolean;
}): Promise<{ buffer: Buffer; contentType: string }> {
  const { cfg, text, voice, format, filterMarkdown } = opt;
  const t = String(text || '');
  if (!t.trim()) throw new DsError('没有可朗读的文本');
  if (t.length > 10000) throw new DsError('文本超过 10,000 个计费字符，请分段');
  const res = await postJson(cfg, '/v1/tools/tts', {
    text: t,
    voice_id: voice || cfg.ttsVoice || 'stella',
    format: format || cfg.ttsFormat || 'wav',
    filter_markdown: filterMarkdown !== false,
  }, { timeoutMs: 300_000 });
  const ab = await res.arrayBuffer();
  return { buffer: Buffer.from(ab), contentType: String(res.headers.get('content-type') ?? 'audio/wav') };
}
