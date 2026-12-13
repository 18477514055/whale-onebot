/**
 * [layer: core] config.json 顶层 `core.*` 深度规范化自动迁移与回滚工具（2026-12-13 Q8 / Q14 拍板）。
 *
 * 规范化映射（保持与旧平铺键 100% 双向镜像兼容，零破坏老模块）：
 * - runtime        <-> core.runtime       （含 mode / paused / autoStart）
 * - incidentPilot  <-> core.incidents     （全栈异常事件报告）
 * - moodEngine     <-> core.moodEngine    （心情、精力与作息周期）
 * - workPartition  <-> core.workPartition （工作分区记忆与知识库隔离）
 * - network        <-> core.network       （网络出口与可选应用层代理）
 * - core.gateway   （新增：{ mode: 'work' | 'companion' }）
 * - onebot.enabled （显式布尔开关：0 平台纯本体设为 false，彻底跳过 OneBot 连接）
 */
import fs from 'node:fs';

export const CORE_CONFIG_SCHEMA_VERSION = 2;

const LEGACY_TO_CORE_MAP = Object.freeze([
  ['runtime', 'runtime'],
  ['incidentPilot', 'incidents'],
  ['moodEngine', 'moodEngine'],
  ['workPartition', 'workPartition'],
  ['network', 'network']
]);

function isPlainObj(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function mergeObjects(base, overlay) {
  const out = isPlainObj(base) ? structuredClone(base) : {};
  if (!isPlainObj(overlay)) return out;
  for (const [k, v] of Object.entries(overlay)) {
    if (isPlainObj(v) && isPlainObj(out[k])) {
      out[k] = mergeObjects(out[k], v);
    } else if (v !== undefined) {
      out[k] = structuredClone(v);
    }
  }
  return out;
}

export function backupPathFor(configPath) {
  return `${configPath}.pre-core-v2.bak`;
}

/**
 * 将内存中的配置对象规范化为含顶层 `core.*` 且双向镜像同步的形式。
 * 若传入 `configPath` 且检测到首次从 v1 迁移，则自动生成一次性备份文件 `config.json.pre-core-v2.bak`。
 */
export function migrateConfigToCoreNamespace(cfg, { configPath = '', createBackup = true } = {}) {
  if (!isPlainObj(cfg)) return { config: cfg, migrated: false, backupPath: '' };

  const prevVersion = Number(cfg.core?.schemaVersion || 0);
  const needsMigration = prevVersion < CORE_CONFIG_SCHEMA_VERSION || !isPlainObj(cfg.core);
  let backupPath = '';

  if (needsMigration && createBackup && configPath && fs.existsSync(configPath)) {
    const bp = backupPathFor(configPath);
    if (!fs.existsSync(bp)) {
      try {
        fs.copyFileSync(configPath, bp);
        backupPath = bp;
      } catch {}
    } else {
      backupPath = bp;
    }
  }

  const core = isPlainObj(cfg.core) ? { ...cfg.core } : {};
  for (const [legacyKey, coreKey] of LEGACY_TO_CORE_MAP) {
    const legacyVal = isPlainObj(cfg[legacyKey]) ? cfg[legacyKey] : null;
    const coreVal = isPlainObj(core[coreKey]) ? core[coreKey] : null;
    // 以两者并集为准：若已升级 v2 且 core[coreKey] 存在，以 core 优先；否则以 legacy 优先
    const merged = prevVersion >= CORE_CONFIG_SCHEMA_VERSION && coreVal
      ? mergeObjects(legacyVal || {}, coreVal)
      : mergeObjects(coreVal || {}, legacyVal || {});
    if (coreKey === 'runtime' && merged.autoStart === undefined) {
      merged.autoStart = true;
    }
    core[coreKey] = merged;
    cfg[legacyKey] = structuredClone(merged);
  }

  // 网关对话模式默认值：'work'（冷静工作助手）| 'companion'（伴侣模式，注入心情与作息）
  const gw = isPlainObj(core.gateway) ? { ...core.gateway } : {};
  if (gw.mode !== 'companion' && gw.mode !== 'work') gw.mode = 'work';
  core.gateway = gw;

  core.schemaVersion = CORE_CONFIG_SCHEMA_VERSION;
  if (!core.migratedAt) core.migratedAt = Date.now();
  cfg.core = core;

  // 显式 onebot.enabled（未设时默认 true，保持既有 QQ 用户零破坏；0 平台纯本体设为 false）
  if (!isPlainObj(cfg.onebot)) cfg.onebot = {};
  if (typeof cfg.onebot.enabled !== 'boolean') {
    cfg.onebot.enabled = true;
  }

  return { config: cfg, migrated: needsMigration, backupPath };
}

/**
 * 同步 patch 写入：无论调用方修改旧平铺键（如 runtime / incidentPilot）还是新 core.* 键，
 * 都自动双向镜像，确保内存与磁盘两份视图永远严格一致。
 */
export function syncCorePatchMirror(patch) {
  if (!isPlainObj(patch)) return patch;
  const next = { ...patch };
  const corePatch = isPlainObj(next.core) ? { ...next.core } : null;

  for (const [legacyKey, coreKey] of LEGACY_TO_CORE_MAP) {
    const hasLegacy = isPlainObj(next[legacyKey]);
    const hasCore = Boolean(corePatch && isPlainObj(corePatch[coreKey]));
    if (hasCore && !hasLegacy) {
      next[legacyKey] = structuredClone(corePatch[coreKey]);
    } else if (hasLegacy && !hasCore) {
      if (!next.core || !isPlainObj(next.core)) next.core = {};
      next.core[coreKey] = structuredClone(next[legacyKey]);
    } else if (hasLegacy && hasCore) {
      const merged = mergeObjects(next[legacyKey], corePatch[coreKey]);
      next[legacyKey] = merged;
      next.core[coreKey] = structuredClone(merged);
    }
  }
  return next;
}

/**
 * 从自动备份回滚 config.json 到迁移前状态（原子替换，供故障恢复与回归验证）。
 */
export function rollbackConfigMigration(configPath) {
  const bp = backupPathFor(configPath);
  if (!configPath || !fs.existsSync(bp)) {
    return { ok: false, reason: 'backup_not_found', backupPath: bp };
  }
  const tmp = `${configPath}.${process.pid}.rollback.tmp`;
  fs.copyFileSync(bp, tmp);
  fs.renameSync(tmp, configPath);
  return { ok: true, restoredFrom: bp };
}
