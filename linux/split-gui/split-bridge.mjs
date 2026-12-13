/**
 * [layer: shell-linux] 双号读写分离 OneBot 11 Bridge（实现标准 OneBotCore Bridge 契约）。
 *
 * 铁律分工：
 * - 账号 A（听筒号 / Listener）：运行在物理级 readOnly=true 锁定下的内部协议端，**绝不调用任何写/发送接口**，
 *   只负责毫秒级接收群/私聊事件与纯只读元数据查询（群列表、群成员、消息历史、合并转发内容、图片 URL）；
 * - 账号 B（发言号 / Speaker）：运行在不可见 Xvfb 中的 100% 零篡改原版官方 QQ，经 X11GuiDriver 串行发送，
 *   承接全部 send_group_msg / send_private_msg / send_msg / upload_group_file 写操作；
 * - 双号身份自洽：自动将对外 self_id 对齐为发言号（speakerUin），过滤发言号自己发出的回显防止自回复死循环，
 *   让上层 Agent 核心零改动直接识别「@发言号」。
 */
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { BridgeError } from '../../src/bridge/error.mjs';

const READ_ONLY_ACTIONS = new Set([
  'get_group_list', 'get_group_info', 'get_group_member_list', 'get_group_member_info',
  'get_friend_list', 'get_stranger_info', 'get_msg', 'get_forward_msg',
  'get_image', 'get_record', 'get_file', 'get_message_images', 'get_message_videos',
  'get_group_msg_history', 'get_friend_msg_history', 'get_group_root_files', 'get_group_file_url'
]);

const WRITE_GUI_ACTIONS = new Set([
  'send_group_msg', 'send_private_msg', 'send_msg', 'upload_group_file'
]);

const SUPPORTED_ACTIONS = [
  ...WRITE_GUI_ACTIONS,
  ...READ_ONLY_ACTIONS,
  'get_login_info', 'get_status', 'can_send_image', 'can_send_record'
];

function extractOutboundParts(rawMessage, memberNameLookup = null) {
  const segs = Array.isArray(rawMessage)
    ? rawMessage
    : (typeof rawMessage === 'string' ? [{ type: 'text', data: { text: rawMessage } }] : []);
  const textParts = [];
  const imageRefs = [];
  for (const seg of segs) {
    if (!seg || typeof seg !== 'object') continue;
    const t = String(seg.type || '').toLowerCase();
    const d = seg.data && typeof seg.data === 'object' ? seg.data : {};
    if (t === 'text') {
      if (d.text) textParts.push(String(d.text));
    } else if (t === 'at') {
      const qq = String(d.qq || '').trim();
      if (qq === 'all') {
        textParts.push('@全体成员 ');
      } else if (qq) {
        const nick = String(d.name || (typeof memberNameLookup === 'function' ? memberNameLookup(qq) : '') || qq);
        textParts.push(`@${nick} `);
      }
    } else if (t === 'image') {
      const ref = String(d.file || d.path || d.url || '').trim();
      if (ref) imageRefs.push(ref);
    } else if (t === 'face') {
      if (d.text) textParts.push(String(d.text));
    }
  }
  return { text: textParts.join('').trim(), imageRefs };
}

async function materializeImageToTemp(ref) {
  const s = String(ref || '').trim();
  if (!s) return '';
  if (s.startsWith('file://')) {
    try {
      const p = fileURLToPath(s);
      return fs.existsSync(p) ? p : '';
    } catch { return ''; }
  }
  if (path.isAbsolute(s) && fs.existsSync(s)) return s;
  const mediaDir = path.join(os.tmpdir(), 'qq-desktop-media');
  fs.mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
  if (s.startsWith('base64://')) {
    const buf = Buffer.from(s.slice('base64://'.length), 'base64');
    const out = path.join(mediaDir, `img-${crypto.randomBytes(6).toString('hex')}.png`);
    fs.writeFileSync(out, buf);
    return out;
  }
  if (/^https?:\/\//i.test(s)) {
    const resp = await fetch(s, { signal: AbortSignal.timeout(15_000) });
    if (!resp.ok) return '';
    const buf = Buffer.from(await resp.arrayBuffer());
    const ct = String(resp.headers.get('content-type') || '');
    const ext = ct.includes('jpeg') || ct.includes('jpg') ? '.jpg' : '.png';
    const out = path.join(mediaDir, `img-${crypto.randomBytes(6).toString('hex')}${ext}`);
    fs.writeFileSync(out, buf);
    return out;
  }
  return '';
}

export class SplitGuiBridge extends EventEmitter {
  constructor(options = {}) {
    super();
    this.guiDriver = options.guiDriver;
    this.listenerPort = Number(options.listenerPort || 3101);
    this.listenerWsPort = Number(options.listenerWsPort || 3102);
    this.listenerToken = String(options.listenerToken || '').trim();
    this.speakerUin = String(options.speakerUin || '').trim();
    this.listenerUin = '';
    this.listenerOnline = false;
    this.sessionId = `split-gui-${crypto.randomBytes(6).toString('hex')}`;
    this.log = typeof options.log === 'function' ? options.log : () => {};

    this.ws = null;
    this.reconnectTimer = null;
    this.closed = false;
    this.groupNameCache = new Map(); // groupId -> groupName
    this.memberNameCache = new Map(); // `${groupId}:${userId}` -> card/nickname
  }

  setSpeakerUin(uin) {
    const clean = String(uin || '').trim();
    if (/^\d{5,12}$/.test(clean)) {
      this.speakerUin = clean;
      this.log(`SPEAKER_UIN_BOUND uin=${clean.slice(0, 3)}***`);
    }
  }

  capabilities() {
    return [...SUPPORTED_ACTIONS];
  }

  effectiveSelfUin() {
    const sp = Number(this.speakerUin || 0);
    if (sp > 0) return sp;
    const li = Number(this.listenerUin || 0);
    return li > 0 ? li : 0;
  }

  async probe() {
    const selfId = this.effectiveSelfUin();
    const ready = Boolean(selfId > 0 && (this.listenerOnline || this.guiDriver?.isRunning?.()));
    return {
      online: ready,
      online_known: true,
      authenticated: ready,
      sessionAuthorized: ready,
      user_id: selfId,
      uid: `u_split_${selfId || 'pending'}`,
      nickname: selfId ? String(selfId) : '',
      sessionId: this.sessionId,
      authorization: 'native-session'
    };
  }

  /** 向只读听筒号发起纯只读 HTTP 查询（硬白名单拦截一切写动作）。 */
  async _callListenerReadOnly(action, params = {}) {
    if (!READ_ONLY_ACTIONS.has(action) && action !== 'get_login_info' && action !== 'get_status') {
      throw new BridgeError('READ_ONLY_GUARD', `Listener account is strictly read-only; refused action: ${action}`, { retcode: 1403 });
    }
    const resp = await fetch(`http://127.0.0.1:${this.listenerPort}/`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.listenerToken ? { Authorization: `Bearer ${this.listenerToken}` } : {})
      },
      body: JSON.stringify({ action, params }),
      signal: AbortSignal.timeout(15_000)
    });
    const json = await resp.json();
    if (json?.retcode !== 0) {
      throw new BridgeError('LISTENER_QUERY_FAILED', json?.wording || `Listener query ${action} failed (retcode=${json?.retcode})`, { retcode: Number(json?.retcode) || 1500 });
    }
    return json.data;
  }

  connectListenerWs() {
    if (this.closed) return;
    clearTimeout(this.reconnectTimer);
    const url = `ws://127.0.0.1:${this.listenerWsPort}/${this.listenerToken ? `?access_token=${encodeURIComponent(this.listenerToken)}` : ''}`;
    const ws = new WebSocket(url, this.listenerToken ? { headers: { Authorization: `Bearer ${this.listenerToken}` } } : undefined);
    this.ws = ws;
    ws.on('open', async () => {
      this.listenerOnline = true;
      this.log('LISTENER_WS_CONNECTED (read-only ear online)');
      try {
        const info = await this._callListenerReadOnly('get_login_info');
        if (info?.user_id) this.listenerUin = String(info.user_id);
        const groups = await this._callListenerReadOnly('get_group_list');
        if (Array.isArray(groups)) {
          for (const g of groups) {
            if (g?.group_id && g?.group_name) this.groupNameCache.set(String(g.group_id), String(g.group_name));
          }
        }
      } catch {}
      this.emit('listener_connected', { listenerUin: this.listenerUin });
    });
    ws.on('message', (raw) => {
      try {
        const ev = JSON.parse(raw.toString('utf8'));
        this._handleListenerEvent(ev);
      } catch {}
    });
    ws.on('close', () => {
      this.listenerOnline = false;
      if (!this.closed) {
        this.reconnectTimer = setTimeout(() => this.connectListenerWs(), 2500);
        this.reconnectTimer.unref?.();
      }
    });
    ws.on('error', () => {});
  }

  _handleListenerEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.post_type === 'meta_event') {
      if (ev.self_id && !this.listenerUin) this.listenerUin = String(ev.self_id);
      return;
    }
    if (ev.post_type === 'message') {
      const senderId = String(ev.user_id ?? ev.sender?.user_id ?? '');
      // 顺手缓存群友名片供发消息 @ 补全使用
      if (ev.group_id && senderId) {
        const nick = String(ev.sender?.card || ev.sender?.nickname || '');
        if (nick) this.memberNameCache.set(`${ev.group_id}:${senderId}`, nick);
      }
      // 过滤发言号自己刚发出的回显，绝不引发自回复死循环！
      if (this.speakerUin && senderId === this.speakerUin) {
        return;
      }
      // 过滤听筒号自身回显
      if (this.listenerUin && senderId === this.listenerUin) {
        return;
      }
      // 将对外呈现的 self_id 统一对齐为发言号（speakerUin），让 Agent 核心精准识别 @发言号
      const effectiveSelf = this.effectiveSelfUin();
      const forwarded = {
        ...ev,
        self_id: effectiveSelf || ev.self_id
      };
      this.emit('event', forwarded);
      return;
    }
    // 转发群通知/撤回等只读通知事件
    if (ev.post_type === 'notice') {
      const effectiveSelf = this.effectiveSelfUin();
      this.emit('event', { ...ev, self_id: effectiveSelf || ev.self_id });
    }
  }

  async call(action, params = {}) {
    // 1) 写路径：全部走 100% 零篡改原版官方 QQ 的 X11 虚拟屏 GUI，绝不触碰听筒号！
    if (WRITE_GUI_ACTIONS.has(action)) {
      if (!this.guiDriver?.isRunning?.()) {
        throw new BridgeError('SPEAKER_OFFLINE', '发言号原版官方 QQ 未在运行，请先启动并在虚拟屏预览完成扫码登录', { retcode: 1503 });
      }
      if (action === 'upload_group_file') {
        const groupId = String(params.group_id || '').trim();
        const filePath = String(params.file || '').trim();
        if (!groupId || !filePath || !fs.existsSync(filePath)) {
          throw new BridgeError('INVALID_PARAMS', 'upload_group_file 需要合法的 group_id 与本地 file 路径', { retcode: 1400 });
        }
        await this.guiDriver.sendMessage({
          targetKey: `group:${groupId}`,
          searchQuery: groupId,
          filePath
        });
        return { ok: true, channel: 'unmodified-x11-gui' };
      }
      const isGroup = action === 'send_group_msg' || (action === 'send_msg' && (params.message_type === 'group' || Boolean(params.group_id)));
      const targetId = String(isGroup ? params.group_id : params.user_id || '').trim();
      if (!targetId) {
        throw new BridgeError('INVALID_PARAMS', '缺少发送目标 group_id / user_id', { retcode: 1400 });
      }
      const targetKey = `${isGroup ? 'group' : 'private'}:${targetId}`;
      const { text, imageRefs } = extractOutboundParts(params.message, (qq) => {
        if (isGroup) return this.memberNameCache.get(`${targetId}:${qq}`) || '';
        return '';
      });
      const localImages = [];
      for (const ref of imageRefs) {
        const p = await materializeImageToTemp(ref).catch(() => '');
        if (p) localImages.push(p);
      }
      if (!text && localImages.length === 0) {
        throw new BridgeError('INVALID_PARAMS', '消息正文与图片均为空', { retcode: 1400 });
      }
      const searchQuery = targetId; // QQ 官方 Ctrl+F 搜索栏支持直接按精确群号/QQ号定位
      await this.guiDriver.sendMessage({ targetKey, searchQuery, text, localImages });
      return { message_id: null, channel: 'unmodified-x11-gui' };
    }

    // 2) 读路径：全部走只读听筒号，零写包
    if (READ_ONLY_ACTIONS.has(action)) {
      if (!this.listenerOnline) {
        throw new BridgeError('LISTENER_OFFLINE', '听筒号尚未上线，请先扫码登录听筒号', { retcode: 1503 });
      }
      const data = await this._callListenerReadOnly(action, params);
      if (action === 'get_group_list' && Array.isArray(data)) {
        for (const g of data) {
          if (g?.group_id && g?.group_name) this.groupNameCache.set(String(g.group_id), String(g.group_name));
        }
      }
      return data;
    }

    throw new BridgeError('UNSUPPORTED', `双号零篡改 GUI 模式不支持高危/非必要写动作: ${action}`, { retcode: 1404 });
  }

  async close() {
    this.closed = true;
    clearTimeout(this.reconnectTimer);
    try { this.ws?.close(); } catch {}
    this.ws = null;
  }
}
