/**
 * [layer: environment] 基于数据目录硬链接的原子单实例排他锁（取代全机 /proc 扫杀）：
 * - 使用 fs.linkSync 保证 POSIX ext4 上的原子抢锁；
 * - 若发现旧锁记录的 PID 已不存在（ESRCH），自动安全清理陈旧锁并重试；
 * - 严格按数据目录隔离，同机运行多个独立 Whale 实例互不干扰、绝不误杀。
 */
import fs from 'node:fs';
import path from 'node:path';

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function readLockOwner(lockFile) {
  try {
    const raw = fs.readFileSync(lockFile, 'utf8').trim();
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const obj = JSON.parse(raw);
      return { pid: Number(obj?.pid) || 0, startedAt: Number(obj?.startedAt) || 0, tag: String(obj?.tag || '') };
    }
    return { pid: Number(raw) || 0, startedAt: 0, tag: '' };
  } catch {
    return null;
  }
}

export function acquireInstanceLock(lockFile, { pid = process.pid, tag = 'whale' } = {}) {
  const dir = path.dirname(lockFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${lockFile}.${pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify({ pid, tag, startedAt: Date.now() }) + '\n';

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.writeFileSync(tmp, payload, { mode: 0o600, flag: 'wx' });
      try {
        fs.linkSync(tmp, lockFile);
        return { acquired: true, ownerPid: pid, lockFile };
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
        const owner = readLockOwner(lockFile);
        if (owner && owner.pid === pid) {
          return { acquired: true, ownerPid: pid, lockFile };
        }
        if (owner && isPidAlive(owner.pid)) {
          return { acquired: false, ownerPid: owner.pid, owner };
        }
        // 陈旧锁（对应进程已死）→ 清理后重试抢锁
        try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
      }
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
  const owner = readLockOwner(lockFile);
  return { acquired: false, ownerPid: owner?.pid || 0, owner };
}

export function releaseInstanceLock(lockFile, pid = process.pid) {
  try {
    const owner = readLockOwner(lockFile);
    if (!owner || owner.pid === pid || !isPidAlive(owner.pid)) {
      fs.unlinkSync(lockFile);
    }
  } catch { /* ignore */ }
}
