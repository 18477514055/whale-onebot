// 超大图片兜底（Issue #6）：群友发 >12MiB 的图时，常规拉取直接失败，
// 视觉模型什么都看不到。这里放宽上限取回全量，再用系统 ffmpeg 降采样到
// 2048px JPEG 交给视觉模型（实测 48MB PNG → 3.6MB JPEG）。
// ffmpeg 是可选能力：缺失或失败时抛出带指引的错误，绝不影响常规 ≤12MiB 路径。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeFetchBinary } from '../llm/safe-fetch.js';

// safe-fetch.js readBounded 的超限报错形态（"响应体超过 N 字节限制"）。
// 用报错形态识别"是不是拉超了"，其他错误（HTTP 4xx/5xx、SSRF 拦截）原样上抛。
export const OVERSIZE_LIMIT_RE = /响应体超过\s*\d+\s*字节限制/;

const PROBE_OK_TTL_MS = 10 * 60 * 1000;
const PROBE_FAIL_TTL_MS = 60 * 1000;
let probeCache = { at: 0, path: null };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 单次探测：启动 ffmpeg -version，按退出结果返回 {code} 或 {error}。 */
async function probeFfmpegOnce(bin = 'ffmpeg') {
  let child;
  try {
    child = spawn(bin, ['-version'], { stdio: 'ignore', windowsHide: true });
  } catch {
    return { error: true };
  }
  return new Promise((resolve) => {
    // Android proot 下冷启动加载 libavcodec.so 等动态库可能需要 6~12s，放宽到 15s 防止误杀
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      resolve({ error: true });
    }, 15000);
    timer.unref?.();
    child.on('error', (error) => { clearTimeout(timer); resolve({ error }); });
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code }); });
  });
}

/** 探测系统 ffmpeg（进程内缓存：成功缓 10 分钟，失败仅缓 60 秒防止短暂高负载锁死 10 分钟）。 */
export async function resolveFfmpeg() {
  const cached = probeCache.path;
  const age = Date.now() - probeCache.at;
  if (cached && age < PROBE_OK_TTL_MS) return cached;
  if (!cached && probeCache.at > 0 && age < PROBE_FAIL_TTL_MS) return null;
  probeCache.at = Date.now();
  const candidates = process.platform === 'win32'
    ? ['ffmpeg']
    : ['ffmpeg', '/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'];
  for (const bin of candidates) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const outcome = await probeFfmpegOnce(bin);
      if (!outcome.error) {
        if (outcome.code === 0) {
          probeCache.path = bin;
          return bin;
        }
        break;
      }
      if (attempt === 0) await sleep(250);
    }
  }
  probeCache.path = null;
  return probeCache.path;
}

async function runFfmpegOnFileOnce(ffmpegPath, inputPath, vf, signal, { timeoutMs = 45000 } = {}) {
  signal?.throwIfAborted();
  let child;
  try {
    child = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error',
      '-i', inputPath,
      '-vf', vf,
      '-frames:v', '1',
      '-q:v', '5',
      '-f', 'image2pipe',
      '-vcodec', 'mjpeg',
      'pipe:1'
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    throw error;
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let stderr = '';
    let settled = false;
    let timer = null;
    const onAbort = () => settle(reject, new Error('已中止'));
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { child.kill(); } catch { /* 已退出 */ }
      fn(value);
    };
    timer = setTimeout(() => settle(reject, new Error(`ffmpeg 降采样超时（${Math.round(timeoutMs / 1000)} 秒）`)), timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      // 保留尾部：ffmpeg 的真实报错在 stderr 的最后一行，头部只有 banner 噪音
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on('error', (error) => settle(reject, new Error(`ffmpeg 启动失败：${error.message}`)));
    child.on('close', (code) => {
      const out = Buffer.concat(chunks);
      if (code === 0 && out.length) settle(resolve, out);
      else settle(reject, new Error(`ffmpeg 降采样失败（exit ${code}）：${stderr.trim().split('\n').pop() || '无错误输出'}`));
    });
  });
}

async function runFfmpegOnFile(ffmpegPath, inputPath, vf, signal, opts) {
  try {
    return await runFfmpegOnFileOnce(ffmpegPath, inputPath, vf, signal, opts);
  } catch (error) {
    if (!/启动失败/.test(String(error?.message ?? ''))) throw error;
    await sleep(250);
    return runFfmpegOnFileOnce(ffmpegPath, inputPath, vf, signal, opts);
  }
}

async function runFfmpegOnce(ffmpegPath, buffer, vf, signal) {
  signal?.throwIfAborted(); // 入口即中止：别让 ffmpeg 白跑 30 秒才被超时杀掉
  // 输入必须走临时文件：部分 Linux 发行版的 ffmpeg（如 Ubuntu 22.04 的 4.4.2）
  // 解 GIF 需要可 seek 的输入，从管道直读报 "pipe:0: Input/output error"
  // （Windows 的 ffmpeg 无此问题——这正是测试全绿、服务器翻车的根因）。
  // 输出保持 pipe:1（JPEG 顺序写，无需 seek）。
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-ffmpeg-'));
  const inputPath = path.join(workDir, 'input');
  const cleanup = () => { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* 尽力清理 */ } };
  try {
    fs.writeFileSync(inputPath, buffer);
    return await runFfmpegOnFileOnce(ffmpegPath, inputPath, vf, signal);
  } finally {
    cleanup();
  }
}

/** runFfmpegOnce 的重试壳：Windows 瞬态 EBUSY 重试一次，其他错误直接抛。 */
async function runFfmpeg(ffmpegPath, buffer, vf, signal) {
  try {
    return await runFfmpegOnce(ffmpegPath, buffer, vf, signal);
  } catch (error) {
    if (!/启动失败/.test(String(error?.message ?? ''))) throw error;
    await sleep(250);
    return runFfmpegOnce(ffmpegPath, buffer, vf, signal);
  }
}

/**
 * 常规上限拉取抛出"超限"时调用：放宽到 largeCap 重拉一次，确认拿到的确实是
 * 图片（content-type image/*）后交给 ffmpeg 降采样成 JPEG。
 * 拿不到图 / 二次拉取失败 → 把原始超限错误抛回去（贴近真相）；
 * ffmpeg 缺失 → 抛带安装指引的错误；降采样失败 → 抛 ffmpeg 的具体错误。
 */
export async function fetchOversizedImageAsJpeg(safeUrl, originalError, signal, {
  cap = 12 * 1024 * 1024,
  // 与音频/视频通道同一个 64MB 上限：整包读内存 + 解压/抽帧的峰值已经够高。
  largeCap = 64 * 1024 * 1024
} = {}) {
  if (!OVERSIZE_LIMIT_RE.test(String(originalError?.message ?? ''))) throw originalError;
  const ffmpegPath = await resolveFfmpeg();
  if (!ffmpegPath) {
    throw new Error(`${originalError.message}；图片超过 ${Math.round(cap / 1024 / 1024)} MiB 且系统未安装 ffmpeg，无法自动降采样（安装 ffmpeg 后即可支持超大图）`);
  }
  let buffer;
  let contentType;
  try {
    ({ buffer, contentType } = await safeFetchBinary(safeUrl, largeCap, signal));
  } catch (error) {
    // 二次拉取被中止（时间窗关闭/手动停止）时如实抛中止，别伪装成超限错误
    if (signal?.aborted || error?.name === 'AbortError') throw error;
    throw originalError; // 其他二次拉取失败：原始超限错误更贴近真相
  }
  if (!buffer?.length || !/^image\//i.test(String(contentType || ''))) throw originalError;
  // 动图走帧条（与常规 GIF 路径同一口径，别只给模型一帧）；其他图按尺寸降采样
  let vf = "scale='min(2048,iw)':-2";
  if (/^image\/gif/i.test(String(contentType || ''))) {
    vf = gifStripVf(await countGifFrames(ffmpegPath, buffer, signal));
  }
  const jpeg = await runFfmpeg(ffmpegPath, buffer, vf, signal);
  return { buffer: jpeg, contentType: 'image/jpeg' };
}

/** 把视觉接口不认的静图格式（AVIF/HEIC/BMP…）转成 JPEG；ffmpeg 缺失时抛带指引的错误。 */
export async function convertStillImageToJpeg(buffer, signal, { maxDimension = 2048 } = {}) {
  signal?.throwIfAborted();
  const ffmpegPath = await resolveFfmpeg();
  if (!ffmpegPath) {
    throw new Error('系统未安装 ffmpeg，无法把该图片转成视觉接口支持的 JPEG');
  }
  return runFfmpeg(ffmpegPath, buffer, `scale='min(${maxDimension},iw)':-2`, signal);
}

/** 数 GIF 总帧数：-f null 全量解一遍，取 stderr 末尾 progress 的 frame= N。
 * 数不出（异常流/超时/中止）返回 null，由调用方退回"取前 4 帧"的保底滤镜。 */
async function countGifFrames(ffmpegPath, buffer, signal) {
  signal?.throwIfAborted();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-ffmpeg-'));
  const inputPath = path.join(workDir, 'input');
  const cleanup = () => { try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* 尽力清理 */ } };
  let child;
  try {
    fs.writeFileSync(inputPath, buffer);
  } catch {
    cleanup();
    return null;
  }
  return new Promise((resolve) => {
    let stderr = '';
    let settled = false;
    let timer = null;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { child.kill(); } catch { /* 已退出 */ }
      cleanup();
      resolve(value);
    };
    const onAbort = () => settle(null);
    try {
      child = spawn(ffmpegPath, [
        '-hide_banner', '-i', inputPath,
        '-map', '0:v:0', '-f', 'null', '-'
      ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch {
      cleanup();
      resolve(null);
      return;
    }
    timer = setTimeout(() => settle(null), 30000);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });
    child.on('error', () => settle(null));
    child.on('close', () => {
      const matches = [...stderr.matchAll(/frame=\s*(\d+)/g)];
      const total = matches.length ? parseInt(matches[matches.length - 1][1], 10) : 0;
      settle(total > 0 ? total : null);
    });
  });
}

/**
 * GIF 帧条滤镜：按帧序号均匀采样 4 帧拼 2x2，tpad 克隆尾帧保证不足 4 帧也满格。
 * 旧口径 fps=2 按时间轴采样，行为完全由时长决定：≤0.2s 采 0 帧整单失败、
 * 0.3~1.9s 采 1~3 帧 tile 补黑格、≥2s 只见开头 1.5s——本机与服务器双实测确认。
 * 帧序号步长对帧率/时长免疫；数不出总帧数时退回"前 4 帧 + 克隆补格"，保底无黑格。
 */
function gifStripVf(frameCount) {
  const step = frameCount && frameCount > 4 ? Math.ceil(frameCount / 4) : 1;
  const select = step > 1 ? `select=not(mod(n\\,${step})),` : '';
  return `${select}scale=512:-2,tpad=stop_mode=clone:stop=3,tile=2x2`;
}

/**
 * GIF → JPEG 帧条（Issue 反馈：模型读不了 GIF——主流视觉网关不接受
 * image/gif，且动图的情绪信息在动作里，单帧会丢）。
 * 做法：先数总帧数，再按帧序号均匀采样 4 帧拼成 2x2 帧条输出单张 JPEG
 * （gifStripVf）；透明背景按 ffmpeg 默认合成（黑底）。
 * 返回 JPEG Buffer；ffmpeg 缺失或转换失败返回 null，由调用方回退原始 GIF。
 */
/**
 * 视频时长（秒）：ffprobe 拿不到就按 10 秒估 —— 只影响抽帧间隔，不影响"能不能看"。
 * ffprobe 与 ffmpeg 同目录（resolveFfmpeg 返回的路径直接换名字）。
 */
async function probeVideoSecondsFromFile(ffmpegPath, inputPath, signal) {
  signal?.throwIfAborted();
  // ffprobe 与 ffmpeg 同目录；resolveFfmpeg 可能给裸名字（靠 PATH 找），dirname 之后仍是裸名字 ✓
  const probePath = path.join(path.dirname(String(ffmpegPath) || ''), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe');
  try {
    const out = await new Promise((resolve) => {
      const child = spawn(probePath, [
        '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', inputPath
      ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      let text = '';
      // 三条出口都走 settle：timer/abort/close 只生效一次，并且一定摘掉 abort 监听
      // （ctx.signal 是整轮共享的，漏摘会在一轮里对多个视频抽帧时累积，2026-09-26 审查）
      let done = false;
      const settle = (value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const onAbort = () => { try { child.kill(); } catch { /* 已退出 */ } settle(''); };
      const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退出 */ } settle(''); }, 15000);
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (c) => { text = (text + c).slice(-200); });
      child.on('error', () => settle(''));
      child.on('close', () => settle(text));
    });
    const seconds = Number(String(out).trim());
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  } catch {
    return 0;
  }
}

/**
 * 极速 4 点关键帧抽帧拼 2×2：直接从本地文件 inputPath 用 input-side `-ss` 跳到 4 个时间点各解 1 帧并 xstack，
 * 彻底避免重复写盘与整条 1080p 视频逐帧软解导致手机 ARM64/proot 下 30s 超时。
 */
async function runFastVideoFrameStripFromFile(ffmpegPath, inputPath, seconds, signal) {
  signal?.throwIfAborted();
  const dur = Math.max(2, Math.min(600, seconds));
  const pts = [0.10, 0.35, 0.65, 0.88].map((r) => Math.max(0, (dur * r)).toFixed(2));
  const args = ['-hide_banner', '-loglevel', 'error'];
  for (const t of pts) args.push('-ss', t, '-i', inputPath);
  args.push(
    '-filter_complex',
    '[0:v]scale=320:-2:force_original_aspect_ratio=decrease,setsar=1[v0];'
      + '[1:v]scale=320:-2:force_original_aspect_ratio=decrease,setsar=1[v1];'
      + '[2:v]scale=320:-2:force_original_aspect_ratio=decrease,setsar=1[v2];'
      + '[3:v]scale=320:-2:force_original_aspect_ratio=decrease,setsar=1[v3];'
      + '[v0][v1][v2][v3]xstack=inputs=4:layout=0_0|w0_0|0_h0|w0_h0[out]',
    '-map', '[out]',
    '-frames:v', '1',
    '-q:v', '5',
    '-f', 'image2pipe',
    '-vcodec', 'mjpeg',
    'pipe:1'
  );
  const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let stderr = '';
    let settled = false;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { child.kill(); } catch { /* 已退出 */ }
      fn(value);
    };
    const onAbort = () => settle(reject, new Error('已中止'));
    const timer = setTimeout(() => settle(reject, new Error('ffmpeg 快速抽帧超时（25 秒）')), 25000);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-2000); });
    child.on('error', (err) => settle(reject, err));
    child.on('close', (code) => {
      const out = Buffer.concat(chunks);
      if (code === 0 && out.length) settle(resolve, out);
      else settle(reject, new Error(`fast-strip exit=${code} ${stderr.trim().split('\n').pop() || ''}`));
    });
  });
}

/**
 * 本地视频文件直接抽帧（零内存整包读入、零重复落盘）：
 * 1) 仅当 ffprobe 实测时长 >= 2s 时才走 4 点快速 -ss 抽帧（杜绝时长未知时盲猜 10s 越界）；
 * 2) 回退常规 fps 滤镜必带 tpad=stop_mode=clone:stop=3（彻底消灭短视频不足 4 帧时 tile=2x2 静默 exit 0 输出 0 字节）；
 * 3) 最终单帧保底（scale=640:-2），宁可给模型看 1 帧清晰画面也绝不无故整条失败。
 */
export async function convertLocalVideoToFrameStrip(inputPath, signal) {
  const ffmpegPath = await resolveFfmpeg();
  if (!ffmpegPath) return null;
  try {
    const probed = await probeVideoSecondsFromFile(ffmpegPath, inputPath, signal);
    if (probed >= 2) {
      try {
        const fastJpeg = await runFastVideoFrameStripFromFile(ffmpegPath, inputPath, probed, signal);
        if (fastJpeg?.length) return fastJpeg;
      } catch (fastErr) {
        if (signal?.aborted) throw fastErr;
        try { console.warn('[video-strip] 快速4点抽帧失败，回退常规抽帧:', String(fastErr?.message ?? fastErr)); } catch {}
      }
    }
    const seconds = probed > 0 ? probed : 8;
    const rate = 4 / Math.max(1, Math.min(600, seconds));
    const vf = `fps=${rate.toFixed(6)},scale=320:-2,tpad=stop_mode=clone:stop=3,tile=2x2`;
    try {
      const jpeg = await runFfmpegOnFile(ffmpegPath, inputPath, vf, signal);
      if (jpeg?.length) return jpeg;
    } catch (stripErr) {
      if (signal?.aborted) throw stripErr;
      try { console.warn('[video-strip] 常规4宫格抽帧失败，回退单帧保底:', String(stripErr?.message ?? stripErr)); } catch {}
    }
    const single = await runFfmpegOnFile(ffmpegPath, inputPath, "scale='min(640,iw)':-2", signal, { timeoutMs: 25000 });
    return single?.length ? single : null;
  } catch (error) {
    if (signal?.aborted) throw error;
    try { console.warn('[video-strip] 抽帧失败:', String(error?.message ?? error)); } catch {}
    return null;
  }
}

/**
 * 内存视频 Buffer → JPEG 帧条（仅落盘一次到 os.tmpdir 供全流程复用，避免连续 3 次 writeFileSync）。
 */
export async function convertVideoToFrameStrip(buffer, signal) {
  const ffmpegPath = await resolveFfmpeg();
  if (!ffmpegPath) return null;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-vbuf-'));
  const inputPath = path.join(workDir, 'input');
  try {
    fs.writeFileSync(inputPath, buffer);
    return await convertLocalVideoToFrameStrip(inputPath, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    try { console.warn('[video-strip] 抽帧失败:', String(error?.message ?? error)); } catch {}
    return null;
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* 尽力清理 */ }
  }
}

export async function convertGifToStillStrip(buffer, signal) {
  const ffmpegPath = await resolveFfmpeg();
  if (!ffmpegPath) return null;
  try {
    const frameCount = await countGifFrames(ffmpegPath, buffer, signal);
    const jpeg = await runFfmpeg(ffmpegPath, buffer, gifStripVf(frameCount), signal);
    if (!jpeg?.length) return null;
    return jpeg;
  } catch {
    return null;
  }
}
