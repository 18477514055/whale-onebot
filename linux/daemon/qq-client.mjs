/**
 * [layer: shell-linux] Linux 官方 QQ .deb 管理器（自动按架构拉取官方 linuxConfig.js + 免 root 解包 + /opt/QQ 复用 + ldd 依赖体检）。
 *
 * 设计对齐需求报告 L11 / L18：
 * - 官方配置源：https://cdn-go.cn/qq-web/im.qq.com_new/latest/rainbow/linuxConfig.js
 * - 按当前架构自动选择 x64DownloadUrl（x86_64）或 armDownloadUrl（arm64）
 * - 纯 Node 解析 ar 归档并提取 data.tar.{xz,zst,gz} 到 <WHALE_HOME>/qq-client/（免 root / 免 dpkg）
 * - 同时支持直接复用本机已安装的 /opt/QQ 或手动导入本地 .deb 文件
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';

export const OFFICIAL_QQ_CONFIG_URL =
  'https://cdn-go.cn/qq-web/im.qq.com_new/latest/rainbow/linuxConfig.js';
export const OFFICIAL_WIN_QQ_CONFIG_URL =
  'https://cdn-go.cn/qq-web/im.qq.com_new/latest/rainbow/windowsConfig.js';

const WIN_REQUIRED_DLLS = [
  'LightQuic.dll',
  'crypto.dll',
  'ssl.dll',
  'libvips-42.dll',
  'QBar.dll',
  'avif_convert.dll',
  'broadcast_ipc.dll',
  'opencv.dll',
  'ncnn.dll'
];

function extractBalancedJsonObject(str, fromIndex = 0) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  for (let i = fromIndex; i < str.length; i++) {
    const ch = str[i];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; continue; }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && start >= 0) {
        return str.slice(start, i + 1);
      }
    }
  }
  return '';
}

export function parseLinuxQqConfig(jsText) {
  const str = String(jsText || '');
  // 真实腾讯 rainbow/linuxConfig.js 外层包着 ;(function(){ var params = { ... }; ... })()
  const paramsMatch = /var\s+params\s*=\s*/.exec(str);
  const jsonText = paramsMatch
    ? extractBalancedJsonObject(str, paramsMatch.index + paramsMatch[0].length)
    : extractBalancedJsonObject(str, 0);
  if (!jsonText) throw new Error('Invalid linuxConfig.js payload');
  const json = JSON.parse(jsonText);
  const pickUrl = (field, key) => {
    if (!field) return '';
    if (typeof field === 'string') return field;
    if (typeof field === 'object') return String(field[key] || '');
    return '';
  };
  return {
    version: String(json.version || ''),
    updateDate: String(json.updateDate || ''),
    x64DownloadUrl: pickUrl(json.x64DownloadUrl, 'deb'),
    armDownloadUrl: pickUrl(json.armDownloadUrl, 'deb'),
    x64AppImageUrl: String(json.x64AppImageUrl || pickUrl(json.x64DownloadUrl, 'appimage') || ''),
    armAppImageUrl: String(json.armAppImageUrl || pickUrl(json.armDownloadUrl, 'appimage') || ''),
    raw: json
  };
}

export function selectOfficialDebUrl(config, arch = process.arch) {
  const isArm = arch === 'arm64' || arch === 'aarch64';
  const url = isArm ? config.armDownloadUrl : config.x64DownloadUrl;
  if (!url || !/^https?:\/\//i.test(url)) {
    throw new Error(`No official .deb URL available for arch=${arch}`);
  }
  return url;
}

const BROWSER_DL_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

function httpGetBuffer(url, redirects = 0) {
  if (redirects > 5) return Promise.reject(new Error('Too many redirects'));
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http;
    const req = client.get(url, { headers: { 'User-Agent': BROWSER_DL_UA }, timeout: 20000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return resolve(httpGetBuffer(next, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} fetching ${url}`));
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('timeout', () => { req.destroy(new Error('HTTP timeout')); });
    req.on('error', reject);
  });
}

function httpDownloadFile(url, destFile, onProgress, redirects = 0) {
  if (redirects > 5) return Promise.reject(new Error('Too many redirects'));
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https:') ? https : http;
    const req = client.get(url, { headers: { 'User-Agent': BROWSER_DL_UA }, timeout: 30000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return resolve(httpDownloadFile(next, destFile, onProgress, redirects + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} downloading ${url}`));
      }
      const total = Number(res.headers['content-length'] || 0);
      let downloaded = 0;
      fs.mkdirSync(path.dirname(destFile), { recursive: true });
      const tmp = `${destFile}.part`;
      const out = fs.createWriteStream(tmp);
      res.on('data', (chunk) => {
        downloaded += chunk.length;
        if (onProgress) onProgress({ downloaded, total });
      });
      res.pipe(out);
      out.on('finish', () => {
        out.close(() => {
          fs.renameSync(tmp, destFile);
          resolve({ file: destFile, bytes: downloaded });
        });
      });
      out.on('error', (err) => {
        try { fs.unlinkSync(tmp); } catch {}
        reject(err);
      });
    });
    req.on('timeout', () => { req.destroy(new Error('Download timeout')); });
    req.on('error', reject);
  });
}

/**
 * 纯 Node 解析 Debian `.deb`（POSIX ar 归档），列出全部成员并提取 `data.tar.*`。
 * 不依赖 root 权限或系统 `dpkg-deb` / `ar` 命令。
 */
export function extractDataTarFromDeb(debPath, outDir) {
  const fd = fs.openSync(debPath, 'r');
  try {
    const magic = Buffer.alloc(8);
    if (fs.readSync(fd, magic, 0, 8, 0) !== 8 || magic.toString('ascii') !== '!<arch>\n') {
      throw new Error('Not a valid Debian .deb (ar) archive');
    }
    const stat = fs.fstatSync(fd);
    let offset = 8;
    const header = Buffer.alloc(60);
    while (offset + 60 <= stat.size) {
      if (fs.readSync(fd, header, 0, 60, offset) !== 60) break;
      const rawName = header.subarray(0, 16).toString('ascii').trim().replace(/\/$/, '');
      const size = Number(header.subarray(48, 58).toString('ascii').trim());
      const endMagic = header.subarray(58, 60).toString('ascii');
      if (endMagic !== '`\n' || !Number.isFinite(size) || size < 0) {
        throw new Error(`Malformed ar header at offset ${offset}`);
      }
      const dataStart = offset + 60;
      if (rawName.startsWith('data.tar')) {
        fs.mkdirSync(outDir, { recursive: true });
        const outFile = path.join(outDir, rawName);
        const outFd = fs.openSync(outFile, 'w');
        try {
          const buf = Buffer.allocUnsafe(256 * 1024);
          let remaining = size;
          let pos = dataStart;
          while (remaining > 0) {
            const toRead = Math.min(buf.length, remaining);
            const n = fs.readSync(fd, buf, 0, toRead, pos);
            if (n <= 0) throw new Error('Unexpected EOF reading data.tar');
            fs.writeSync(outFd, buf, 0, n);
            pos += n;
            remaining -= n;
          }
        } finally {
          fs.closeSync(outFd);
        }
        return { tarPath: outFile, memberName: rawName, size };
      }
      offset = dataStart + size + (size % 2);
    }
    throw new Error('No data.tar.* member found in .deb');
  } finally {
    fs.closeSync(fd);
  }
}

export async function unpackDebRootless(debPath, targetDir) {
  const stageDir = path.join(targetDir, '.stage-unpack');
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });
  const { tarPath, memberName } = extractDataTarFromDeb(debPath, stageDir);
  // 等待写流刷盘（extractDataTarFromDeb 用同步读写转异步流时保险等待 close）
  await new Promise((r) => setTimeout(r, 80));

  const extractRoot = path.join(targetDir, '.extract-tmp');
  fs.rmSync(extractRoot, { recursive: true, force: true });
  fs.mkdirSync(extractRoot, { recursive: true });

  const tarArgs = ['-xf', tarPath, '-C', extractRoot];
  if (memberName.endsWith('.zst')) {
    // 部分精简系统需显式 --zstd 或 zstdcat
    try {
      execFileSync('tar', ['--zstd', ...tarArgs], { stdio: 'pipe' });
    } catch {
      execFileSync('tar', tarArgs, { stdio: 'pipe' });
    }
  } else {
    execFileSync('tar', tarArgs, { stdio: 'pipe' });
  }

  const qqAppSrc = path.join(extractRoot, 'opt', 'QQ', 'resources', 'app');
  if (!fs.existsSync(path.join(qqAppSrc, 'wrapper.node'))) {
    throw new Error('Unpacked .deb does not contain opt/QQ/resources/app/wrapper.node');
  }
  const finalOptQq = path.join(targetDir, 'opt', 'QQ');
  fs.mkdirSync(path.dirname(finalOptQq), { recursive: true });
  fs.rmSync(finalOptQq, { recursive: true, force: true });
  fs.renameSync(path.join(extractRoot, 'opt', 'QQ'), finalOptQq);
  fs.rmSync(extractRoot, { recursive: true, force: true });
  fs.rmSync(stageDir, { recursive: true, force: true });

  return inspectQqAppDir(path.join(finalOptQq, 'resources', 'app'));
}

export function parseWindowsQqConfig(jsText) {
  const str = String(jsText || '');
  const paramsMatch = /var\s+params\s*=\s*/.exec(str);
  const jsonText = paramsMatch
    ? extractBalancedJsonObject(str, paramsMatch.index + paramsMatch[0].length)
    : extractBalancedJsonObject(str, 0);
  if (!jsonText) throw new Error('Invalid windowsConfig.js payload');
  const json = JSON.parse(jsonText);
  return {
    version: String(json.version || ''),
    updateDate: String(json.updateDate || ''),
    ntDownloadX64Url: String(json.ntDownloadX64Url || ''),
    ntDownloadUrl: String(json.ntDownloadUrl || ''),
    ntDownloadARMUrl: String(json.ntDownloadARMUrl || ''),
    raw: json
  };
}

export function selectOfficialWindowsExeUrl(config) {
  const url = String(config?.ntDownloadX64Url || config?.ntDownloadUrl || '');
  if (!url || !/^https?:\/\//i.test(url)) {
    throw new Error('No official Windows x64 QQNT .exe URL available');
  }
  return url;
}

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32Buf(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** 校验 7z 32 字节 StartHeader（版本 + CRC32 + 精确归档长度），过滤 .exe 中偶发命中的伪魔数并避免截入尾部垃圾数据。 */
export function validate7zStartHeader(hdr, offset, fileSize) {
  if (!hdr || hdr.length < 32) return { valid: false };
  if (hdr[0] !== 0x37 || hdr[1] !== 0x7a || hdr[2] !== 0xbc || hdr[3] !== 0xaf || hdr[4] !== 0x27 || hdr[5] !== 0x1c) {
    return { valid: false };
  }
  if (hdr[6] !== 0x00 || hdr[7] > 0x0f) return { valid: false };
  const expectedCrc = hdr.readUInt32LE(8);
  const actualCrc = crc32Buf(hdr.subarray(12, 32));
  if (expectedCrc !== actualCrc) return { valid: false };
  const nextHeaderOffset = hdr.readBigUInt64LE(12);
  const nextHeaderSize = hdr.readBigUInt64LE(20);
  const totalSize = 32n + nextHeaderOffset + nextHeaderSize;
  if (totalSize <= 32n || BigInt(offset) + totalSize > BigInt(fileSize)) return { valid: false };
  const exactSize = Number(totalSize);
  if (!Number.isSafeInteger(exactSize) || exactSize <= 32) return { valid: false };
  return { valid: true, exactSize };
}

function find7zBinary() {
  const cands = process.platform === 'win32'
    ? [
      '7z.exe',
      '7za.exe',
      'C:\\Program Files\\7-Zip\\7z.exe',
      'C:\\Program Files (x86)\\7-Zip\\7z.exe'
    ]
    : ['7z', '7za', '7zz'];
  for (const bin of cands) {
    if ((bin.includes('\\') || bin.includes('/')) && !fs.existsSync(bin)) continue;
    try {
      execFileSync(bin, ['i'], { stdio: 'ignore', timeout: 5000 });
      return bin;
    } catch {}
  }
  return '';
}

function list7zEntriesWith7zBin(bin7z, archivePath) {
  const out = execFileSync(bin7z, ['l', '-slt', '-ba', archivePath], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const entries = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^Path\s*=\s*(.+)$/.exec(line.trim());
    if (m && m[1]) entries.push(m[1].trim());
  }
  return entries;
}

/**
 * 纯 Node 扫描腾讯官方 Windows QQNT 安装包（.exe）中内嵌的 7z 归档偏移（魔数 37 7A BC AF 27 1C），
 * 校验 32 字节 StartHeader CRC32 与精确长度，提取体积最大的有效主资源 7z 段到指定目录（免安装、零第三方工具）。
 */
export function extractEmbedded7zFromExe(exePath, outDir) {
  const sig = Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]);
  const stat = fs.statSync(exePath);
  const fd = fs.openSync(exePath, 'r');
  const offsets = [];
  try {
    const chunkSize = 4 * 1024 * 1024;
    const overlap = sig.length - 1;
    const buf = Buffer.allocUnsafe(chunkSize + overlap);
    let filePos = 0;
    let carryLen = 0;
    while (filePos < stat.size) {
      const toRead = Math.min(chunkSize, stat.size - filePos);
      const n = fs.readSync(fd, buf, carryLen, toRead, filePos);
      if (n <= 0) break;
      const total = carryLen + n;
      let idx = 0;
      while ((idx = buf.indexOf(sig, idx)) !== -1 && idx + sig.length <= total) {
        offsets.push(filePos - carryLen + idx);
        idx += sig.length;
      }
      if (total >= overlap) {
        buf.copy(buf, 0, total - overlap, total);
        carryLen = overlap;
      } else {
        carryLen = total;
      }
      filePos += n;
    }
    if (offsets.length === 0) {
      throw new Error('No embedded 7z archive found inside Windows QQ installer .exe');
    }
    const hdrBuf = Buffer.allocUnsafe(32);
    const validatedSegments = [];
    for (const start of offsets) {
      if (start + 32 > stat.size) continue;
      const rn = fs.readSync(fd, hdrBuf, 0, 32, start);
      if (rn < 32) continue;
      const check = validate7zStartHeader(hdrBuf, start, stat.size);
      if (check.valid) {
        validatedSegments.push({ start, end: start + check.exactSize, size: check.exactSize, validated: true });
      }
    }
    // 优先选取通过 StartHeader CRC32 校验的最大主包；极端情况下回退到相邻偏移切段
    const segments = validatedSegments.length > 0
      ? validatedSegments
      : offsets.map((start, i) => ({
        start,
        end: i + 1 < offsets.length ? offsets[i + 1] : stat.size,
        validated: false
      })).map((s) => ({ ...s, size: s.end - s.start }));
    segments.sort((a, b) => b.size - a.size);
    const mainSeg = segments[0];

    fs.mkdirSync(outDir, { recursive: true });
    const out7z = path.join(outDir, `qqnt-payload-${mainSeg.start}.7z`);
    const outFd = fs.openSync(out7z, 'w');
    try {
      const copyBuf = Buffer.allocUnsafe(1024 * 1024);
      let pos = mainSeg.start;
      let rem = mainSeg.size;
      while (rem > 0) {
        const take = Math.min(copyBuf.length, rem);
        const r = fs.readSync(fd, copyBuf, 0, take, pos);
        if (r <= 0) break;
        fs.writeSync(outFd, copyBuf, 0, r);
        pos += r;
        rem -= r;
      }
    } finally {
      fs.closeSync(outFd);
    }
    return {
      archivePath: out7z,
      offset: mainSeg.start,
      size: mainSeg.size,
      segmentCount: segments.length,
      headerValidated: Boolean(mainSeg.validated)
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 免安装解包 Windows 官方 QQNT `.exe`：
 * 扫描并切出内嵌主 7z 段 → 优先调用 Windows 内置 `tar.exe`（bsdtar 原生支持 7z），失败时自动回退至 `7z.exe`/`7za.exe`
 * 解出 `wrapper.node`、`package.json` 及全部所需依赖 DLL（不写入注册表、不污染系统安装目录、绝不保留原版 QQNT.dll）。
 */
export async function unpackWindowsExeRootless(exePath, targetDir) {
  const stageDir = path.join(targetDir, '.stage-win-unpack');
  const extractDir = path.join(targetDir, '.extract-win-tmp');
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.mkdirSync(extractDir, { recursive: true });

  const { archivePath } = extractEmbedded7zFromExe(exePath, stageDir);
  const tarCmd = process.platform === 'win32' ? 'tar.exe' : 'tar';

  // 先列目录（优先 tar.exe，不支持 7z 时自动回退到 7z.exe / 7za.exe）
  let extractor = 'tar';
  let bin7z = '';
  let entries = [];
  try {
    const listText = execFileSync(tarCmd, ['-tf', archivePath], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    entries = listText.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch (tarErr) {
    bin7z = find7zBinary();
    if (!bin7z) {
      throw new Error(`tar 无法读取 7z 归档且系统未找到 7z/7za 兜底工具：${tarErr?.message || tarErr}`);
    }
    extractor = '7z';
    entries = list7zEntriesWith7zBin(bin7z, archivePath);
  }
  const wanted = [];
  let wrapperEntry = '';
  for (const e of entries) {
    const norm = e.replace(/\\/g, '/');
    const base = path.posix.basename(norm).toLowerCase();
    if (norm.endsWith('/resources/app/wrapper.node') || base === 'wrapper.node') {
      wrapperEntry = norm;
      wanted.push(norm);
    } else if (norm.endsWith('/resources/app/package.json')) {
      wanted.push(norm);
    } else if (base.endsWith('.dll') && base !== 'qqnt.dll') {
      // 保留所有 QQNT 运行时 DLL，但明确跳过腾讯原版 QQNT.dll（由自研 onebot-node-host.dll 运行期接管）
      if (WIN_REQUIRED_DLLS.some((d) => d.toLowerCase() === base) ||
          /^(libglib|libgobject|msvcp140|vcruntime140|dbghelp)/i.test(base)) {
        wanted.push(norm);
      }
    }
  }
  if (!wrapperEntry) {
    throw new Error('Embedded 7z payload in Windows QQ .exe does not contain wrapper.node');
  }

  // 分批提取（防止 Windows 命令行长度超限）
  const uniqueWanted = [...new Set(wanted)];
  for (let i = 0; i < uniqueWanted.length; i += 20) {
    const batch = uniqueWanted.slice(i, i + 20);
    if (extractor === 'tar') {
      try {
        execFileSync(tarCmd, ['-xf', archivePath, '-C', extractDir, ...batch], { stdio: 'pipe' });
      } catch (tarExtractErr) {
        if (!bin7z) bin7z = find7zBinary();
        if (!bin7z) throw tarExtractErr;
        extractor = '7z';
        execFileSync(bin7z, ['x', '-y', `-o${extractDir}`, archivePath, ...batch], { stdio: 'pipe' });
      }
    } else {
      execFileSync(bin7z, ['x', '-y', `-o${extractDir}`, archivePath, ...batch], { stdio: 'pipe' });
    }
  }

  // 平铺整理到 <targetDir>/app/（wrapper.node、package.json 与全部依赖 DLL 同目录，零路径层级坑）
  const finalAppDir = path.join(targetDir, 'app');
  fs.rmSync(finalAppDir, { recursive: true, force: true });
  fs.mkdirSync(finalAppDir, { recursive: true });

  const stack = [extractDir];
  while (stack.length) {
    const cur = stack.pop();
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        const lower = ent.name.toLowerCase();
        if (lower === 'qqnt.dll') continue;
        const dst = path.join(finalAppDir, ent.name);
        if (!fs.existsSync(dst) || lower === 'wrapper.node' || lower === 'package.json') {
          fs.copyFileSync(full, dst);
        }
      }
    }
  }

  fs.rmSync(extractDir, { recursive: true, force: true });
  fs.rmSync(stageDir, { recursive: true, force: true });
  return inspectQqAppDir(finalAppDir);
}

export function inspectQqAppDir(appDir) {
  const resolved = path.resolve(appDir);
  const wrapperPath = path.join(resolved, 'wrapper.node');
  const pkgPath = path.join(resolved, 'package.json');
  const exists = fs.existsSync(wrapperPath);
  let version = '';
  let buildVersion = '';
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      version = String(pkg.version || '');
      buildVersion = String(pkg.buildVersion || '');
    } catch {}
  }
  let missingLibs = [];
  if (exists && process.platform === 'linux') {
    try {
      const env = { ...process.env };
      const bundledLib = process.env.WHALE_RUNTIME_LIB_DIR;
      if (bundledLib && fs.existsSync(bundledLib)) {
        env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${bundledLib}:${env.LD_LIBRARY_PATH}` : bundledLib;
      }
      const out = execFileSync('ldd', [wrapperPath], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
      for (const line of out.split(/\r?\n/)) {
        if (line.includes('not found')) {
          const lib = line.trim().split(/\s+/)[0];
          if (lib) missingLibs.push(lib);
        }
      }
    } catch {}
  } else if (exists && process.platform === 'win32') {
    const verDir = path.resolve(resolved, '..', '..');
    for (const dll of WIN_REQUIRED_DLLS) {
      if (!fs.existsSync(path.join(resolved, dll)) && !fs.existsSync(path.join(verDir, dll))) {
        missingLibs.push(dll);
      }
    }
  }
  return {
    installed: exists,
    appDir: resolved,
    wrapperPath,
    version,
    buildVersion,
    missingLibs,
    ready: exists && missingLibs.length === 0
  };
}

function discoverSystemWindowsQqDirs() {
  const bases = [
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Tencent', 'QQNT', 'versions') : '',
    process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'Tencent', 'QQNT', 'versions') : '',
    'C:\\Program Files\\Tencent\\QQNT\\versions'
  ].filter(Boolean);
  const found = [];
  for (const base of [...new Set(bases)]) {
    if (!fs.existsSync(base)) continue;
    try {
      const vers = fs.readdirSync(base, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort()
        .reverse();
      for (const v of vers) {
        found.push(path.join(base, v, 'resources', 'app'));
      }
    } catch {}
  }
  return found;
}

export function findInstalledQqAppDir(whaleHome) {
  const candidates = process.platform === 'win32'
    ? [
        process.env.WHALE_QQ_APP_DIR,
        whaleHome ? path.join(whaleHome, 'qq-client', 'app') : '',
        ...discoverSystemWindowsQqDirs()
      ].filter(Boolean)
    : [
        process.env.WHALE_QQ_APP_DIR,
        whaleHome ? path.join(whaleHome, 'qq-client', 'opt', 'QQ', 'resources', 'app') : '',
        '/opt/QQ/resources/app'
      ].filter(Boolean);
  for (const dir of candidates) {
    const info = inspectQqAppDir(dir);
    if (info.installed) return info;
  }
  return {
    installed: false,
    appDir: process.platform === 'win32'
      ? (whaleHome ? path.join(whaleHome, 'qq-client', 'app') : 'C:\\Program Files\\Tencent\\QQNT')
      : (whaleHome ? path.join(whaleHome, 'qq-client', 'opt', 'QQ', 'resources', 'app') : '/opt/QQ/resources/app'),
    wrapperPath: '',
    version: '',
    buildVersion: '',
    missingLibs: [],
    ready: false
  };
}

export async function fetchOfficialQqConfig() {
  if (process.platform === 'win32') {
    const buf = await httpGetBuffer(OFFICIAL_WIN_QQ_CONFIG_URL);
    return parseWindowsQqConfig(buf.toString('utf8'));
  }
  const buf = await httpGetBuffer(OFFICIAL_QQ_CONFIG_URL);
  return parseLinuxQqConfig(buf.toString('utf8'));
}

export async function installOfficialQq(whaleHome, { arch = process.arch, onProgress } = {}) {
  const qqRoot = path.join(whaleHome, 'qq-client');
  if (process.platform === 'win32') {
    const cfg = await fetchOfficialQqConfig();
    const primaryUrl = selectOfficialWindowsExeUrl(cfg);
    const candidates = [primaryUrl];
    if (primaryUrl.includes('/QQNTV2/')) {
      candidates.push(primaryUrl.replace('/QQNTV2/', '/qqntv2/'));
    }
    const exeFile = path.join(qqRoot, 'downloads', `qqnt-${cfg.version || 'latest'}-x64.exe`);
    let downloadedUrl = primaryUrl;
    let lastErr = null;
    for (const url of candidates) {
      try {
        await httpDownloadFile(url, exeFile, onProgress);
        downloadedUrl = url;
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (lastErr) throw lastErr;
    const info = await unpackWindowsExeRootless(exeFile, qqRoot);
    return { ...info, downloadedUrl, officialVersion: cfg.version };
  }
  const cfg = await fetchOfficialQqConfig();
  const primaryUrl = selectOfficialDebUrl(cfg, arch);
  const candidates = [primaryUrl];
  // 腾讯 rainbow/linuxConfig.js 偶尔返回大写 /QQNTV2/，而 qqdl.gtimg.cn COS 对象路径区分大小写需 /qqntv2/
  if (primaryUrl.includes('/QQNTV2/')) {
    candidates.push(primaryUrl.replace('/QQNTV2/', '/qqntv2/'));
  }
  const debFile = path.join(qqRoot, 'downloads', `linuxqq-${cfg.version || 'latest'}-${arch}.deb`);
  let downloadedUrl = primaryUrl;
  let lastErr = null;
  for (const url of candidates) {
    try {
      await httpDownloadFile(url, debFile, onProgress);
      downloadedUrl = url;
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
  const info = await unpackDebRootless(debFile, qqRoot);
  return { ...info, downloadedUrl, officialVersion: cfg.version };
}
