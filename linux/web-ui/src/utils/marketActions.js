export function isSkillTarget(response, botId) {
  return Boolean(response && response.ok !== false && (!response.managed || response.botId === botId));
}

// Allowlist index operations: never pass a catalog object, source URL or client-supplied digest through.
export async function marketAction({ path, data, detail, skills, botId, request, confirm }) {
  const route = path.split('?')[0];
  let body = { ...data };
  if (route === 'api/plugins/install') body = { id: data.id };
  if (route.startsWith('api/skills/')) {
    if (!isSkillTarget(skills, botId)) throw new Error('请刷新技能列表后重试');
    const { scopeId, revision } = skills;
    if (route.startsWith('api/skills/market/')) {
      body = { id: data.id };
      const current = skills.skills?.find(s => s.id === data.id);
      if (!data.id || (current && current.source !== 'user') || (!current && route.endsWith('/uninstall'))) {
        throw new Error('只能卸载或替换用户安装的技能');
      }
      if (route.endsWith('/install')) {
        const params = new URLSearchParams({ botId, full: '1', id: data.id });
        const preview = await request(`api/skills/market/preview?${params}`);
        const entry = preview?.entry;
        if (!isSkillTarget(preview, botId) || preview.scopeId !== scopeId || entry?.id !== data.id ||
            !/^[a-f0-9]{64}$/i.test(entry?.sha256 || '')) {
          throw new Error('预览与目标技能或实例不匹配，请刷新重试');
        }
        body.expectedSha256 = entry.sha256;
        const manifest = preview.manifest || entry;
        detail = [`版本：${manifest.version || '未标注'}`, manifest.description,
          `声明工具：${manifest.allowedTools?.join('、') || '无'}`, `SHA-256：${entry.sha256}`,
          preview.quarantined ? '包含脚本，仅隔离保存，不可启用。' : '安装或更新后需手动启用。'].filter(Boolean).join('\n');
      }
    }
    if (scopeId !== undefined) body.scopeId = scopeId;
    if (revision !== undefined) body.revision = revision;
  }
  if (!confirm([body.id, detail].filter(Boolean).join('\n'))) return false;
  if (route.startsWith('api/skills/market/') || route === 'api/plugins/uninstall') body.confirm = true;
  const res = await request(path, { method: 'POST', body });
  if (res?.ok === false) throw new Error(res.error || '操作未成功');
  return true;
}
