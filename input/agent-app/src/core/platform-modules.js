// Worker-side adapters, not protocol servers. No discovery from manifests or arbitrary paths.
// 优先从核心自带的 src/platform-bridges/<p>/index.mjs 加载（2026-12-05 Q5 内化），
// 若不存在则向后兼容旧外部插件路径 src/platform-modules/<p>/index.mjs。
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
const require = createRequire(import.meta.url);
const SUPPORTED = new Set(['qq', 'bilibili', 'douyin']);
const cache = new Map();
export function loadPlatformModule(platform) {
  if (!SUPPORTED.has(platform)) throw Error('Unsupported worker platform');
  if (!cache.has(platform)) {
    const builtinEntry = `../platform-bridges/${platform}/index.mjs`;
    const legacyEntry = `../platform-modules/${platform}/index.mjs`;
    const entry = existsSync(new URL(builtinEntry, import.meta.url))
      ? builtinEntry
      : (existsSync(new URL(legacyEntry, import.meta.url)) ? legacyEntry : null);
    if (!entry) throw Object.assign(Error(`Install the ${platform} runtime module`), { code: 'PLATFORM_MODULE_MISSING' });
    const adapter = require(entry);
    if (adapter.abi !== 1 || adapter.platform !== platform || typeof adapter.createClient !== 'function' || typeof adapter.toolDefs !== 'function' || typeof adapter.standaloneInstance !== 'function') throw Error(`Incompatible ${platform} runtime module`);
    cache.set(platform, adapter);
  }
  return cache.get(platform);
}
export function activePlatformModule() { return loadPlatformModule(process.env.WHALE_AGENT_PLATFORM || 'qq'); }
