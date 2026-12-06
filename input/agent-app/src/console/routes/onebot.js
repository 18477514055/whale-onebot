// OneBot 目录查询（群 / 好友 / AI 音色）路由
// （从 console/app.js 拆出，2026-10-31 结构整治 M3）。只做只读代理，并聚合 OneBot 实时列表 + 已知会话 + 历史消息库，
// 避免单个接口受限时白名单勾选器只能看到纯号码或丢掉历史群/私聊。
export function registerOnebotRoutes(router, deps = {}) {
  const json = deps.json;
  const getConfig = deps.getConfig;
  const onebot = deps.onebot;
  const store = deps.store;
  if (!router || !json || !getConfig || !onebot) {
    throw new Error('registerOnebotRoutes 需要 router/json/getConfig/onebot');
  }

  router.add('GET', '/api/onebot/groups', async (req, res) => {
    const map = new Map();
    let liveOk = false;
    let lastErr = '';
    try {
      const list = await onebot.call('get_group_list');
      const arr = Array.isArray(list) ? list : (list?.data ?? []);
      for (const g of arr) {
        const id = String(g?.group_id ?? '').trim();
        if (!id) continue;
        const name = String(g?.group_name ?? '').trim();
        map.set(id, { id, name: name || id, memberCount: Number(g?.member_count) || 0, source: 'onebot' });
      }
      liveOk = true;
    } catch (error) {
      lastErr = String(error?.message ?? error);
    }

    // 补充协议端本次上线见过的群
    try {
      const known = await onebot.call('get_known_chats');
      const chats = Array.isArray(known?.chats) ? known.chats : (Array.isArray(known?.data?.chats) ? known.data.chats : []);
      for (const c of chats) {
        if (c?.type !== 'group' || !c?.id) continue;
        const id = String(c.id).trim();
        if (!map.has(id)) map.set(id, { id, name: id, memberCount: 0, source: 'known' });
      }
    } catch {}

    // 补充历史消息库与白名单里已有的群
    try {
      const chatRows = typeof store?.listChats === 'function' ? store.listChats() : [];
      for (const row of chatRows || []) {
        const ck = String(row?.chatKey || row?.key || '');
        if (!ck.startsWith('group:')) continue;
        const id = ck.slice(6).trim();
        if (id && !map.has(id)) map.set(id, { id, name: id, memberCount: 0, source: 'history' });
      }
    } catch {}
    for (const gid of (getConfig()?.allow?.groups || [])) {
      const id = String(gid || '').trim();
      if (id && !map.has(id)) map.set(id, { id, name: id, memberCount: 0, source: 'config' });
    }

    // 对缺群名的群号批量用 get_chat_names 补全真群名
    const unnamed = [...map.values()].filter((g) => !g.name || g.name === g.id).map((g) => g.id);
    if (unnamed.length > 0) {
      try {
        const named = await onebot.call('get_chat_names', { groups: unnamed.slice(0, 80) });
        const namesObj = named?.names || named?.data?.names || named?.groups || named;
        if (namesObj && typeof namesObj === 'object') {
          for (const gid of unnamed) {
            const n = String(namesObj[gid] || namesObj['group:' + gid] || '').trim();
            if (n && map.has(gid)) map.get(gid).name = n;
          }
        }
      } catch {}
    }

    if (!liveOk && map.size === 0) {
      return json(res, 502, { error: lastErr || '获取群列表失败' });
    }
    const groups = [...map.values()].sort((a, b) => {
      const aNamed = a.name && a.name !== a.id ? 0 : 1;
      const bNamed = b.name && b.name !== b.id ? 0 : 1;
      if (aNamed !== bNamed) return aNamed - bNamed;
      return a.id.localeCompare(b.id);
    });
    return json(res, 200, { groups, live: liveOk, ...(lastErr ? { warning: lastErr } : {}) });
  });

  router.add('GET', '/api/onebot/friends', async (req, res) => {
    const map = new Map();
    const notes = getConfig()?.memberNotes && typeof getConfig().memberNotes === 'object'
      ? getConfig().memberNotes : {};
    let liveOk = false;
    let lastErr = '';
    try {
      const list = await onebot.call('get_friend_list');
      const arr = Array.isArray(list) ? list : (list?.data ?? []);
      for (const f of arr) {
        const id = String(f?.user_id ?? '').trim();
        if (!id) continue;
        const name = String(notes[id] || f?.remark || f?.nickname || id).trim();
        map.set(id, { id, name: name || id, nickname: String(f?.nickname || ''), remark: String(f?.remark || ''), source: 'onebot' });
      }
      liveOk = true;
    } catch (error) {
      lastErr = String(error?.message ?? error);
    }

    // 补充历史私聊对象（含非好友临时会话/曾互动用户），并用最近消息的 sender_name 补全昵称
    try {
      const chatRows = typeof store?.listChats === 'function' ? store.listChats() : [];
      for (const row of chatRows || []) {
        const ck = String(row?.chatKey || row?.key || '');
        if (!ck.startsWith('private:')) continue;
        const id = ck.slice(8).trim();
        if (!id || map.has(id)) continue;
        const fallbackName = String(notes[id] || row?.displayName || row?.name || id).trim();
        map.set(id, { id, name: fallbackName || id, nickname: '', remark: '', source: 'history' });
      }
    } catch {}
    for (const uid of (getConfig()?.allow?.private || [])) {
      const id = String(uid || '').trim();
      if (id && !map.has(id)) {
        map.set(id, { id, name: String(notes[id] || id).trim(), nickname: '', remark: '', source: 'config' });
      }
    }

    if (!liveOk && map.size === 0) {
      return json(res, 502, { error: lastErr || '获取好友列表失败' });
    }
    const friends = [...map.values()];
    return json(res, 200, { friends, live: liveOk, ...(lastErr ? { warning: lastErr } : {}) });
  });
  // QQ 内置语音音色目录（控制台「平台能力」页的「音色」下拉用）。协议端是按群返回的，
  // 这里默认取第一个白名单群（QQ 的 AI 音色是官方固定目录，各群一致）；可用 ?groupId= 指定。
  router.add('GET', '/api/onebot/ai-characters', async (req, res, params, url) => {
    const groupId = String(url.searchParams.get('groupId') || getConfig().allow?.groups?.[0] || '').trim();
    if (!groupId) return json(res, 400, { error: '还没有可用的群：先在「聊天白名单」里加一个群，或用 ?groupId= 指定' });
    try {
      const characters = await onebot.getAiCharacters(groupId);
      return json(res, 200, { groupId, characters });
    } catch (error) {
      return json(res, 502, { error: String(error?.message ?? error) });
    }
  });
}
