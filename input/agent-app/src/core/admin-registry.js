// 跨平台管理员账号库与报错分流唯一真源（Q10 / Q11）
//
// 设计原则：
// 1. 管理员身份属于「机器人本身」，跨平台统一管理（QQ / B站 / 抖音 / 其他），不再绑定在单一平台设置里；
// 2. 向后兼容历史 `admin.ownerUin` 字段：QQ 主管理员自动与 `admin.ownerUin` 双向对齐；
// 3. 报错私聊默认静默（`admin.sendErrorsToAdmin` 默认 false），避免把技术报错塞进与机器人的私聊；
// 4. 支持独立的「报错接收账号」`admin.errorReceiver`（支持跨平台汇总，例如用 QQ 或 B站接收所有平台报错）；
//    当 `sendErrorsToAdmin === false` 且 `errorReceiver.accountId` 留空时，所有报错私聊通道完全静默，仅落监测中心。

export const ADMIN_PLATFORMS = Object.freeze(['qq', 'bilibili', 'douyin', 'other']);

export function normalizePlatform(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (!value) return 'qq';
  if (value === 'bili' || value === 'b站' || value === 'bilibili') return 'bilibili';
  if (value === 'dy' || value === '抖音' || value === 'douyin') return 'douyin';
  if (value === 'qq') return 'qq';
  return 'other';
}

export function platformDisplayName(platform) {
  switch (normalizePlatform(platform)) {
    case 'qq': return 'QQ';
    case 'bilibili': return 'B站';
    case 'douyin': return '抖音';
    default: return '其他平台';
  }
}

export function normalizeAccountId(platform, rawId) {
  const p = normalizePlatform(platform);
  const value = String(rawId ?? '').trim();
  if (!value) return '';
  if (p === 'qq') {
    return /^\d{5,15}$/.test(value) ? value : '';
  }
  return value.slice(0, 80);
}

export function normalizeAdminAccount(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const platform = normalizePlatform(raw.platform);
  const accountId = normalizeAccountId(platform, raw.accountId ?? raw.uin ?? raw.uid ?? raw.idValue);
  if (!accountId) return null;
  const id = String(raw.id || '').trim() || `adm_${platform}_${accountId}`;
  const label = String(raw.label ?? raw.note ?? raw.nickname ?? '').trim().slice(0, 48);
  return {
    id,
    platform,
    accountId,
    label,
    primary: raw.primary === true,
    _order: index
  };
}

/**
 * 归一化 config.admin（纯函数，不修改原对象）。
 */
export function normalizeAdminConfig(config = {}) {
  const adminRaw = (config?.admin && typeof config.admin === 'object' && !Array.isArray(config.admin))
    ? config.admin
    : {};
  const legacyOwner = normalizeAccountId('qq', adminRaw.ownerUin);
  const seen = new Set();
  const accounts = [];

  if (Array.isArray(adminRaw.accounts)) {
    adminRaw.accounts.forEach((item, idx) => {
      const normalized = normalizeAdminAccount(item, idx);
      if (!normalized) return;
      const key = `${normalized.platform}:${normalized.accountId}`;
      if (seen.has(key)) return;
      seen.add(key);
      accounts.push(normalized);
    });
  }

  // 若配置了历史 admin.ownerUin 且 accounts 中尚未登记该 QQ，则自动补入为主 QQ 管理员
  if (legacyOwner && !seen.has(`qq:${legacyOwner}`)) {
    const hasPrimaryQq = accounts.some((a) => a.platform === 'qq' && a.primary);
    accounts.unshift({
      id: `adm_qq_${legacyOwner}`,
      platform: 'qq',
      accountId: legacyOwner,
      label: '',
      primary: !hasPrimaryQq,
      _order: -1
    });
    seen.add(`qq:${legacyOwner}`);
  }

  // 确保每个平台至多只有一个 primary（若存在账号但无 primary，则第一条自动为 primary）
  const byPlatform = new Map();
  for (const acc of accounts) {
    if (!byPlatform.has(acc.platform)) byPlatform.set(acc.platform, []);
    byPlatform.get(acc.platform).push(acc);
  }
  for (const list of byPlatform.values()) {
    const firstPrimary = list.find((a) => a.primary);
    if (firstPrimary) {
      for (const a of list) a.primary = (a === firstPrimary);
    } else if (list.length) {
      list[0].primary = true;
    }
  }

  const cleanAccounts = accounts.map(({ _order, ...rest }) => rest);
  const primaryQq = cleanAccounts.find((a) => a.platform === 'qq' && a.primary)
    || cleanAccounts.find((a) => a.platform === 'qq')
    || null;
  const ownerUin = legacyOwner || primaryQq?.accountId || '';

  // 报错私聊总开关：默认 false（静默，不向管理员私聊抛技术报错）
  const sendErrorsToAdmin = adminRaw.sendErrorsToAdmin === true;

  // 独立报错接收账号：优先 admin.errorReceiver，兼容历史 notify.incidentUin
  const rawReceiver = (adminRaw.errorReceiver && typeof adminRaw.errorReceiver === 'object')
    ? adminRaw.errorReceiver
    : {};
  let receiverPlatform = normalizePlatform(rawReceiver.platform || 'qq');
  let receiverAccountId = normalizeAccountId(receiverPlatform, rawReceiver.accountId);
  if (!receiverAccountId) {
    const legacyIncidentUin = normalizeAccountId('qq', config?.notify?.incidentUin);
    if (legacyIncidentUin) {
      receiverPlatform = 'qq';
      receiverAccountId = legacyIncidentUin;
    }
  }

  return {
    ownerUin,
    accounts: cleanAccounts,
    sendErrorsToAdmin,
    errorReceiver: {
      platform: receiverPlatform,
      accountId: receiverAccountId
    }
  };
}

export function listAdminAccounts(config = {}) {
  return normalizeAdminConfig(config).accounts;
}

/**
 * 判断某平台上的某账号是否属于当前机器人的管理员。
 */
export function isAdminAccount(config = {}, platform = 'qq', accountId = '') {
  const p = normalizePlatform(platform);
  const id = String(accountId ?? '').trim();
  if (!id) return false;
  const normalized = normalizeAdminConfig(config);
  if (p === 'qq' && normalized.ownerUin && normalized.ownerUin === id) {
    return true;
  }
  return normalized.accounts.some((a) => a.platform === p && a.accountId === id);
}

/**
 * 判断任意平台上是否存在该账号作为管理员（用于仅知道 senderId 时的跨平台兜底检查）。
 */
export function isAnyPlatformAdmin(config = {}, accountId = '', preferredPlatform = '') {
  const id = String(accountId ?? '').trim();
  if (!id) return false;
  if (preferredPlatform) {
    return isAdminAccount(config, preferredPlatform, id);
  }
  const normalized = normalizeAdminConfig(config);
  if (normalized.ownerUin && normalized.ownerUin === id) return true;
  return normalized.accounts.some((a) => a.accountId === id);
}

export function primaryAdminFor(config = {}, platform = 'qq') {
  const p = normalizePlatform(platform);
  const normalized = normalizeAdminConfig(config);
  const hit = normalized.accounts.find((a) => a.platform === p && a.primary)
    || normalized.accounts.find((a) => a.platform === p);
  if (hit) return hit;
  if (p === 'qq' && normalized.ownerUin) {
    return {
      id: `adm_qq_${normalized.ownerUin}`,
      platform: 'qq',
      accountId: normalized.ownerUin,
      label: '',
      primary: true
    };
  }
  return null;
}

/**
 * 解析当前机器人的报错通知收件人（统一覆盖所有 6 个报错通道）。
 *
 * 规则（Q11）：
 * 1. 若 `admin.sendErrorsToAdmin === true`：发给对应平台主管理员（若无则回退 QQ 主管理员 / 首个管理员）；
 * 2. 若 `admin.sendErrorsToAdmin === false`（默认）：
 *    - 若配置了独立 `admin.errorReceiver.accountId`（或历史 `notify.incidentUin`）：路由到该独立接收账号（可跨平台汇总）；
 *    - 否则返回 `null`（完全静默，不往私聊发技术报错，只在监测中心记录）。
 *
 * @returns {{ platform: string, accountId: string, source: 'admin' | 'errorReceiver' } | null}
 */
export function resolveErrorReceiver(config = {}, sourcePlatform = 'qq') {
  const normalized = normalizeAdminConfig(config);
  if (normalized.sendErrorsToAdmin) {
    const p = normalizePlatform(sourcePlatform);
    const target = primaryAdminFor(config, p)
      || primaryAdminFor(config, 'qq')
      || normalized.accounts[0]
      || null;
    if (target?.accountId) {
      return {
        platform: target.platform,
        accountId: target.accountId,
        source: 'admin'
      };
    }
    if (normalized.errorReceiver.accountId) {
      return {
        platform: normalized.errorReceiver.platform,
        accountId: normalized.errorReceiver.accountId,
        source: 'errorReceiver'
      };
    }
    return null;
  }

  if (normalized.errorReceiver.accountId) {
    return {
      platform: normalized.errorReceiver.platform,
      accountId: normalized.errorReceiver.accountId,
      source: 'errorReceiver'
    };
  }
  return null;
}

/**
 * 格式化多平台管理员列表，供系统提示词使用。
 */
export function formatAdminIdentitySummary(config = {}, memberNotes = {}) {
  const accounts = listAdminAccounts(config);
  if (!accounts.length) return '';
  return accounts.map((acc) => {
    const pName = platformDisplayName(acc.platform);
    const note = acc.label || (acc.platform === 'qq' ? String(memberNotes?.[acc.accountId] || '').trim() : '');
    return note ? `${pName} ${acc.accountId}（${note}）` : `${pName} ${acc.accountId}`;
  }).join('、');
}
