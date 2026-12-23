// The protocol's stdout is a *private pipe*, not a process log. Keep its parser,
// pending credential pair and loopback bearer out of the general process monitor.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createFetchCaller, startBiliBehavior } from '../../input/agent-app/src/features/bili-behavior/scheduler.mjs';

export const DEFAULT_BILI = 'initial-bilibili';
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id);
const uid = id => typeof id === 'string' && /^[1-9]\d{0,15}$/.test(id) && Number.isSafeInteger(Number(id));
const object = x => !!x && typeof x === 'object' && !Array.isArray(x);
const fail = error => ({ ok: false, error });
const terminal = new Set(['reauth_required','identity_mismatch','network_error','authorization_required',
  'session_unconfirmed','authorization_failed','expired','stopped','failed','invalid_configuration',
  'invalid_dm_list','configuration_too_large','disconnected']);
const keyOf = (bot, id) => `${bot}:bili${id === DEFAULT_BILI ? '' : ':' + id}`;
const slotOf = (bot, id) => `bili:${bot}:${id}`;
// Do not fold invalid characters, truncate IDs, or alias A to a on Windows.
export function biliId(id = DEFAULT_BILI) {
  if (!validId(id)) throw Error('invalid_binding');
  return id;
}
export function slotPath(id) {
  return biliId(id).replace(/[A-Z]/g, c => '.' + c.toLowerCase());
}

export function cleanSettings(defaults, input) {
  if (!object(input)) throw Error('invalid_settings');
  const out = {};
  // Older PC consoles use these four extra fields. Never echo or publish arbitrary
  // envelopes (in particular a Smartphone's nested settings/json or private data).
  const schema = { ...defaults, enabled: true, mode: '', pollIntervalSec: 0, dailyReplyCap: 0 };
  for (const [key, d] of Object.entries(schema)) {
    if (!Object.hasOwn(input, key)) continue;
    const v = input[key];
    if (Array.isArray(d) ? !Array.isArray(v) || v.length > 200 || v.some(x => typeof x !== 'string' || x.length > 256)
      : typeof v !== typeof d || (typeof d === 'number' && (!Number.isSafeInteger(v) || v < 0)) || (typeof d === 'string' && v.length > 256)) throw Error('invalid_settings');
    if (['dm.allowUids','dm.denyUids'].includes(key) && v.some(x => !uid(x))) throw Error('invalid_dm_list');
    out[key] = v;
  }
  return out;
}

function grants(s) {
  const writeGrants = { comment: s['write.enabled'] === true };
  for (const k of ['like','favorite','coin','follow']) writeGrants[k] = s[`write.${k}Enabled`] === true;
  return { writeGrants, allowDmReply: s['dm.enabled'] === true, dmAllowUids: s['dm.allowUids'], dmDenyUids: s['dm.denyUids'] };
}

function credential(raw, expected, extra = '') {
  if (typeof raw !== 'string' || raw.length > 16384 || /[^\x20-\x7e]/.test(raw)) throw Error('invalid_cookie');
  const fields = new Map();
  for (const part of raw.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (!['SESSDATA','bili_jct','DedeUserID','buvid3','buvid4','bili_ticket'].includes(k)) continue;
    const value = rest.join('=');
    if (fields.has(k) || !/^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/.test(value)) throw Error('invalid_cookie');
    fields.set(k, value);
  }
  const selfId = expected || fields.get('DedeUserID');
  const cookie = `SESSDATA=${fields.get('SESSDATA')}; bili_jct=${fields.get('bili_jct')}`;
  if (!fields.has('SESSDATA') || !fields.has('bili_jct') || cookie.length > 3072 || !uid(selfId)
    || (fields.has('DedeUserID') && fields.get('DedeUserID') !== selfId)) throw Error('invalid_cookie');
  const meta = {};
  if (extra) meta.refreshToken = extra;
  for (const k of ['buvid3','buvid4','bili_ticket']) if (fields.has(k)) meta[k === 'bili_ticket' ? 'biliTicket' : k] = fields.get(k);
  return { selfId, cookie, refreshMeta: metadata(meta) };
}

function metadata(value) {
  if (!object(value) || Buffer.byteLength(JSON.stringify(value)) > 4096) throw Error('invalid_metadata');
  const out = {};
  for (const k of ['refreshToken','buvid3','buvid4','biliTicket']) {
    if (Object.hasOwn(value,k)) {
      if (typeof value[k] !== 'string' || !/^[\x21-\x3a\x3c-\x7e]+$/.test(value[k])) throw Error('invalid_metadata');
      out[k] = value[k];
    }
  }
  if (Number.isSafeInteger(value.refreshedAt)) out.refreshedAt = value.refreshedAt;
  return out;
}

function challenge(url, expiresAt) {
  if (typeof url !== 'string' || url.length > 512 || !Number.isSafeInteger(expiresAt)
      || expiresAt <= Date.now() || expiresAt > Date.now() + 185000) return false;
  const modern = url.startsWith('https://account.bilibili.com/h5/account-h5/auth/scan-web?');
  if (!modern && !url.startsWith('https://passport.bilibili.com/h5-app/passport/login/scan?')) return false;
  const rules = new Map([['navhide', /^1$/], ['from', modern ? /^$/ : /^(main-fe-header)?$/],
    ['qrcode_key', modern ? /^[\w-]{32}$/ : /^[\w-]{16,128}$/]]);
  if (modern) rules.set('callback', /^close$/);
  for (const part of url.slice(url.indexOf('?') + 1).split('&')) {
    const [key,v,...rest] = part.split('=');
    if (rest.length || v == null || !rules.get(key)?.test(v)) return false;
    rules.delete(key);
  }
  return !rules.has('qrcode_key') && (!modern || rules.size === 0);
}

export class BiliSessions {
  constructor(supervisor, writeJson) {
    this.sup = supervisor;
    this.write = writeJson;
    this.runs = new Map();
    this.last = new Map();
    this.logs = new Map();
    this.restarts = new Map();
  }

  bindings(botId) {
    const prefix = `bili:${botId}:`;
    const ids = new Set([DEFAULT_BILI]);
    for (const k of this.sup.vault?.listSlots?.() || []) if (k.startsWith(prefix) && validId(k.slice(prefix.length))) ids.add(k.slice(prefix.length));
    return [...ids].map(id => {
      const accountId = this.sup.vault?.get(slotOf(botId,id))?.selfId;
      return { id, platform: 'bilibili', accountId: uid(accountId) ? accountId : '', memoryMode: 'shared', httpUrl: '', wsUrl: '', peerId: '' };
    });
  }

  // A shared core can have several bots, and a bot can have several accounts.
  // Never run a scheduler against another slot's quota, pending queue or library.
  dataDir(bot, id) {
    const root = this.sup.botPaths(bot).dataDir;
    return path.join(root, 'bili-workers', 'bot-' + slotPath(bot.id), 'slot-' + slotPath(id));
  }

  publish(bot, id, settings, selfId = '', enabled = false) {
    const doc = { ...settings, botId: bot.id, bindingId: id, selfId, behaviorOwner: 'worker', enabled,
      'browse.tzOffsetMinutes': -new Date().getTimezoneOffset(), updatedAt: Date.now() };
    const root = this.sup.botPaths(bot).dataDir;
    this.write(path.join(this.dataDir(bot,id), 'bili-behavior.json'), doc);
    // Only the sole bot's default slot has a legacy root projection. It owns no
    // bearer or action channel. Its scheduler lives in the isolated dir above.
    const sole = this.sup.loadRegistry().bots.filter(b => (b.coreId || b.id) === (bot.coreId || bot.id)).length === 1;
    if (sole && id === DEFAULT_BILI) this.write(path.join(root, 'bili-behavior.json'), { ...doc, enabled: false });
    const legacy = path.join(root,'bili-behavior-policy.json');
    let ownsLegacy = id === DEFAULT_BILI || !fs.existsSync(legacy);
    if (sole && !ownsLegacy) {
      try { ownsLegacy = JSON.parse(fs.readFileSync(legacy,'utf8')).bindingId === id; } catch { /* unused legacy projection */ }
    }
    if (sole && ownsLegacy) {
      this.write(legacy, { bindingId:id, updatedAt:doc.updatedAt, writeGrants:grants(settings).writeGrants });
    }
  }

  settingsChanged(bot, id, before, settings) {
    const run = this.runs.get(keyOf(bot.id,id));
    const restart = run && !run.ended && run.mode !== 'enroll' &&
      (JSON.stringify(grants(before)) !== JSON.stringify(grants(settings)) || settings.enabled === false);
    // Grants are immutable inside the protocol. Revoke the live channel before
    // returning, and never turn a settings save into a login attempt.
    if (restart) run.end('restart_required');
    const active = run && !run.ended && run.state === 'verified';
    try {
      this.publish(bot,id,settings,active ? run.selfId : '',!!active);
      if (active) run.scheduler.refresh();
    } catch (e) { if (active) run.end('policy_failed'); throw e; }
  }

  status(botId, id = DEFAULT_BILI, includeChallenge = false) {
    const key = keyOf(botId, biliId(id));
    const run = this.runs.get(key);
    const saved = this.sup.vault?.get(slotOf(botId,id));
    const live = run && !run.ended && run.child.exitCode === null && !run.child.killed;
    let state = live ? run.state : this.last.get(key) || 'stopped';
    if (!live && state === 'verified') state = 'disconnected';
    if (live && state === 'awaiting_confirmation' && run.expiresAt <= Date.now()) state = 'expired';
    const verified = state === 'verified';
    return { bindingId:id, state, running:verified, pid:live ? run.child.pid : null, hasSaved:!!saved?.cookie,
      expectedMid:uid(saved?.selfId) ? saved.selfId : '',
      ...(live ? { mode:run.mode } : {}),
      ...(verified ? { selfId:run.selfId, port:run.port, received:run.received, lastReceived:run.lastReceived } : {}),
      ...(includeChallenge && live && state === 'awaiting_confirmation' ? { authLink:run.link, expiresAt:run.expiresAt } : {}) };
  }

  summary(botId) {
    const live = [...this.runs.values()].filter(r => r.botId === botId && !r.ended);
    const id = (live.find(r => r.state === 'verified') || live[0])?.id || DEFAULT_BILI;
    const raw = this.status(botId,id);
    return { ...raw, raw };
  }

  lines(botId, id = DEFAULT_BILI, count = 80) {
    return (this.logs.get(keyOf(botId,biliId(id))) || []).slice(-Math.max(1,Math.min(200,Number(count) || 80)));
  }

  async stop(botId, id = DEFAULT_BILI, cancelOnly = false, replacing = false) {
    const key = keyOf(botId,biliId(id));
    const run = this.runs.get(key);
    if (cancelOnly && (!run || run.ended || run.mode !== 'enroll' || !['starting','awaiting_confirmation'].includes(run.state))) return fail('没有待取消的首次授权');
    if (!replacing) this.restarts.delete(key);
    if (run) { run.end('stopped'); await run.closed; }
    return { ok:true, state:this.last.get(key) || 'stopped', stopped:!!run, msg:run ? '连接已停止' : '当前没有运行中的连接' };
  }

  async stopAll(botId) {
    for (const [key,pending] of this.restarts) if (pending.botId === botId) this.restarts.delete(key);
    const runs = [...this.runs.values()].filter(r => r.botId === botId);
    await Promise.all(runs.map(r => this.stop(botId,r.id)));
    return runs.length > 0;
  }

  async rpc(bot, method, p) {
    if (!bot) return fail('机器人不存在');
    if (p.bindingId !== undefined && p.slot !== undefined && p.slot !== p.bindingId) return fail('槽位不一致');
    const id = biliId(p.bindingId === undefined ? p.slot : p.bindingId);
    const key = keyOf(bot.id,id);
    const sup = this.sup;
    switch (method) {
      case 'bili.status': return this.status(bot.id,id,true);
      case 'bili.blackbox': return { log:this.lines(bot.id,id,p.lines).join('\n') };
      case 'bili.settingsGet': {
        const settings = sup.getBiliSettings(bot.id,id);
        return { ...settings, ok:true, settings, json:JSON.stringify(settings) };
      }
      case 'bili.settingsSet': {
        const next = typeof p.json === 'string' ? JSON.parse(p.json) : p.settings ?? p.value;
        const settings = sup.saveBiliSettings(bot.id,id,next);
        const old = this.runs.get(key);
        if (old?.ended) await old.closed;
        return { ok:true, settings, updatedAt:Date.now(), restartRequired:this.last.get(key) === 'restart_required' };
      }
      case 'bili.stop': return this.stop(bot.id,id);
      case 'bili.enrollCancel': return this.stop(bot.id,id,true);
      case 'bili.forget': {
        await this.stop(bot.id,id);
        if (this.runs.has(key)) return fail('槽位忙，请重新清除');
        const slot = slotOf(bot.id,id), old = sup.vault.get(slot);
        // Retain only the verified public identity for reauthorization. Never
        // transfer grants or prior drafts to another UID by forgetting a cookie.
        if (old) sup.vault.set(slot,{ selfId:old.selfId });
        if (id === DEFAULT_BILI) sup.vault.delete(`bili:${bot.id}`);
        this.last.set(key,'stopped');
        return { ok:true, state:'stopped' };
      }
      case 'bili.restart':
      case 'bili.reauthorize': {
        const old = this.runs.get(key);
        if (!old) break;
        if (this.restarts.has(key) || old.ended || old.state !== 'verified') return fail('请先等待当前操作结束或取消授权');
        const reservation = {botId:bot.id};
        this.restarts.set(key,reservation);
        await this.stop(bot.id,id,false,true);
        if (this.restarts.get(key) !== reservation) return fail('重启已取消');
        this.restarts.delete(key);
        break;
      }
    }
    const mode = ({ 'bili.enroll':'enroll', 'bili.reauthorize':'reauthorize', 'bili.importCookie':'import' })[method] || 'resume';
    const ack = this.start(bot.id,id,mode,p);
    // Android treats import.ok as identity verification, not a launch receipt.
    if (mode === 'import' && ack.ok) return this.runs.get(key).checked;
    return ack;
  }

  start(botId, id = DEFAULT_BILI, mode = 'resume', p = {}) {
    const sup = this.sup, bot = sup.getBot(botId), vault = sup.vault;
    if (!bot || !validId(bot.id) || !validId(id) || bot.enabled === false || bot.coreMode === 'external'
        || !bot.platforms?.some(x => x === 'bili' || x === 'bilibili')) return fail('B 站槽位不可用');
    if (!vault) return fail('授权保险箱不可用');
    const key = keyOf(bot.id,id), slot = slotOf(bot.id,id);
    if (this.runs.has(key) || this.restarts.has(key)) return fail('该槽位已有操作进行中，请先停止或取消');
    const enroll = mode === 'enroll', interactive = enroll || mode === 'reauthorize';
    let existing = vault.get(slot);
    const legacy = !existing && id === DEFAULT_BILI && mode === 'resume' && vault.get(`bili:${bot.id}`);
    let saved = existing;
    try {
      if (legacy?.cookie) saved = credential(legacy.cookie,legacy.selfId);
      if (mode === 'import') {
        if (p.expectedUid && existing?.selfId && p.expectedUid !== existing.selfId) return fail('UID 与槽位不符');
        saved = credential(p.rawCookie || p.cookie,existing?.selfId || p.expectedUid,p.acTimeValue);
      }
    } catch { return fail('需要有效的 SESSDATA、bili_jct 和匹配的 UID（首次导入需 DedeUserID）'); }
    if ((enroll || (mode === 'import' && p.newSlot === true)) && existing) return fail('槽位已绑定，请使用重新授权');
    if (!enroll && (!uid(saved?.selfId) || (!interactive && !saved.cookie))) {
      this.last.set(key,'reauth_required');
      return { ...fail(existing ? '请重新授权当前账号' : '请先添加账号'), state:'reauth_required' };
    }
    if (p.peer) return fail('此槽位未配置固定私信对端');
    const settings = sup.getBiliSettings(bot.id,id);
    if (!enroll && settings['write.grantsVersion'] !== 1) return fail('请先确认旧版写权限的迁移范围');
    if (!enroll && settings.enabled === false) return fail('B 站已停用');
    const token = randomBytes(32).toString('base64url');
    const input = enroll ? { enroll:true, interactive:true } : {
      selfId:saved.selfId, token, interactive, ...grants(settings),
      ...(!interactive ? { savedCookie:saved.cookie, refreshMeta:saved.refreshMeta } : {})
    };
    const bytes = Buffer.from(JSON.stringify(input));
    if (bytes.length > 16384) return fail('配置过大，请精简私信名单');
    const script = path.join(sup.repoRoot,'android','bili-protocol-host.mjs');
    const source = path.join(sup.repoRoot,'src','platforms','bilibili');
    if (!fs.existsSync(script) || !fs.existsSync(path.join(source,'authorized-client.mjs')) || !fs.existsSync(path.join(source,'service.mjs'))) return fail('B 站协议运行文件缺失');
    const env = { WHALE_BILI_SRC_DIR:source, WHALE_BILI_PROTOCOL_DIR:path.join(sup.botPaths(bot).stateDir,'bili-' + slotPath(id)) };
    for (const k of ['SystemRoot','WINDIR','TEMP','TMP','LANG','TZ']) if (process.env[k]) env[k] = process.env[k];
    const child = spawn(sup.nodeBin,[script],{ cwd:sup.repoRoot, windowsHide:true, stdio:['pipe','pipe','ignore'], env });
    const run = { botId:bot.id, id, mode, child, state:'starting', selfId:saved?.selfId, startedAt:Date.now() };
    let pending, pendingMeta, enrolled, timer, hardKill, close, checked;
    run.closed = new Promise(resolve => { close = resolve; });
    run.checked = new Promise(resolve => { checked = resolve; });
    this.runs.set(key,run);
    sup.procs.set(key,{ child, pid:child.pid, startedAt:run.startedAt, restarts:0, logs:[] });
    const current = () => this.runs.get(key) === run && !run.ended;
    const state = value => {
      run.state = value;
      if (value !== 'awaiting_confirmation') run.link = '';
      const lines = this.logs.get(key) || [];
      lines.push(`${new Date().toISOString()} ${value}`);
      this.logs.set(key,lines.slice(-200));
    };
    const deadline = (ms, reason) => {
      clearTimeout(timer);
      timer = setTimeout(() => run.end(reason),ms).unref();
    };
    run.end = (reason, closed = false) => {
      if (!current()) return;
      run.ended = true;
      clearTimeout(timer);
      state(reason);
      this.last.set(key,reason);
      pending = pendingMeta = enrolled = undefined;
      checked(fail(reason));
      if (run.scheduler) {
        try { run.scheduler.stop(); } catch {}
        run.scheduler = null;
        try { this.publish(bot,id,sup.getBiliSettings(bot.id,id),run.selfId,false); } catch {}
      }
      if (!closed) {
        child.kill('SIGTERM');
        hardKill = setTimeout(() => child.kill('SIGKILL'),1500).unref();
      }
    };
    const assertOwner = () => {
      const owned = vault.get(slot);
      const active = sup.getBot(bot.id);
      if (!current() || !active || active.coreId !== bot.coreId || active.enabled === false || active.coreMode === 'external'
          || !active.platforms?.some(x => x === 'bili' || x === 'bilibili') || JSON.stringify(owned) !== JSON.stringify(existing)) throw Error('slot_changed');
    };
    const commit = (selfId,cookie,refreshMeta) => {
      assertOwner();
      if (!existing) {
        const slots = vault.listSlots();
        if (slots.filter(k => k.startsWith(`bili:${bot.id}:`)).length >= 32) throw Error('slot_limit');
        if (slots.some(k => /^bili:[\w-]+:[\w-]+$/.test(k) && vault.get(k)?.selfId === selfId)) throw Error('already_bound');
      }
      saved = { selfId,cookie,refreshMeta,savedAt:Date.now() };
      vault.set(slot,saved);
      existing = saved;
      if (id === DEFAULT_BILI) vault.delete(`bili:${bot.id}`);
    };
    const accept = msg => {
      if (!object(msg)) throw Error();
      if (msg.type !== undefined) {
        if (!uid(msg.selfId)) throw Error();
        if (enroll) {
          if (msg.type !== 'enrolled_session' || run.state !== 'awaiting_confirmation' || enrolled || run.expiresAt <= Date.now()) throw Error();
          enrolled = { ...credential(msg.cookie,msg.selfId), refreshMeta:metadata(msg.meta ?? {}) };
          state('saving');
          return;
        }
        const live = run.state === 'verified';
        if (msg.selfId !== run.selfId || (!live && run.state !== 'awaiting_confirmation')) throw Error();
        if (msg.type === 'persist_session' && !pending) { pending = credential(msg.cookie,run.selfId).cookie; return; }
        if (msg.type !== 'refresh_meta') throw Error();
        const meta = metadata(msg.meta);
        if (!live) { if (!pending || pendingMeta) throw Error(); pendingMeta = meta; return; }
        // Automatic rotation is two frames. A crash between them must leave the
        // previous cookie and its matching refresh metadata together in the vault.
        if (pending && !meta.refreshToken) throw Error();
        commit(run.selfId,pending || saved.cookie,pending ? meta : { ...saved.refreshMeta,...meta });
        pending = undefined;
        return;
      }
      if (terminal.has(msg.state)) { run.end(msg.state); return; }
      if (msg.state === 'awaiting_confirmation' && interactive && run.state === 'starting' && challenge(msg.url,msg.expiresAt)) {
        run.link = msg.url; run.expiresAt = msg.expiresAt;
        state(msg.state); deadline(msg.expiresAt - Date.now(),'expired'); return;
      }
      if (enroll || msg.state !== 'verified' || msg.selfId !== run.selfId || !Number.isInteger(msg.port)
          || msg.port < 1024 || msg.port > 65535 || (run.port && run.port !== msg.port)) throw Error();
      assertOwner();
      if (!run.port) {
        if (interactive && (!pending || run.expiresAt <= Date.now())) throw Error();
        const policy = sup.getBiliSettings(bot.id,id);
        this.publish(bot,id,policy,run.selfId,true);
        const call = createFetchCaller({ httpUrl:`http://127.0.0.1:${msg.port}`, token });
        run.scheduler = startBiliBehavior({ dataDir:this.dataDir(bot,id), platform:'bilibili', managed:true,
          selfUid:run.selfId, log:{}, call:(...args) => {
            assertOwner();
            if (run.state !== 'verified') throw Error('disconnected');
            return call(...args);
          } });
        if (!run.scheduler?.behavior) throw Error();
        if (interactive || legacy || mode === 'import') commit(run.selfId,pending || saved.cookie,interactive ? pendingMeta : saved.refreshMeta);
        pending = pendingMeta = undefined;
        run.port = msg.port;
        state('verified');
        this.last.delete(key);
        checked({ ok:true, uid:run.selfId, state:'verified', msg:'账号已验证并连接' });
      }
      run.received = Number.isSafeInteger(msg.received) ? msg.received : 0;
      run.lastReceived = Number.isSafeInteger(msg.lastReceived) ? msg.lastReceived : 0;
      deadline(90000,'session_unconfirmed');
    };

    let buffer = '';
    state('starting'); deadline(mode === 'import' ? 12000 : 30000,'timeout');
    child.once('error',() => run.end('spawn_failed'));
    child.stdin.on('error',() => run.end('pipe_failed'));
    child.stdout.on('error',() => run.end('pipe_failed'));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk => {
      if (!current()) return;
      try {
        buffer += chunk;
        let nl;
        while (current() && (nl = buffer.indexOf('\n')) !== -1) {
          if (nl > 16384) throw Error();
          const line = buffer.slice(0,nl); buffer = buffer.slice(nl+1);
          accept(JSON.parse(line));
        }
        if (buffer.length > 16384) throw Error();
      } catch (e) { run.end(e.message === 'already_bound' ? 'already_bound' : 'protocol_failed'); }
    });
    child.once('close',(code,signal) => {
      clearTimeout(hardKill);
      if (current() && enrolled && code === 0 && !buffer) {
        try { commit(enrolled.selfId,enrolled.cookie,enrolled.refreshMeta); run.end('enrolled',true); }
        catch (e) { run.end(e.message === 'already_bound' ? 'already_bound' : 'session_save_failed',true); }
      }
      if (current()) run.end(run.state === 'verified' ? 'disconnected' : 'failed',true);
      if (this.runs.get(key) === run) this.runs.delete(key);
      if (sup.procs.get(key)?.child === child) sup.procs.delete(key);
      close();
      sup.onEvent({ type:'process-exit', role:'bili', botId:bot.id, bindingId:id, code, signal });
    });
    if (!child.pid) { run.end('spawn_failed'); return fail('协议宿主启动失败'); }
    child.stdin.end(bytes,() => bytes.fill(0));
    sup.onEvent({ type:'process-start', role:'bili', botId:bot.id, bindingId:id, pid:child.pid });
    return { ok:true, accepted:true, state:'starting', pid:child.pid, bindingId:id, msg:interactive ? '正在准备授权二维码' : '已提交启动请求，等待身份核验' };
  }
}
