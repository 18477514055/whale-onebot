/**
 * [layer: agent] 视频生成适配器：兼容 OpenAI 异步视频接口 + 主流厂商异步轮询（阿里百炼 Wanx / 火山方舟 Seedance / 可灵 Kling / Google Veo / 自定义异步模板）。
 *
 * 安全与防刷爆设计（对齐 Q3-5、Q4-5）：
 * - 严格按主机绑定 API Key，绝不跨域名泄漏聊天主模型密钥；
 * - 内置时长上限（默认 ≤ 10 秒）与大小上限（默认 ≤ 40 MB），超时自动中止；
 * - 返回 `{ videoUrl, buffer, contentType, revisedPrompt, taskId, durationSec }`，由工具层在 QQ 侧优先发送 OneBot video 段，超限或不支持平台自动降级为链接说明。
 */
import { watchTimeWindow } from '../core/time-gate.js';
import { readTextBounded } from '../core/http-body.js';

export const MAX_VIDEO_PROMPT_CHARS = 800;
export const MAX_VIDEO_BYTES = 40 * 1024 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_TIMEOUT_MS = 240_000;

function hostOf(url) {
  try { return new URL(String(url || '').trim()).host.toLowerCase(); } catch { return ''; }
}

export function videoGenBaseUrl(videoGen, api) {
  const clean = (v) => String(v || '').trim().replace(/\/+$/, '');
  return clean(videoGen?.baseUrl) || clean(api?.baseUrl);
}

export function videoGenConfigured(cfg) {
  const v = cfg?.videoGen || {};
  return v.enabled === true
    && String(videoGenBaseUrl(v, cfg?.api)).trim() !== ''
    && String(v.model || '').trim() !== '';
}

export function videoGenMaxPerHour(cfg) {
  const n = Number(cfg?.videoGen?.maxPerHour ?? 3);
  return Number.isFinite(n) ? Math.max(1, Math.min(30, Math.round(n))) : 3;
}

export function videoGenMaxDurationSec(cfg) {
  const n = Number(cfg?.videoGen?.maxDurationSec ?? 10);
  return Number.isFinite(n) ? Math.max(2, Math.min(30, Math.round(n))) : 10;
}

export function resolveVideoGenAuth({ videoGen, api, apiKey } = {}) {
  const effective = videoGenBaseUrl(videoGen, api);
  const vHost = hostOf(effective);
  const own = String(videoGen?.apiKey || '').trim();
  const storedHost = String(videoGen?.apiKeyHost || '').trim().toLowerCase();
  if (own && own !== '******' && (!storedHost || storedHost === vHost)) {
    return { ok: true, key: own, reused: false, error: '' };
  }
  const apiHost = hostOf(api?.baseUrl);
  const fallback = String(apiKey || api?.apiKey || '').trim();
  if (fallback && fallback !== '******' && vHost && vHost === apiHost) {
    return { ok: true, key: fallback, reused: true, error: '' };
  }
  return { ok: false, key: '', reused: false, error: '视频生成未配置匹配的 API Key（请在模型库配置该视频渠道的密钥）' };
}

function detectAdapter(videoGen, baseUrl) {
  const explicit = String(videoGen?.adapter || '').trim().toLowerCase();
  if (explicit && explicit !== 'auto') return explicit;
  const h = hostOf(baseUrl);
  if (/dashscope\.aliyuncs\.com/.test(h)) return 'dashscope';
  if (/volces\.com|volcengine/.test(h)) return 'volcengine';
  if (/klingai\.com/.test(h)) return 'kling';
  if (/generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com/.test(h)) return 'veo';
  return 'openai';
}

function pickByPath(obj, dotted) {
  if (!obj || !dotted) return undefined;
  let cur = obj;
  for (const part of String(dotted).split('.')) {
    if (cur == null) return undefined;
    cur = Array.isArray(cur) && /^\d+$/.test(part) ? cur[Number(part)] : cur[part];
  }
  return cur;
}

function extractVideoUrl(data) {
  const paths = [
    'data.0.url',
    'url',
    'video_url',
    'videoUrl',
    'output.video_url',
    'output.url',
    'content.video_url',
    'data.task_result.videos.0.url',
    'response.generateVideoResponse.generatedSamples.0.video.uri',
    'result.video_url',
    'result.url'
  ];
  for (const p of paths) {
    const v = pickByPath(data, p);
    if (typeof v === 'string' && /^https?:\/\//i.test(v.trim())) return v.trim();
  }
  return '';
}

function extractTaskId(data) {
  const paths = ['id', 'task_id', 'taskId', 'output.task_id', 'data.task_id', 'name'];
  for (const p of paths) {
    const v = pickByPath(data, p);
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('已取消'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason || new Error('已取消')); }, { once: true });
  });
}

/** 发起视频生成（自动适配同步返回或异步轮询）。 */
export async function generateVideo({
  cfg,
  apiCfg,
  apiKey,
  prompt,
  durationSec = 5,
  aspectRatio = '16:9',
  signal,
  fetchImpl = globalThis.fetch
} = {}) {
  const videoGen = cfg?.videoGen || {};
  const base = videoGenBaseUrl(videoGen, apiCfg || cfg?.api);
  if (!base) throw new Error('视频生成未配置接口地址');
  const model = String(videoGen.model || '').trim();
  if (!model) throw new Error('视频生成未选择模型');

  const auth = resolveVideoGenAuth({ videoGen, api: apiCfg || cfg?.api, apiKey });
  if (!auth.ok) throw new Error(auth.error);

  const clampedSec = Math.max(2, Math.min(videoGenMaxDurationSec(cfg), Math.round(Number(durationSec) || 5)));
  const adapter = detectAdapter(videoGen, base);
  const timeoutMs = Math.max(15_000, Math.min(300_000, Number(videoGen.timeoutMs) || DEFAULT_TIMEOUT_MS));
  const pollMs = Math.max(2000, Math.min(15_000, Number(videoGen.pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS));

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(signal.reason || new Error('已取消'));
  if (signal?.aborted) {
    controller.abort(signal.reason || new Error('已取消'));
  } else {
    signal?.addEventListener('abort', onParentAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(new Error('视频生成超时')), timeoutMs);
  const releaseTimeGuard = watchTimeWindow((err) => controller.abort(err), '');

  try {
    const headers = {
      'Content-Type': 'application/json',
      ...(auth.key ? { Authorization: `Bearer ${auth.key}` } : {})
    };

    let submitUrl = `${base}/videos/generations`;
    let submitBody = { model, prompt, duration: clampedSec, aspect_ratio: aspectRatio };
    let pollUrlFor = (taskId) => `${base}/videos/generations/${encodeURIComponent(taskId)}`;

    if (adapter === 'dashscope') {
      const dsRoot = base.replace(/\/compatible-mode\/v1$/i, '/api/v1');
      submitUrl = `${dsRoot}/services/aigc/video-generation/video-synthesis`;
      headers['X-DashScope-Async'] = 'enable';
      submitBody = { model, input: { prompt }, parameters: { duration: clampedSec, size: aspectRatio === '9:16' ? '720*1280' : '1280*720' } };
      pollUrlFor = (taskId) => `${dsRoot}/tasks/${encodeURIComponent(taskId)}`;
    } else if (adapter === 'volcengine') {
      submitUrl = `${base}/contents/generations/tasks`;
      submitBody = { model, content: [{ type: 'text', text: `${prompt} --duration ${clampedSec} --ratio ${aspectRatio}` }] };
      pollUrlFor = (taskId) => `${base}/contents/generations/tasks/${encodeURIComponent(taskId)}`;
    } else if (adapter === 'kling') {
      submitUrl = `${base}/v1/videos/text2video`;
      submitBody = { model_name: model, prompt, duration: String(clampedSec <= 5 ? 5 : 10), aspect_ratio: aspectRatio };
      pollUrlFor = (taskId) => `${base}/v1/videos/text2video/${encodeURIComponent(taskId)}`;
    } else if (adapter === 'veo') {
      const veoRoot = base.replace(/\/openai$/i, '');
      submitUrl = `${veoRoot}/models/${encodeURIComponent(model)}:predictLongRunning`;
      headers['x-goog-api-key'] = auth.key;
      delete headers.Authorization;
      submitBody = { instances: [{ prompt }], parameters: { aspectRatio, durationSeconds: clampedSec } };
      pollUrlFor = (taskId) => `${veoRoot}/${taskId.replace(/^\/+/, '')}`;
    } else if (adapter === 'custom' && videoGen.submitUrl) {
      submitUrl = String(videoGen.submitUrl).trim();
      pollUrlFor = (taskId) => String(videoGen.pollUrlTemplate || `${submitUrl}/{taskId}`).replace(/\{taskId\}/g, encodeURIComponent(taskId));
    }

    const submitRes = await fetchImpl(submitUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(submitBody),
      signal: controller.signal
    });
    const submitText = await readTextBounded(submitRes, 2 * 1024 * 1024);
    let submitJson = {};
    try { submitJson = JSON.parse(submitText); } catch {}
    if (!submitRes.ok) {
      const msg = submitJson?.error?.message || submitJson?.message || submitText.slice(0, 200);
      throw new Error(`视频提交失败（HTTP ${submitRes.status}）：${msg}`);
    }

    // 1) 若服务商直接同步返回了视频 URL
    let videoUrl = extractVideoUrl(submitJson);
    const taskId = extractTaskId(submitJson);

    // 2) 否则轮询异步任务直至成功/失败/超时
    if (!videoUrl && taskId) {
      const pollHeaders = { ...headers };
      delete pollHeaders['Content-Type'];
      delete pollHeaders['X-DashScope-Async'];
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await sleep(pollMs, controller.signal);
        const pollRes = await fetchImpl(pollUrlFor(taskId), {
          method: 'GET',
          headers: pollHeaders,
          signal: controller.signal
        });
        const pollText = await readTextBounded(pollRes, 2 * 1024 * 1024);
        let pollJson = {};
        try { pollJson = JSON.parse(pollText); } catch {}
        if (!pollRes.ok) {
          throw new Error(`视频进度查询失败（HTTP ${pollRes.status}）：${pollJson?.error?.message || pollJson?.message || pollText.slice(0, 160)}`);
        }
        if (pollJson?.error) {
          const reason = pollJson.error?.message || (typeof pollJson.error === 'string' ? pollJson.error : JSON.stringify(pollJson.error));
          throw new Error(`视频生成失败：${reason}`);
        }
        const status = String(
          pollJson?.status
          || pollJson?.task_status
          || pollJson?.output?.task_status
          || pollJson?.data?.task_status
          || (pollJson?.done === true ? 'succeeded' : 'running')
        ).toLowerCase();

        if (['failed', 'error', 'cancelled', 'canceled', 'expired'].includes(status)) {
          const reason = pollJson?.error?.message || pollJson?.message || pollJson?.output?.message || status;
          throw new Error(`视频生成失败：${reason}`);
        }
        videoUrl = extractVideoUrl(pollJson);
        if (videoUrl || ['succeeded', 'succeed', 'completed', 'done', 'success'].includes(status)) {
          if (!videoUrl) throw new Error('视频任务已完成但未返回可访问的视频地址');
          break;
        }
      }
    }

    if (!videoUrl) {
      throw new Error('视频生成未返回视频地址或任务超时');
    }

    return {
      ok: true,
      adapter,
      model,
      taskId: taskId || '',
      videoUrl,
      durationSec: clampedSec,
      aspectRatio
    };
  } finally {
    clearTimeout(timer);
    releaseTimeGuard();
    signal?.removeEventListener('abort', onParentAbort);
  }
}
