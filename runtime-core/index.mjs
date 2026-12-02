/**
 * [layer: environment] Whale OneBot 跨端共享运行核统一入口（Android 与 Linux 共用一套逻辑，零分叉）。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export { resolveRuntimePaths, defaultLinuxHome } from './paths.mjs';
export { acquireInstanceLock, releaseInstanceLock, readLockOwner, isPidAlive } from './instance-lock.mjs';

export * as watchdog from '../android/container-watchdog.mjs';
export * as healthEvents from '../android/health/events.mjs';
export * as keepAliveConfig from '../android/health/keepalive-config.mjs';
export * as healthSettlement from '../android/health/settlement.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(THIS_DIR, '..');

export const SHARED_SCRIPTS = Object.freeze({
  botRunner: path.join(REPO_ROOT, 'android', 'container-bot.mjs'),
  watchdog: path.join(REPO_ROOT, 'android', 'container-watchdog.mjs'),
  healthWriter: path.join(REPO_ROOT, 'android', 'container-health-writer.mjs'),
  bindingHost: path.join(REPO_ROOT, 'android', 'binding-host.mjs'),
  biliProtocolHost: path.join(REPO_ROOT, 'android', 'bili-protocol-host.mjs'),
  healthDir: path.join(REPO_ROOT, 'android', 'health')
});
