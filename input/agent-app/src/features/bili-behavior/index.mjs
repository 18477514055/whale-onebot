import path from 'node:path';
import { createLibrary, atomicWriteText, readJsonl, writeJsonl, appendJsonl, localDateKey } from './library.mjs';
import { createQuota } from './quota.mjs';
import {
  createEngine,
  DEFAULT_CONFIG,
  mergeConfig,
  isInWindows,
  computeNextGapMs,
  isVerifyError,
} from './engine.mjs';

/**
 * 解析 paths 入参，支持直接传目录字符串或对象 { dir, libraryDir, quotaPath }。
 * @param {string | { dir?: string, libraryDir?: string, quotaPath?: string }} paths
 */
function resolvePaths(paths) {
  if (typeof paths === 'string') {
    return {
      libraryDir: paths,
      quotaPath: path.join(paths, 'quota.json'),
    };
  }
  const baseDir = paths?.libraryDir || paths?.dir;
  if (!baseDir || typeof baseDir !== 'string') {
    throw new TypeError('createBehavior requires paths (string directory or { dir / libraryDir })');
  }
  return {
    libraryDir: baseDir,
    quotaPath: paths?.quotaPath ?? path.join(baseDir, 'quota.json'),
  };
}

/**
 * B 站行为层对外入口。
 *
 * @param {object} options
 * @param {Record<string, unknown>} [options.config] 扁平配置对象（与 App 侧 BiliSettings 键名一致）
 * @param {(action: string, params: object) => Promise<any>} options.call 协议端动作调用器
 * @param {{ now: () => number, advance?: (ms: number) => void }} [options.clock] 可注入时钟
 * @param {string | { dir?: string, libraryDir?: string, quotaPath?: string }} options.paths 持久化目录配置
 * @param {(video: object, comments: Array<object>, context?: object) => (string|object|null|Promise<string|object|null>)} [options.generateComment] 可选评论生成器
 * @param {() => number} [options.random] 可注入随机源（默认 Math.random）
 * @param {{ setTimeout: typeof setTimeout, clearTimeout: typeof clearTimeout }} [options.timer] 可注入定时器
 * @param {string} [options.accountId='default'] 账号标识（用于配额按账号隔离）
 * @param {object} [options.fsOps] 可注入文件系统（用于测试原子写盘与异常恢复）
 */
export function createBehavior({
  config = {},
  call,
  clock = { now: () => Date.now(), advance: () => {} },
  paths,
  generateComment = null,
  generateDmReply = null,
  random = Math.random,
  timer,
  accountId = 'default',
  quota: sharedQuota,
  fsOps,
}) {
  const resolved = resolvePaths(paths);
  const library = createLibrary({ dir: resolved.libraryDir, clock, fsOps });
  const quota = sharedQuota ?? createQuota({
    accountId,
    clock,
    filePath: resolved.quotaPath,
    fsOps,
  });
  const engine = createEngine({
    config,
    call,
    clock,
    library,
    quota,
    generateComment,
    generateDmReply,
    random,
    timer,
  });

  return {
    config: engine.config,
    library,
    quota,
    engine,
    tick: engine.tick,
    runOnce: engine.runOnce,
    start: engine.start,
    stop: engine.stop,
    listPending: engine.listPending,
    approve: engine.approve,
    reject: engine.reject,
    resetVerifyStop: engine.resetVerifyStop,
    getState: engine.getState,
    getEvents: engine.getEvents,
    drainEvents: engine.drainEvents,
  };
}

export {
  createLibrary,
  createQuota,
  createEngine,
  DEFAULT_CONFIG,
  mergeConfig,
  isInWindows,
  computeNextGapMs,
  isVerifyError,
  atomicWriteText,
  readJsonl,
  writeJsonl,
  appendJsonl,
  localDateKey,
};
