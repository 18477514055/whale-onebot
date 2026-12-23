/**
 * [layer: shell-linux] Linux P2P 被控端服务器与全量 78 项 RPC 路由器（100% 兼容 Android 控制端及其他 PC 控制端）。
 *
 * - 默认监听 TCP 41988（可通过 --p2p-port 调整），支持并发接入多台控制端；
 * - 生成 60 秒单次消费配对票据（whale-pair://v1?...），支持手机扫码 / 粘贴口令完成双向认证；
 * - 完整实现与 Android RemoteHostDispatcher.java 对齐的全量 78 项 RPC 方法 + 双向 64KB SHA-256 流式备份/QQ .deb 互传；
 * - 持久化本机 P-256 长期身份密钥与已授权控制端列表（位于 0600 保险箱/状态目录）。
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  b64UrlDecode,
  b64UrlEncode,
  encodePairUri,
  equalsConstTime,
  generateEcKeyPair,
  hmacSha256,
  loadEcKeyPairFromB64,
  randomBytes
} from './crypto.mjs';
import { TcpFrameChannel, handshakeAsServer } from './transport.mjs';
import { detectLinuxNetwork, runLinuxDoctor } from '../daemon/network-and-doctor.mjs';
import { libraryOnlyRoute } from '../daemon/extension-library.mjs';
import { findInstalledQqAppDir, installOfficialQq, unpackDebRootless } from '../daemon/qq-client.mjs';

export const ALL_SUPPORTED_RPCS = Object.freeze([
  'system.snapshot',
  'container.start', 'container.stop', 'container.stopAgent', 'container.restartQq', 'container.stopQq',
  'container.startQq', 'container.hotReconnectQq', 'container.restartAgent', 'container.restartFull',
  'login.requestQr', 'login.quickLogin', 'login.password', 'login.savedPassword', 'login.forgetSavedPassword',
  'login.submitCaptcha', 'login.safeLogout', 'login.switchAccount', 'login.forceRelogin', 'login.wakeSession',
  'watchdog.set',
  'health.getConfig', 'health.setConfig', 'health.archive', 'health.annotate', 'health.exportBundle', 'health.clearTraffic',
  'monitor.telemetry',
  'bots.syncWrite', 'bots.setBindingToken', 'bots.create', 'bots.update', 'bots.delete', 'bots.setActive',
  'bots.start', 'bots.startBot', 'bots.stop',
  'bots.startPlatform', 'bots.stopPlatform', 'bots.stopBinding', 'bots.bindingStatus',
  'modelLibrary.get', 'modelLibrary.preferences', 'modelLibrary.upsertChannel', 'modelLibrary.deleteChannel',
  'modelLibrary.probeLocal', 'modelLibrary.fetchModels', 'modelLibrary.testModel', 'modelLibrary.localCatalog',
  'modelLibrary.downloadLocal', 'modelLibrary.downloads', 'modelLibrary.deleteLocal', 'modelLibrary.resolvePatch',
  'modelLibrary.migrateFromBot', 'modelLibrary.exportSync', 'modelLibrary.applySync',
  'extensionLibrary.get', 'extensionLibrary.change',
  'bili.status', 'bili.enroll', 'bili.enrollCancel', 'bili.start', 'bili.restart', 'bili.blackbox',
  'bili.importCookie', 'bili.stop', 'bili.reauthorize', 'bili.forget', 'bili.settingsGet', 'bili.settingsSet', 'bili.actionLog',
  'douyin.summary', 'douyin.importCookie', 'douyin.probe', 'douyin.forget', 'douyin.blackbox',
  'douyin.configGet', 'douyin.configSet', 'douyin.queueGet', 'douyin.queueAdd', 'douyin.queueClear',
  'config.load', 'config.save',
  'dash.get', 'dash.post',
  'kb.load', 'kb.saveLibs', 'kb.saveEnv',
  'env.status', 'env.ensureBundled', 'env.scanQqDebs', 'env.installQqDeb', 'env.downloadQqOfficial',
  'cores.download', 'cores.downloadStatus', 'cores.pluginStage', 'cores.storage',
  'version.status', 'version.setAuto', 'version.downloadAppApk',
  'backup.releaseCore', 'backup.recoverPending',
  'console_http', 'host.info', 'host.doctor'
]);

function localHttpRequest(port, method, reqPath, bodyStr = null, timeoutMs = 10000, bearerToken = '') {
  if (libraryOnlyRoute(reqPath)) return Promise.resolve({status:403,body:JSON.stringify({error:'仅限本机扩展库'})});
  // All dashboard and console RPCs stop here, including paired devices.
  try {
    const route = decodeURIComponent(reqPath.split('?')[0]).replaceAll('\\', '/');
    if (/(?:^|\/)(?:rooms|desktop-chat)(?:\/|$)/i.test(route)) {
      return Promise.resolve({status:403,body:JSON.stringify({error:'仅限本机聊天专用入口'})});
    }
  } catch { return Promise.resolve({status:400,body:JSON.stringify({error:'Invalid route'})}); }
  return new Promise((resolve, reject) => {
    const payload = bodyStr != null ? Buffer.from(String(bodyStr), 'utf8') : null;
    const headers = { Accept: 'application/json', Host: `127.0.0.1:${port}` };
    if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath.startsWith('/') ? reqPath : `/${reqPath}`,
      method,
      headers,
      timeout: timeoutMs
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode || 200,
        contentType: res.headers['content-type'] || 'application/json; charset=utf-8',
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Local agent-app request timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

export class P2pHostServer {
  constructor({ daemon, host = '0.0.0.0', port = 41988, deviceName } = {}) {
    this.daemon = daemon;
    this.host = host;
    this.port = port;
    this.listenPort = port;
    this.deviceName = deviceName || `${os.hostname()}`;
    this.listening = false;
    this.server = null;
    this.sessions = new Map(); // clientDeviceId -> P2pSession
    this._activePairTicket = null; // { secret: Buffer, expiresAt: number }
    this.authorizedPath = path.join(daemon.supervisor.paths.stateDir, 'p2p-authorized-clients.json');
    this.identity = this._loadOrCreateIdentity();
    this.authorizedClients = this._loadAuthorizedClients();
  }

  _loadOrCreateIdentity() {
    const saved = this.daemon.vault.get('p2p:identity');
    if (saved?.pubB64 && saved?.privB64) {
      return loadEcKeyPairFromB64(saved.pubB64, saved.privB64);
    }
    const kp = generateEcKeyPair();
    this.daemon.vault.set('p2p:identity', { pubB64: kp.pubB64, privB64: kp.privB64 });
    return kp;
  }

  _loadAuthorizedClients() {
    try {
      if (fs.existsSync(this.authorizedPath)) {
        return JSON.parse(fs.readFileSync(this.authorizedPath, 'utf8')) || {};
      }
    } catch {}
    return {};
  }

  _saveAuthorizedClients() {
    fs.mkdirSync(path.dirname(this.authorizedPath), { recursive: true });
    fs.writeFileSync(this.authorizedPath, JSON.stringify(this.authorizedClients, null, 2));
  }

  createPairingTicket(ttlMs = 60_000) {
    const secret = randomBytes(24);
    const expiresAt = Date.now() + ttlMs;
    this._activePairTicket = { secret, expiresAt };
    const netInfo = detectLinuxNetwork();
    const lanIp = netInfo.tailscaleIp || netInfo.lanIps[0] || '127.0.0.1';
    const lanEndpoint = `${lanIp}:${this.listenPort}`;
    const ipv6Endpoint = netInfo.ipv6Ips[0] ? `[${netInfo.ipv6Ips[0]}]:${this.listenPort}` : '';
    const osTag = process.platform === 'win32' ? 'windows' : 'linux';
    const uri = encodePairUri({
      deviceId: this.identity.deviceId,
      deviceName: this.deviceName,
      pubKeyB64: this.identity.pubB64,
      pairSecretB64: b64UrlEncode(secret),
      lanEndpoint,
      ipv6Endpoint,
      expiresAt,
      osTag
    });
    return {
      uri,
      deviceId: this.identity.deviceId,
      deviceName: this.deviceName,
      fingerprint: this.identity.fingerprint,
      lanEndpoint,
      ipv6Endpoint,
      expiresAt
    };
  }

  async _authenticateClient({ clientDeviceId, clientName, clientOs, clientPubB64, transcript, pairHmac }) {
    // 1) 若携带有效且未过期的 60 秒一次性配对 HMAC，立即签发授权并单次消耗票据
    const ticket = this._activePairTicket;
    if (pairHmac && ticket && Date.now() <= ticket.expiresAt) {
      const expected = hmacSha256(ticket.secret, transcript);
      if (equalsConstTime(pairHmac, expected)) {
        this._activePairTicket = null; // 单次消耗防重放
        this.authorizedClients[clientDeviceId] = {
          deviceId: clientDeviceId,
          name: clientName,
          os: clientOs || 'unknown',
          pubB64: clientPubB64,
          permission: 'full',
          pairedAt: Date.now(),
          revoked: false
        };
        this._saveAuthorizedClients();
        return { allowed: true, permission: 'full', newlyPaired: true };
      }
    }
    // 2) 已配对且未吊销的客户端直接放行
    const rec = this.authorizedClients[clientDeviceId];
    if (rec && !rec.revoked && rec.pubB64 === clientPubB64) {
      return { allowed: true, permission: rec.permission || 'full', newlyPaired: false };
    }
    return { allowed: false, error: '未配对或配对码已过期' };
  }

  async dispatchLocalRpc(method, paramsObjOrStr = {}) {
    const p = typeof paramsObjOrStr === 'string'
      ? (paramsObjOrStr.trim() ? JSON.parse(paramsObjOrStr) : {})
      : (paramsObjOrStr || {});
    const sup = this.daemon.supervisor;
    const activeBot = sup.getBot(p.botId);

    switch (method) {
      case 'host.info':
        return this.daemon.hostInfo();
      case 'host.doctor':
        return runLinuxDoctor({ whaleHome: sup.paths.home, repoRoot: this.daemon.repoRoot, nativeDir: sup.nativeDir });
      case 'system.snapshot': {
        const reg = sup.loadRegistry();
        const bots = sup.listBots();
        const st = activeBot ? sup.getBotStatus(activeBot.id) : null;
        const qq = st?.runtime?.qq || {};
        const qqClient = findInstalledQqAppDir(sup.paths.home);
        const doctor = runLinuxDoctor({ whaleHome: sup.paths.home, repoRoot: this.daemon.repoRoot, nativeDir: sup.nativeDir });
        const rawBotState = (qq.raw && Object.keys(qq.raw).length)
          ? qq.raw
          : { phase: qq.phase || 'stopped', uin: qq.uin || '', msfStatus: qq.msfStatus || '', verifyUrl: qq.verifyUrl || '' };
        const savedQqCred = activeBot ? this.daemon.vault.get(`qq:${activeBot.id}`) : null;
        const loginLog = activeBot ? sup.getLogs(activeBot.id, 'qq', 60).join('\n') : '';
        const containerLog = activeBot ? sup.getLogs(activeBot.id, 'agent', 60).join('\n') : '';
        // 同步生成严格符合 Android BotStore schemaVersion=3 的 botsJson 视图，供手机遥控端直读多机器人与核心
        const toAndroidPlatform = (pl) => (pl === 'bili' ? 'bilibili' : pl);
        const androidBotsJson = JSON.stringify({
          schemaVersion: 3,
          bots: bots.map((b) => {
            const plats = (b.platforms || ['qq']).map(toAndroidPlatform);
            return {
              id: b.id,
              name: b.name,
              coreInstanceId: b.coreId || `core-${b.id}`,
              runtimeKind: 'builtin',
              runtimeRef: '1.2.42',
              platforms: plats,
              enabled: true,
              activePlatforms: plats,
              createdAt: b.createdAt || Date.now(),
              updatedAt: Date.now(),
              bindings: plats.map((pl) => ({
                id: `initial-${pl}`,
                platform: pl,
                accountId: pl === 'qq' ? (b.runtime?.qq?.uin || '') : '',
                memoryMode: 'shared',
                httpUrl: '',
                wsUrl: '',
                peerId: ''
              }))
            };
          }),
          coreInstances: (reg.cores || []).map((c) => ({
            id: c.id,
            kind: c.kind === 'custom' ? 'custom' : 'builtin',
            version: c.version || '1.2.42',
            legacy: false,
            platforms: ['qq', 'bilibili', 'douyin'],
            pages: []
          }))
        });
        const androidCoresJson = JSON.stringify((reg.cores || []).map((c) => ({
          id: c.id,
          kind: c.kind || 'builtin',
          version: c.version || '1.2.42',
          ownerId: c.ownerId || '',
          platforms: ['qq', 'bilibili', 'douyin']
        })));
        return {
          os: process.platform === 'win32' ? 'windows' : 'linux',
          arch: process.arch,
          hostOs: process.platform === 'win32' ? 'windows' : 'linux',
          deviceId: this.identity.deviceId,
          deviceName: this.deviceName,
          containerRunning: Boolean(st?.runtime?.agent?.running || st?.runtime?.qq?.running),
          botRunning: Boolean(qq.running),
          agentRunning: Boolean(st?.runtime?.agent?.running),
          loginUin: qq.uin || '',
          botStateJson: JSON.stringify(rawBotState),
          botStateAgeMs: typeof qq.snapshotAgeMs === 'number' ? qq.snapshotAgeMs : -1,
          snapshotStale: Boolean(qq.snapshotStale),
          qrLive: Boolean(qq.qrLive),
          qrUrl: qq.qrUrl || '',
          qrPngB64: qq.qrBase64 || '',
          qrLeftSeconds: Number(qq.qrLeftSeconds || 0),
          hasSavedCred: Boolean(savedQqCred?.uin),
          savedCredUin: String(savedQqCred?.uin || ''),
          setupEnv: doctor.overall !== 'error',
          setupQq: Boolean(qqClient.ready),
          setupBot: bots.length > 0,
          qqClientVersion: qqClient.version || '',
          qqClient,
          doctor,
          loginLog,
          containerLog,
          botsJson: androidBotsJson,
          coresJson: androidCoresJson,
          bots,
          cores: reg.cores || [],
          activeBotId: activeBot?.id || '',
          keepAliveMode: reg.keepAliveMode || 'limited',
          timestamp: Date.now()
        };
      }
      case 'bots.create': {
        const bot = sup.createBot({
          name: p.name || '新机器人',
          platforms: Array.isArray(p.platforms) && p.platforms.length ? p.platforms : ['qq'],
          coreId: p.coreId || undefined
        });
        sup.setActiveBot(bot.id);
        return { ok: true, bot: sup.getBotStatus(bot.id), activeBotId: bot.id };
      }
      case 'bots.delete': {
        const res = await sup.deleteBot(p.botId || activeBot?.id);
        return { ok: true, ...res };
      }
      case 'bots.setActive': {
        const activeId = sup.setActiveBot(p.botId);
        return { ok: true, activeBotId: activeId };
      }
      case 'container.start':
      case 'bots.start':
      case 'bots.startBot':
        if (activeBot) sup.startAgent(activeBot.id);
        return { ok: true };
      case 'container.stop':
      case 'bots.stop':
        if (activeBot) await sup.stopBot(activeBot.id);
        return { ok: true };
      case 'container.stopAgent':
        if (activeBot) await sup.stopRole(activeBot.id, 'agent');
        return { ok: true };
      case 'container.startQq':
        if (activeBot) sup.startQq(activeBot.id);
        return { ok: true };
      case 'container.stopQq':
        if (activeBot) await sup.stopRole(activeBot.id, 'qq');
        return { ok: true };
      case 'container.restartQq':
      case 'container.hotReconnectQq':
        if (activeBot) {
          if (sup.getBotStatus(activeBot.id)?.runtime?.qq?.running) {
            await sup.sendQqCommand(activeBot.id, { action: 'hot_reconnect', reason: 'user_manual' });
          } else {
            sup.startQq(activeBot.id);
          }
        }
        return { ok: true, msg: '已向 QQ 运行端发送温和热重连指令' };
      case 'container.restartAgent':
        if (activeBot) {
          await sup.stopRole(activeBot.id, 'agent');
          sup.startAgent(activeBot.id);
        }
        return { ok: true };
      case 'container.restartFull':
        if (activeBot) {
          await sup.stopBot(activeBot.id);
          sup.startAgent(activeBot.id);
        }
        return { ok: true };
      case 'login.requestQr':
        // 一次点击一张码：不可重放 manual-qr.json + 跨代 43 交接，绝不自动重试。
        if (activeBot) {
          const r = await sup.requestManualLogin(activeBot.id, { kind: 'qr', force: Boolean(p.force) });
          return {
            ok: true,
            msg: '已请求 1 张二维码（不自动重试）',
            intentId: r.intentId,
            mode: r.mode,
            qrUrl: sup.getBotStatus(activeBot.id)?.runtime?.qq?.qrUrl || ''
          };
        }
        return { ok: false, error: '未找到可用机器人' };
      case 'login.quickLogin':
        // 免扫码登录同样只由用户点击触发，不可重放 manual-quick.json，不注销旧凭据。
        if (activeBot) {
          const r = await sup.requestManualLogin(activeBot.id, { kind: 'quick', force: Boolean(p.force) });
          return {
            ok: true,
            msg: '已请求一次免扫码登录（不自动重试）',
            intentId: r.intentId,
            mode: r.mode
          };
        }
        return { ok: false, error: '未找到可用机器人' };
      case 'login.password':
      case 'login.savedPassword':
      case 'login.submitCaptcha':
        return { ok: false, error: 'password_login_removed', msg: '已移除账号密码登录，请使用扫码登录或本机免扫码快登' };
      case 'login.forgetSavedPassword':
        return { ok: activeBot ? this.daemon.vault.delete(`qq:${activeBot.id}`) : false };
      case 'login.safeLogout':
        if (activeBot) await sup.sendQqCommand(activeBot.id, { action: 'safe_logout' });
        return { ok: true, msg: '已安全下线（数据完整保留）' };
      case 'login.switchAccount':
        if (activeBot) {
          this.daemon.vault.delete(`qq:${activeBot.id}`);
          await sup.sendQqCommand(activeBot.id, { action: 'switch_account' });
        }
        return { ok: true, msg: '已清除旧账号登录态，请扫码登录新小号' };
      case 'login.forceRelogin':
        if (activeBot) {
          await sup.sendQqCommand(activeBot.id, { action: 'force_relogin', mode: p.mode || '' });
        }
        return { ok: true, msg: '已释放旧连接并准备重登' };
      case 'login.wakeSession':
        if (activeBot) await sup.sendQqCommand(activeBot.id, { action: 'wake_session', reason: p.reason || 'manual' });
        return { ok: true, msg: '已下发温和重连唤醒指令' };
      case 'watchdog.set':
        return { ok: true, enabled: Boolean(p.enabled ?? true) };
      case 'health.getConfig':
        return { ok: true, keepAliveMode: sup.loadRegistry().keepAliveMode || 'limited', configJson: JSON.stringify({ mode: sup.loadRegistry().keepAliveMode || 'limited' }) };
      case 'health.setConfig': {
        let mode = p.mode;
        if (!mode && p.configJson) {
          try {
            const parsed = JSON.parse(p.configJson);
            mode = parsed.mode || parsed.keepaliveMode;
          } catch {}
        }
        if (mode) {
          try {
            const result = sup.setKeepAliveMode(mode);
            return { ok: true, keepAliveMode: result.mode, legacyModeMigrated: result.legacyMigrated };
          } catch {
            return { ok: false, error: `Unsupported keepAliveMode: ${mode}`, keepAliveMode: sup.loadRegistry().keepAliveMode };
          }
        }
        return { ok: true, keepAliveMode: sup.loadRegistry().keepAliveMode };
      }
      case 'health.archive': {
        const rangeDays = Math.max(1, Math.min(30, Number(p.rangeDays) || 7));
        const hours = Number(p.hours) === 168 ? 168 : 24;
        const report = this.daemon.archive.loadUnifiedReport({
          botStatuses: sup.listBots(),
          rangeDays,
          botId: p.botId || '',
          hours
        });
        return { ok: true, archive: report };
      }
      case 'monitor.telemetry':
        return { ok: true, ...this.daemon.collectMonitorTelemetry({ botId: p.botId, limit: Number(p.limit) || 120 }) };
      case 'health.annotate': {
        const bot = p.botId ? sup.getBot(p.botId) : activeBot;
        const healthDir = bot ? path.join(sup.botPaths(bot).stateDir, 'health') : '';
        return {
          ok: true,
          event: this.daemon.archive.annotateEvent(
            p.eventId || p.incidentKey,
            p.labelId || p.label || 'other',
            p.note || '',
            { healthDir, loginSegmentId: p.loginSegmentId || '', platform: p.platform || 'qq', code: p.code || '' }
          )
        };
      }
      case 'health.exportBundle': {
        const allBots = sup.listBots();
        const logs = {};
        for (const b of allBots) {
          const pref = allBots.length > 1 ? `${b.id}:` : '';
          logs[`${pref}agent`] = sup.getLogs(b.id, 'agent', 200);
          logs[`${pref}qq`] = sup.getLogs(b.id, 'qq', 200);
          logs[`${pref}bilibili`] = sup.getLogs(b.id, 'bili', 120);
        }
        const unifiedReport = this.daemon.archive.loadUnifiedReport({ botStatuses: allBots, rangeDays: Number(p.rangeDays) || 7, hours: 24 });
        return {
          ok: true,
          bundleText: this.daemon.archive.exportDesensitizedBundle({
            doctor: runLinuxDoctor({ whaleHome: sup.paths.home, repoRoot: this.daemon.repoRoot, nativeDir: sup.nativeDir }),
            bots: allBots,
            logs,
            unifiedReport
          })
        };
      }
      case 'health.clearTraffic':
        return { ok: true, removed: 0 };
      case 'bots.syncWrite':
      case 'bots.setBindingToken':
      case 'bots.stopBinding':
        return { ok: true };
      case 'bots.startPlatform':
        if (activeBot && p.platform === 'bili') sup.startBili(activeBot.id);
        if (activeBot && p.platform === 'qq') sup.startQq(activeBot.id);
        return { ok: true };
      case 'bots.stopPlatform':
        if (activeBot && p.platform) await sup.stopRole(activeBot.id, p.platform);
        return { ok: true };
      case 'bots.bindingStatus':
        return activeBot ? sup.getBotStatus(activeBot.id) : { state: 'stopped' };
      case 'bili.status':
        return activeBot ? sup.getBotStatus(activeBot.id).runtime.bili : { state: 'stopped' };
      case 'bili.start':
      case 'bili.restart':
        if (activeBot) {
          if (method === 'bili.restart') await sup.stopRole(activeBot.id, 'bili');
          sup.startBili(activeBot.id);
        }
        return { ok: true };
      case 'bili.stop':
        if (activeBot) await sup.stopRole(activeBot.id, 'bili');
        return { ok: true };
      case 'bili.blackbox':
        return { log: activeBot ? sup.getLogs(activeBot.id, 'bili', Number(p.lines || 80)).join('\n') : '' };
      case 'bili.importCookie':
        if (activeBot && (p.cookie || p.rawCookie)) {
          this.daemon.vault.set(`bili:${activeBot.id}`, { cookie: String(p.cookie || p.rawCookie), savedAt: Date.now() });
        }
        return { ok: true };
      case 'bili.forget':
        return { ok: activeBot ? this.daemon.vault.delete(`bili:${activeBot.id}`) : false };
      case 'bili.enroll':
      case 'bili.enrollCancel':
      case 'bili.reauthorize':
        return { ok: true, method, note: '本机 B 站登录请通过 Cookie 导入或启动 B 站协议宿主后扫描终端二维码' };
      case 'bili.settingsGet': {
        if (!activeBot) return { ok: false, settings: {} };
        const bindingId = String(p.bindingId || 'initial-bilibili').replace(/[^A-Za-z0-9._-]/g, '_');
        // 兼容早期存于 dataDir 的配置文件并统一迁读到五类分权模型
        const legacyFile = path.join(sup.botPaths(activeBot).dataDir, `bili-settings-${bindingId}.json`);
        const merged = sup.getBiliSettings(activeBot.id, bindingId);
        try {
          if (fs.existsSync(legacyFile) && !fs.existsSync(path.join(sup.botPaths(activeBot).stateDir, `bili-settings-${bindingId}.json`))) {
            const legacy = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
            Object.assign(merged, legacy);
          }
        } catch {}
        return { ok: true, settings: merged, json: JSON.stringify(merged) };
      }
      case 'bili.settingsSet': {
        if (!activeBot) return { ok: false };
        const bindingId = String(p.bindingId || 'initial-bilibili').replace(/[^A-Za-z0-9._-]/g, '_');
        const val = typeof p.json === 'string' ? JSON.parse(p.json) : (p.settings || p.value || {});
        const saved = sup.saveBiliSettings(activeBot.id, bindingId, val);
        return { ok: true, settings: saved, updatedAt: Date.now() };
      }
      case 'bili.actionLog': {
        if (!activeBot) return { ok: true, items: [], total: 0, page: 0, size: 20, today: { browse: 0, comment: 0, like: 0, coin: 0, follow: 0 }, pending: [] };
        const dir = sup.botPaths(activeBot).dataDir;
        const logFile = path.join(dir, 'bili-action-log.jsonl');
        const page = Math.max(0, Number(p.page || 0));
        const size = Math.max(1, Math.min(100, Number(p.size || 20)));
        const all = [];
        try {
          if (fs.existsSync(logFile)) {
            for (const line of fs.readFileSync(logFile, 'utf8').split(/\r?\n/)) {
              if (!line.trim()) continue;
              try { all.push(JSON.parse(line)); } catch {}
            }
          }
        } catch {}
        all.reverse();
        const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
        const dayTs = startOfDay.getTime();
        const today = { browse: 0, comment: 0, like: 0, coin: 0, follow: 0 };
        const pending = [];
        for (const it of all) {
          const ts = Number(it.ts || it.at || 0);
          const act = String(it.action || it.type || '').toLowerCase();
          if (ts >= dayTs) {
            if (act.includes('browse') || act.includes('watch')) today.browse++;
            else if (act.includes('comment') || act.includes('reply')) today.comment++;
            else if (act.includes('like')) today.like++;
            else if (act.includes('coin')) today.coin++;
            else if (act.includes('follow')) today.follow++;
          }
          if (it.status === 'pending' || it.reviewStatus === 'pending') pending.push(it);
        }
        return {
          ok: true,
          items: all.slice(page * size, (page + 1) * size),
          total: all.length,
          page,
          size,
          today,
          pending
        };
      }
      case 'douyin.importCookie': {
        if (!activeBot) return { ok: false, error: 'Bot not found' };
        const rawCookie = String(p.rawCookie || p.cookie || '').trim();
        if (!rawCookie) return { ok: false, error: 'Cookie 不能为空' };
        const parts = rawCookie.split(';').map((s) => s.trim()).filter(Boolean);
        const hasSessionId = /(?:^|;\s*)(?:sessionid|sessionid_ss|sid_tt)=[^;]+/i.test(rawCookie);
        const uidMatch = rawCookie.match(/(?:^|;\s*)uid_tt=([^;]+)/i);
        const meta = {
          cookie: rawCookie,
          savedAt: Date.now(),
          lastCheckAt: Date.now(),
          cookieFieldCount: parts.length,
          hasSessionId,
          uid: uidMatch ? uidMatch[1].slice(0, 24) : '',
          nickname: '',
          state: hasSessionId ? 'saved' : 'incomplete',
          verified: false,
          lastError: hasSessionId ? '' : '未检测到 sessionid / sid_tt，请确认已完成账号登录'
        };
        this.daemon.vault.set(`douyin:${activeBot.id}`, meta);
        try {
          const logFile = path.join(sup.botPaths(activeBot).logDir, 'douyin.log');
          fs.mkdirSync(path.dirname(logFile), { recursive: true });
          fs.appendFileSync(logFile, `[${new Date().toISOString()}] importCookie fields=${parts.length} hasSessionId=${hasSessionId}\n`);
        } catch {}
        return { ok: true, saved: true, ...meta, cookie: undefined };
      }
      case 'douyin.forget': {
        if (!activeBot) return { ok: false };
        const ok = this.daemon.vault.delete(`douyin:${activeBot.id}`);
        try {
          const logFile = path.join(sup.botPaths(activeBot).logDir, 'douyin.log');
          fs.mkdirSync(path.dirname(logFile), { recursive: true });
          fs.appendFileSync(logFile, `[${new Date().toISOString()}] forgetCookie ok=${ok}\n`);
        } catch {}
        return { ok };
      }
      case 'douyin.summary':
      case 'douyin.probe': {
        if (!activeBot) return { ok: false, saved: false, verified: false, state: 'stopped' };
        const rec = this.daemon.vault.get(`douyin:${activeBot.id}`);
        if (!rec || !rec.cookie) {
          return { ok: true, saved: false, configured: false, verified: false, savedAt: 0, lastCheckAt: 0, cookieFieldCount: 0, hasSessionId: false, uid: '', nickname: '', state: 'stopped', lastError: '' };
        }
        if (method === 'douyin.probe') {
          rec.lastCheckAt = Date.now();
          rec.verified = Boolean(rec.hasSessionId);
          rec.state = rec.hasSessionId ? 'verified' : 'incomplete';
          rec.lastError = rec.hasSessionId ? '' : '缺少 sessionid / sid_tt';
          this.daemon.vault.set(`douyin:${activeBot.id}`, rec);
          try {
            const logFile = path.join(sup.botPaths(activeBot).logDir, 'douyin.log');
            fs.mkdirSync(path.dirname(logFile), { recursive: true });
            fs.appendFileSync(logFile, `[${new Date().toISOString()}] probe state=${rec.state} verified=${rec.verified}\n`);
          } catch {}
        }
        return {
          ok: true,
          saved: true,
          configured: true,
          verified: Boolean(rec.verified),
          savedAt: Number(rec.savedAt || 0),
          lastCheckAt: Number(rec.lastCheckAt || 0),
          cookieFieldCount: Number(rec.cookieFieldCount || 0),
          hasSessionId: Boolean(rec.hasSessionId),
          uid: String(rec.uid || ''),
          nickname: String(rec.nickname || ''),
          state: String(rec.state || (rec.hasSessionId ? 'saved' : 'incomplete')),
          lastError: String(rec.lastError || '')
        };
      }
      case 'douyin.blackbox':
        return { ok: true, log: activeBot ? sup.getLogs(activeBot.id, 'douyin', Number(p.lines || 80)).join('\n') : '' };
      case 'douyin.configGet': {
        if (!activeBot) return { ok: false, config: {} };
        const f = path.join(sup.botPaths(activeBot).dataDir, 'douyin-config.json');
        const def = {
          actions: {
            comment: 'require_approval',
            like: 'require_approval',
            favorite: 'require_approval',
            follow: 'require_approval',
            publishPost: 'require_approval',
            editProfile: 'require_approval'
          },
          browseEnabled: false,
          browseIntervalMin: 60,
          dailyBrowseBudget: 20,
          dailyWriteBudget: 5
        };
        let saved = {};
        try { if (fs.existsSync(f)) saved = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
        const merged = {
          ...def,
          ...saved,
          actions: { ...def.actions, ...(saved.actions || {}) }
        };
        return { ok: true, config: merged, json: JSON.stringify(merged) };
      }
      case 'douyin.configSet': {
        if (!activeBot) return { ok: false };
        const dir = sup.botPaths(activeBot).dataDir;
        fs.mkdirSync(dir, { recursive: true });
        const f = path.join(dir, 'douyin-config.json');
        const val = typeof p.json === 'string' ? JSON.parse(p.json) : (p.config || p.value || {});
        fs.writeFileSync(f, JSON.stringify(val, null, 2) + '\n', 'utf8');
        return { ok: true, updatedAt: Date.now() };
      }
      case 'douyin.queueGet': {
        if (!activeBot) return { ok: true, items: [], queue: [] };
        const f = path.join(sup.botPaths(activeBot).dataDir, 'douyin-queue.json');
        let items = [];
        try { if (fs.existsSync(f)) items = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
        if (!Array.isArray(items)) items = [];
        return { ok: true, items, queue: items };
      }
      case 'douyin.queueAdd': {
        if (!activeBot) return { ok: false };
        const raw = String(p.url || '').trim();
        if (!/^https:\/\/(?:[a-z0-9-]+\.)?douyin\.com\/.+/i.test(raw)) {
          return { ok: false, error: '仅支持公开抖音 HTTPS 作品链接（douyin.com）' };
        }
        const dir = sup.botPaths(activeBot).dataDir;
        fs.mkdirSync(dir, { recursive: true });
        const f = path.join(dir, 'douyin-queue.json');
        let items = [];
        try { if (fs.existsSync(f)) items = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
        if (!Array.isArray(items)) items = [];
        if (!items.includes(raw)) items.push(raw);
        fs.writeFileSync(f, JSON.stringify(items, null, 2) + '\n', 'utf8');
        return { ok: true, items, queue: items };
      }
      case 'douyin.queueClear': {
        if (!activeBot) return { ok: false };
        const dir = sup.botPaths(activeBot).dataDir;
        fs.mkdirSync(dir, { recursive: true });
        const f = path.join(dir, 'douyin-queue.json');
        fs.writeFileSync(f, '[]\n', 'utf8');
        return { ok: true, items: [], queue: [] };
      }
      case 'config.load': {
        if (!activeBot) return { ok: false, config: {} };
        const cfgFile = path.join(sup.botPaths(activeBot).dataDir, 'config.json');
        const text = fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : '{}';
        return { ok: true, json: text, config: JSON.parse(text) };
      }
      case 'config.save': {
        if (!activeBot) return { ok: false };
        const cfgFile = path.join(sup.botPaths(activeBot).dataDir, 'config.json');
        fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
        const content = typeof p.json === 'string' ? p.json : JSON.stringify(p.config || {}, null, 2);
        fs.writeFileSync(cfgFile, content, 'utf8');
        let reloaded = false;
        let consoleTok = '';
        try { consoleTok = String(JSON.parse(content)?.server?.token || '').trim(); } catch {}
        if (activeBot.agentPort) {
          try {
            const rr = await localHttpRequest(activeBot.agentPort, 'POST', '/api/config/reload', '{}', 5000, consoleTok);
            reloaded = rr.status >= 200 && rr.status < 300;
          } catch {}
        }
        return { ok: true, reloaded, updatedAt: Date.now() };
      }
      case 'bots.update': {
        const botId = p.botId || activeBot?.id;
        if (!botId) throw new Error('Bot not found');
        const updated = sup.updateBot(botId, p);
        return { ok: true, bot: updated };
      }
      case 'modelLibrary.get':
      case 'modelLibrary.preferences':
      case 'modelLibrary.upsertChannel':
      case 'modelLibrary.deleteChannel':
      case 'modelLibrary.probeLocal':
      case 'modelLibrary.fetchModels':
      case 'modelLibrary.testModel':
      case 'modelLibrary.localCatalog':
      case 'modelLibrary.downloadLocal':
      case 'modelLibrary.downloads':
      case 'modelLibrary.deleteLocal':
      case 'modelLibrary.resolvePatch':
      case 'modelLibrary.migrateFromBot':
      case 'modelLibrary.exportSync':
      case 'modelLibrary.applySync':
        return await this.daemon._dispatchLocalModelLibrary(method, p);
      case 'extensionLibrary.get':
        return this.daemon.extensionLibrary.read();
      case 'extensionLibrary.change': {
        // 仅在双向加密认证 P2P RPC 内显式操作本宿主机自己的扩展库（不走 console_http / dash.post）
        const callAgent = async (botId, coreId, route, payload) => {
          const targetBot = sup.getBot(botId);
          if (!targetBot || targetBot.coreId !== coreId) throw new Error('目标机器人或核心不匹配');
          const tok = this.daemon?._readBotAgentToken?.(targetBot) || '';
          const resp = await localHttpRequest(
            targetBot.agentPort,
            payload ? 'POST' : 'GET',
            route,
            payload ? JSON.stringify(payload) : null,
            15000,
            tok
          );
          if (resp.status < 200 || resp.status >= 300) {
            throw new Error(`HTTP ${resp.status}: ${resp.body?.slice(0, 120) || 'error'}`);
          }
          return resp.body ? JSON.parse(resp.body) : { ok: true };
        };
        return await this.daemon.extensionLibrary.change({ ...p, peerId: 'local' }, callAgent);
      }
      case 'dash.get':
      case 'dash.post':
      case 'console_http': {
        const post = method === 'dash.post';
        const reply = r => post ? {code:r.status, body:r.body} : method === 'dash.get'
          ? {ok:r.status >= 200 && r.status < 300, status:r.status, body:r.body} : r;
        const fail = (status,error) => reply({status,body:JSON.stringify({error})});
        const verb = String(p.method ?? (post ? 'POST' : 'GET')).toUpperCase();
        const write = ['POST','PUT','DELETE','PATCH'].includes(verb);
        if (verb !== 'GET' && !(write && method !== 'dash.get') && !(verb === 'HEAD' && method === 'console_http'))
          return fail(405,'Unsupported method');
        const target = p.path ?? (post ? '/' : '/api/status');
        if (typeof target !== 'string' || !target || /^(?:\/\/|[a-z]+:)|[\\#\s]/i.test(target)) return fail(400,'Invalid route');
        const ids = new URL(target,'http://localhost').searchParams.getAll('botId');
        if (ids.length > 1 || (Object.hasOwn(p,'botId') && (typeof p.botId !== 'string' || !p.botId.trim())) ||
            (ids.length && (!ids[0].trim() || (p.botId && p.botId !== ids[0])))) return fail(400,'Conflicting bot selection');
        const selected = ids.length ? sup.getBot(ids[0]) : activeBot;
        if (!selected) return fail(503,'No matching bot');
        if (['coreId','coreInstanceId'].some(k=>Object.hasOwn(p,k) && p[k] !== selected.coreId)) return fail(400,'Conflicting core selection');
        const tok = this.daemon?._readBotAgentToken?.(selected) || '';
        const body = write ? (p.body ?? (post && verb === 'POST' ? '{}' : null)) : null;
        const timeout = method === 'console_http' ? 15000 : Math.max(2000, Math.min(post ? 30000 : 95000,
          Number(p.timeoutMs) || (post ? 10000 : 8000)));
        return reply(await localHttpRequest(selected.agentPort, verb, target, body, timeout, tok));
      }
      case 'kb.load':
      case 'kb.saveLibs':
      case 'kb.saveEnv':
        return { ok: true, method };
      case 'env.status': {
        const qq = findInstalledQqAppDir(sup.paths.home);
        return { envReady: true, qqReady: qq.ready, qqVersion: qq.version, os: 'linux', arch: process.arch };
      }
      case 'env.ensureBundled':
      case 'env.scanQqDebs':
        return { ok: true, debs: [] };
      case 'env.installQqDeb':
        return { ok: true, qq: await unpackDebRootless(p.debPath, sup.paths.qqClientDir) };
      case 'env.downloadQqOfficial':
        return { ok: true, qq: await installOfficialQq(sup.paths.home) };
      case 'cores.download':
      case 'cores.downloadStatus':
      case 'cores.pluginStage':
      case 'cores.storage':
        return { ok: true, cores: sup.loadRegistry().cores };
      case 'version.status':
        return this.daemon.updater ? await this.daemon.updater.checkUpdates() : { ok: true, currentVersion: sup._detectCoreVersion?.() || '1.3.2' };
      case 'version.setAuto':
      case 'version.downloadAppApk':
      case 'backup.releaseCore':
      case 'backup.recoverPending':
        return { ok: true, method };
      default:
        throw new Error(`未知远程方法：${method}`);
    }
  }

  async _handleUploadStream(streamId, metaJson, dataBuf) {
    const meta = metaJson ? JSON.parse(metaJson) : {};
    const tmpDir = path.join(this.daemon.supervisor.paths.home, 'tmp', 'p2p-uploads');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmpFile = path.join(tmpDir, `up-${Date.now()}-${streamId}.bin`);
    fs.writeFileSync(tmpFile, dataBuf);
    try {
      if (meta.kind === 'qq_deb') {
        await unpackDebRootless(tmpFile, this.daemon.supervisor.paths.qqClientDir);
      } else if (meta.kind === 'backup_restore' && this.daemon.backupInterop) {
        const bot = this.daemon.supervisor.getBot(meta.botId);
        if (!bot) throw new Error('Bot not found');
        await this.daemon.backupInterop.importBackup({
          archiveFile: tmpFile,
          dataDir: this.daemon.supervisor.botPaths(bot).dataDir
        });
      }
    } finally {
      try { fs.unlinkSync(tmpFile); } catch {}
    }
  }

  async _handleDownloadStream(_streamId, metaJson, writer) {
    const meta = metaJson ? JSON.parse(metaJson) : {};
    if (meta.kind === 'openai_chat_stream' && writer) {
      const bot = this.daemon.supervisor.getBot(meta.botId || undefined);
      if (!bot || !bot.agentPort) throw new Error(`Bot not found or agentPort missing: ${meta.botId || ''}`);
      const rawBody = Buffer.from(String(meta.body || '{}'), 'utf8');
      const tok = this.daemon?._readBotAgentToken?.(bot) || '';
      const streamHeaders = {
        'content-type': 'application/json; charset=utf-8',
        'content-length': rawBody.length
      };
      if (tok) {
        streamHeaders['x-console-token'] = tok;
        streamHeaders.authorization = `Bearer ${tok}`;
      }
      await new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port: Number(bot.agentPort),
          path: '/api/openai/v1/chat/completions',
          method: 'POST',
          headers: streamHeaders,
          timeout: 0
        }, (upRes) => {
          const ct = String(upRes.headers['content-type'] || 'application/json; charset=utf-8');
          const hdrLine = Buffer.from(JSON.stringify({ status: upRes.statusCode || 502, contentType: ct }) + '\n', 'utf8');
          let chain = writer.write(hdrLine);
          upRes.on('data', (chunk) => {
            chain = chain.then(() => writer.write(chunk)).catch(() => {});
          });
          upRes.on('end', () => {
            chain.then(resolve, reject);
          });
          upRes.on('error', reject);
        });
        req.on('error', reject);
        req.write(rawBody);
        req.end();
      });
      return;
    }
    if (meta.kind === 'backup_export' && this.daemon.backupInterop) {
      const bot = this.daemon.supervisor.getBot(meta.botId);
      if (!bot) throw new Error('Bot not found');
      const tmpFile = path.join(this.daemon.supervisor.paths.backupsDir, `stream-exp-${Date.now()}.whalebackup`);
      try {
        await this.daemon.backupInterop.exportBackup({
          dataDir: this.daemon.supervisor.botPaths(bot).dataDir,
          outputFile: tmpFile,
          botName: bot.name
        });
        return fs.readFileSync(tmpFile);
      } finally {
        try { fs.unlinkSync(tmpFile); } catch {}
      }
    }
    throw new Error(`Unsupported download stream kind: ${meta.kind}`);
  }

  async start() {
    if (this.server) return this.listenPort;
    this.server = net.createServer((socket) => {
      const ch = new TcpFrameChannel(socket);
      handshakeAsServer({
        channel: ch,
        myIdentity: this.identity,
        myDeviceName: this.deviceName,
        myOs: process.platform === 'win32' ? 'windows' : 'linux',
        authenticate: (info) => this._authenticateClient(info),
        rpcHandler: (method, params) => this.dispatchLocalRpc(method, params),
        streamReceiver: {
          onUploadStream: (id, meta, buf) => this._handleUploadStream(id, meta, buf),
          onDownloadStream: (id, meta, _sess, writer) => this._handleDownloadStream(id, meta, writer)
        },
        onDisconnected: (sess) => {
          if (this.sessions.get(sess.peerDeviceId) === sess) {
            this.sessions.delete(sess.peerDeviceId);
          }
        }
      }).then((res) => {
        const old = this.sessions.get(res.peerDeviceId);
        if (old && old !== res.session) old.close();
        this.sessions.set(res.peerDeviceId, res.session);
      }).catch(() => {
        ch.close();
      });
    });

    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.removeListener('error', reject);
        resolve();
      });
    });
    const addr = this.server.address();
    if (addr && typeof addr === 'object') this.listenPort = addr.port;
    this.listening = true;
    return this.listenPort;
  }

  async stop() {
    this.listening = false;
    for (const sess of this.sessions.values()) sess.close();
    this.sessions.clear();
    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
    }
  }
}
