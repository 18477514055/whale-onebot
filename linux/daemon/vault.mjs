/**
 * [layer: shell-linux] Linux 宿主机本地凭据保险箱（AES-256-GCM + 0600 权限，零第三方依赖）。
 *
 * 设计对齐需求报告 L8：
 * - 默认使用 AES-256-GCM 加密落盘于 <WHALE_HOME>/secrets/vault.enc（文件权限 0600，目录权限 0700）；
 * - 主密钥由机器稳定指纹（/etc/machine-id 或 WHALE_VAULT_SEED）+ 独立随机盐经 scrypt 派生；
 * - 可选检测桌面环境 libsecret（secret-tool），在无桌面 / systemd / WSL2 环境下无缝回退纯文件保险箱；
 * - 任何状态/诊断/日志接口严禁回显明文凭据。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const VAULT_VERSION = 1;
const AAD = Buffer.from('whale-linux-vault-v1', 'utf8');

function ensureDir0700(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
}

function writeFile0600(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch {}
}

function readMachineSeed(overrideSeed) {
  if (overrideSeed && String(overrideSeed).trim()) return String(overrideSeed).trim();
  if (process.env.WHALE_VAULT_SEED && process.env.WHALE_VAULT_SEED.trim()) {
    return process.env.WHALE_VAULT_SEED.trim();
  }
  const candidates = ['/etc/machine-id', '/var/lib/dbus/machine-id'];
  for (const p of candidates) {
    try {
      const s = fs.readFileSync(p, 'utf8').trim();
      if (s.length >= 16) return `mid:${s}`;
    } catch {}
  }
  return `host:${os.hostname()}:${os.userInfo().username}:${os.homedir()}`;
}

export function hasLibsecret() {
  if (process.platform !== 'linux') return false;
  try {
    execFileSync('which', ['secret-tool'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export class CredentialVault {
  constructor(secretsDir, options = {}) {
    this.dir = path.resolve(secretsDir);
    this.saltPath = path.join(this.dir, 'vault.salt');
    this.vaultPath = path.join(this.dir, 'vault.enc');
    this.seed = readMachineSeed(options.seed);
    this._key = null;
    ensureDir0700(this.dir);
  }

  _deriveKey() {
    if (this._key) return this._key;
    let salt;
    if (fs.existsSync(this.saltPath)) {
      salt = fs.readFileSync(this.saltPath);
    } else {
      salt = crypto.randomBytes(32);
      writeFile0600(this.saltPath, salt);
    }
    this._key = crypto.scryptSync(this.seed, salt, 32, { N: 16384, r: 8, p: 1 });
    return this._key;
  }

  _readMap() {
    if (!fs.existsSync(this.vaultPath)) return {};
    const raw = JSON.parse(fs.readFileSync(this.vaultPath, 'utf8'));
    if (!raw || raw.v !== VAULT_VERSION || !raw.iv || !raw.tag || !raw.ct) {
      throw new Error('Corrupted vault format');
    }
    const key = this._deriveKey();
    const iv = Buffer.from(raw.iv, 'base64');
    const tag = Buffer.from(raw.tag, 'base64');
    const ct = Buffer.from(raw.ct, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plain);
    return parsed && typeof parsed === 'object' ? parsed : {};
  }

  _writeMap(map) {
    const key = this._deriveKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(AAD);
    const plain = Buffer.from(JSON.stringify(map), 'utf8');
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    const envelope = {
      v: VAULT_VERSION,
      alg: 'aes-256-gcm',
      updatedAt: Date.now(),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ct: ct.toString('base64')
    };
    writeFile0600(this.vaultPath, JSON.stringify(envelope, null, 2));
  }

  get(slot) {
    const map = this._readMap();
    return Object.prototype.hasOwnProperty.call(map, slot) ? map[slot] : null;
  }

  set(slot, value) {
    const map = this._readMap();
    map[slot] = value;
    this._writeMap(map);
    return true;
  }

  delete(slot) {
    const map = this._readMap();
    if (!Object.prototype.hasOwnProperty.call(map, slot)) return false;
    delete map[slot];
    this._writeMap(map);
    return true;
  }

  listSlots() {
    return Object.keys(this._readMap()).sort();
  }

  /** 获取或生成指定槽位的强随机令牌（例如公网暴露 Daemon 时的 Bearer Token）。 */
  getOrCreateToken(slot = 'daemon:token', bytes = 24) {
    const existing = this.get(slot);
    if (typeof existing === 'string' && existing.length >= 24) return existing;
    const token = crypto.randomBytes(bytes).toString('base64url');
    this.set(slot, token);
    return token;
  }

  /** 返回可安全展示给 UI / CLI 的脱敏摘要（绝不含任何明文）。 */
  summary() {
    const slots = this.listSlots();
    let mode = null;
    try {
      if (fs.existsSync(this.vaultPath)) mode = (fs.statSync(this.vaultPath).mode & 0o777).toString(8);
    } catch {}
    return {
      backend: 'aes-256-gcm-file',
      libsecretAvailable: hasLibsecret(),
      vaultPath: this.vaultPath,
      fileMode: mode,
      slotCount: slots.length,
      slots
    };
  }
}
