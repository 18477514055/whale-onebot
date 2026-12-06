// owner 私聊通知通道（改进方案 C8/#7）。
// 供 **独立进程**（ops.js health-check 定时器）使用：它没有主进程的 OneBot WS 连接，
// 只能走 OneBot HTTP API（127.0.0.1:3390）直发。主进程内的通知（auto-update / 异常告警）
// 仍走各自的 WS 通道，不经这里。
// ownerUin 的读取口径与 src/auto-update.js 的 autoUpdateOwner 保持一致（admin 一节存在时
// 是唯一真相，老字段仅做无 admin 一节时的回退）。这里有意不 import auto-update.js：
// 本模块会被 ops 定时器在任意环境加载，不背它的部署依赖。
// http-body.js 是零依赖实现（只有 node 内建），带它不违背上面的约束。
import { readJsonBounded } from './http-body.js';
import { resolveErrorReceiver, normalizePlatform } from './admin-registry.js';

export function readOwnerUin(config = {}) {
  const hasAdmin = Boolean(
    config.admin
    && typeof config.admin === 'object'
    && !Array.isArray(config.admin)
  );
  if (hasAdmin) return String(config.admin.ownerUin || '').trim();
  return String(
    config.autoUpdate?.ownerUin
    || config.incidentPilot?.ownerUin
    || config.identityPilot?.friendProposal?.ownerUin
    || ''
  ).trim();
}

/**
 * 读取当前报错收件人（遵循 admin.sendErrorsToAdmin 开关与 admin.errorReceiver 跨平台分流）。
 * 返回 null 表示按配置静默（不私聊发报错，只在监测中心记录）。
 */
export function readErrorReceiver(config = {}, sourcePlatform = 'qq') {
  return resolveErrorReceiver(config, sourcePlatform);
}

/**
 * 按目标平台投递报错通知（支持 QQ OneBot HTTP 与 B站协议端私信 HTTP）。
 */
export async function sendPlatformErrorNotice({
  receiver,
  config = {},
  httpPort = 3390,
  httpUrl = '',
  token = '',
  biliHttpUrl = '',
  biliToken = '',
  text,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!receiver || !receiver.accountId) {
    return { ok: false, silent: true, detail: '报错私聊已关闭且未配置独立接收账号' };
  }
  const platform = normalizePlatform(receiver.platform);
  if (platform === 'qq') {
    return sendOwnerText({
      httpPort,
      httpUrl: httpUrl || String(config?.onebot?.httpUrl || process.env.WHALE_ONEBOT_HTTP_URL || ''),
      token: token || String(config?.onebot?.httpAccessToken || config?.onebot?.accessToken || process.env.WHALE_ONEBOT_TOKEN || ''),
      ownerUin: receiver.accountId,
      text,
      fetchImpl
    });
  }
  if (platform === 'bilibili') {
    const base = String(
      biliHttpUrl
      || config?.bilibili?.httpUrl
      || process.env.BILI_PROTOCOL_HTTP_URL
      || ''
    ).trim().replace(/\/+$/, '');
    if (!base) {
      return { ok: false, detail: '未检测到 B站协议端 HTTP 地址，无法跨平台发送 B站报错私信' };
    }
    if (typeof fetchImpl !== 'function') return { ok: false, detail: '运行环境没有 fetch' };
    try {
      const headers = { 'content-type': 'application/json' };
      const auth = String(biliToken || config?.bilibili?.token || process.env.BILI_PROTOCOL_TOKEN || '').trim();
      if (auth) headers.authorization = `Bearer ${auth}`;
      const res = await fetchImpl(`${base}/dm/send`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ receiver_id: String(receiver.accountId), content: String(text || '') }),
        signal: AbortSignal.timeout(8000)
      });
      if (!res.ok) return { ok: false, detail: `B站协议端 HTTP ${res.status}` };
      return { ok: true, detail: '' };
    } catch (error) {
      return { ok: false, detail: error?.message ?? String(error) };
    }
  }
  return { ok: false, detail: `平台 ${platform} 暂不支持直接报错私信，已仅在监测中心记录` };
}

/**
 * 给 owner 发一条 QQ 私聊。
 * @returns {{ ok: boolean, detail: string }} 失败时 detail 带原因（供 health-check 记录）。
 */
export async function sendOwnerText({ httpPort = 3390, httpUrl = '', token = '', ownerUin, text, fetchImpl = globalThis.fetch } = {}) {
  const owner = String(ownerUin || '').trim();
  if (!/^\d{5,15}$/.test(owner)) return { ok: false, detail: '未配置有效的全局管理员 QQ（admin.ownerUin）' };
  if (typeof fetchImpl !== 'function') return { ok: false, detail: '运行环境没有 fetch' };
  // 容器里协议端是 compose 网络里的 snowluma:3000，不能拼 127.0.0.1；有完整 URL 就用它。
  const base = String(httpUrl || '').trim().replace(/\/+$/, '') || `http://127.0.0.1:${httpPort}`;
  try {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetchImpl(`${base}/send_private_msg`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ user_id: Number(owner), message: text }),
      // 巡检是 oneshot：OneBot 半开连接不能把整个健康检查进程无限挂住。
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return { ok: false, detail: `OneBot HTTP ${res.status}` };
    const data = await readJsonBounded(res, 256 * 1024).catch(() => ({}));
    if (data?.status && data.status !== 'ok') return { ok: false, detail: `OneBot retcode ${data.retcode ?? data.status}` };
    return { ok: true, detail: '' };
  } catch (error) {
    return { ok: false, detail: error?.message ?? String(error) };
  }
}
