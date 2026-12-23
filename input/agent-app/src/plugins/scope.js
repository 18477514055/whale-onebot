// 只信宿主给出的身份。安装来源、插件参数、消息携带的账号均不能扩大本地授权。
const validators = {
  platforms: /^[a-z][a-z0-9_-]{0,31}$/,
  accountIds: /^[A-Za-z0-9_.-]{1,128}$/,
  chatKeys: /^(?:group|private):[A-Za-z0-9_.-]{1,128}$/
};
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// 省略维度表示继承；显式 [] 表示一个也不允许。错拼、混合类型、空串都不降级为不限。
export function validatePluginScope(raw) {
  if (!record(raw)) throw new Error('插件范围必须为对象');
  const scope = {};
  for (const [key, values] of Object.entries(raw)) {
    if (!Object.hasOwn(validators, key) || !Array.isArray(values)
      || values.some((v) => typeof v !== 'string' || !validators[key].test(v))) {
      throw new Error('范围只接受 platforms、accountIds、chatKeys 字符串数组；会话为 group:id 或 private:id');
    }
    scope[key] = [...new Set(values)];
  }
  return scope;
}

export function pluginScope(manifest, scopes, platform, accountId) {
  let configured;
  try {
    if (scopes !== undefined && !record(scopes)) throw new Error();
    configured = validatePluginScope(scopes && Object.hasOwn(scopes, manifest.id) ? scopes[manifest.id] : {});
  } catch {
    return { hostAllowed: false, reason: '插件范围配置无效', configured: null, platforms: [] };
  }
  // null 表示本体插件。硬约束、清单与管理员白名单取交集，永远不能把 QQ 登录改成独立 B 站登录。
  let platforms = manifest.id === 'bilibili' ? ['qq'] : null;
  for (const allow of [manifest.platforms, configured.platforms]) {
    if (allow) platforms = platforms ? platforms.filter((p) => allow.includes(p)) : [...allow];
  }
  const chatRestricted = configured.chatKeys !== undefined;
  let reason = '';
  if (typeof platform !== 'string' || !validators.platforms.test(platform) || (platforms && !platforms.includes(platform))) {
    reason = '当前宿主平台不在插件范围内';
  } else if (configured.accountIds && !configured.accountIds.includes(accountId)) {
    reason = '当前宿主账号不在插件范围内';
  } else if (chatRestricted && !configured.chatKeys.length) {
    reason = '未允许任何会话';
  }
  return { configured, platforms, chatRestricted, hostAllowed: !reason, reason };
}

export function allowsChat(scope, chatKey) {
  return scope.hostAllowed && (!scope.chatRestricted || scope.configured.chatKeys.includes(chatKey));
}
