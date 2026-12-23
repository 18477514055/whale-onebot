// [layer: shell-android] 健康事件落盘 worker（独立进程，D290 §5）
//
// 为什么要独立进程：用户要求「不设容量上限」+「不要拖累机器人运转」。
// 主循环只做 eventLog.emit()（内存 push），落盘由本进程批量 append。
//
// ★ 进程身份白名单（必须与 ContainerService.purgeStale 同批上线）：
//   命令行含 `--whale-health-writer`，因此不会被「cmdline 含 container-bot.mjs 就 kill」误杀。
//   注意：本文件名刻意**不含** container-bot.mjs 字样。
//
// 协议：{ t:'lines'|'traffic', batchId, lines:[string,...] } 每批只回一条同 batchId 的响应。
//       ack/ack-traffic 表示整批 append 完成（不代表 fsync），失败只回 write-failed。
//       按天分文件，永不删除历史文件（用户明确不设上限）。
//
// 无外部依赖，ESM，Node >= 24。

import fs from 'node:fs';
import path from 'node:path';

const FLAG = '--whale-health-writer';

function parseArgs(argv) {
  const i = argv.indexOf(FLAG);
  const dir = i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--')
    ? argv[i + 1]
    : path.join(process.cwd(), 'qq-state', 'health');
  return { dir };
}

const { dir } = parseArgs(process.argv.slice(2));
let outDir = dir;
try { fs.mkdirSync(outDir, { recursive: true }); } catch { /* 父目录不可写时下面会报 WRITER_DEGRADED */ }

let currentDay = '';
let fd = null;
let trafficDay = '';
let trafficFd = null;
let writtenLines = 0;
let writtenBytes = 0;
let trafficWrittenLines = 0;
let failedWrites = 0;

function dayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function ensureFd() {
  const day = dayKey();
  if (fd !== null && day === currentDay) return fd;
  if (fd !== null) { try { fs.closeSync(fd); } catch {} fd = null; }
  currentDay = day;
  const file = path.join(outDir, `events-${day}.jsonl`);
  fd = fs.openSync(file, 'a');
  return fd;
}

function ensureTrafficFd() {
  const day = dayKey();
  if (trafficFd !== null && day === trafficDay) return trafficFd;
  if (trafficFd !== null) { try { fs.closeSync(trafficFd); } catch {} trafficFd = null; }
  trafficDay = day;
  const file = path.join(outDir, `traffic-${day}.jsonl`);
  trafficFd = fs.openSync(file, 'a');
  return trafficFd;
}

function appendLines({ t, batchId: id, lines }) {
  const track = t === 'traffic' ? 'traffic' : 'events';
  const batchId = typeof id === 'string' || typeof id === 'number' ? id : null;
  try {
    if (!Array.isArray(lines) || !lines.every(line => typeof line === 'string')) {
      throw new TypeError('invalid writer batch');
    }
    if (lines.length) {
      const target = track === 'traffic' ? ensureTrafficFd() : ensureFd();
      // 短写可能停在 UTF-8 字符中间；只按已写字节推进，零进度不能自旋或报成功。
      const payload = Buffer.from(lines.join('\n') + '\n');
      for (let offset = 0; offset < payload.length;) {
        const n = fs.writeSync(target, payload, offset, payload.length - offset);
        if (!Number.isInteger(n) || n <= 0 || n > payload.length - offset) throw new Error('invalid write count');
        offset += n;
      }
      writtenBytes += payload.length;
    }
    if (track === 'traffic') {
      trafficWrittenLines += lines.length;
      return { t: 'ack-traffic', batchId, n: lines.length, trafficWrittenLines, writtenBytes };
    }
    writtenLines += lines.length;
    return { t: 'ack', batchId, n: lines.length, writtenLines, writtenBytes };
  } catch {
    failedWrites += 1;
    // 路径、原文和底层错误信息均不回传。
    return { t: 'write-failed', batchId, track, failedWrites };
  }
}

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'lines' || msg.t === 'traffic') {
    const reply = appendLines(msg);
    process.send?.(reply);
    return;
  }
  if (msg.t === 'rotate') {
    try { if (fd !== null) { fs.closeSync(fd); fd = null; currentDay = ''; } } catch {}
    try { if (trafficFd !== null) { fs.closeSync(trafficFd); trafficFd = null; trafficDay = ''; } } catch {}
    process.send?.({ t: 'rotated' });
    return;
  }
  if (msg.t === 'stats') {
    process.send?.({
      t: 'stats', outDir, currentDay, writtenLines, trafficWrittenLines, writtenBytes, failedWrites,
      files: (() => { try { return fs.readdirSync(outDir).filter((n) => n.endsWith('.jsonl')).length; } catch { return -1; } })()
    });
    return;
  }
  if (msg.t === 'ping') process.send?.({ t: 'pong', pid: process.pid });
});

// 父进程（proot 带 --kill-on-exit）退出时随之退出，不留孤儿。
process.on('disconnect', () => {
  try { if (fd !== null) fs.closeSync(fd); } catch {}
  try { if (trafficFd !== null) fs.closeSync(trafficFd); } catch {}
  process.exit(0);
});
process.on('SIGTERM', () => {
  try { if (fd !== null) fs.closeSync(fd); } catch {}
  try { if (trafficFd !== null) fs.closeSync(trafficFd); } catch {}
  process.exit(0);
});

process.send?.({ t: 'ready', outDir, pid: process.pid, flag: FLAG });

// 兜底：若 15 分钟没有任何流量，也主动退出，避免父进程异常时留一个空转进程。
// （父进程会用 WRITER_DEGRADED 事件记录并重启它。）
const idleLimitMs = 15 * 60 * 1000;
let lastActivity = Date.now();
process.on('message', () => { lastActivity = Date.now(); });
setInterval(() => {
  if (Date.now() - lastActivity > idleLimitMs) {
    try { if (fd !== null) fs.closeSync(fd); } catch {}
    try { if (trafficFd !== null) fs.closeSync(trafficFd); } catch {}
    process.exit(0);
  }
}, 60_000).unref?.();
