// 极简 MCP stdio 客户端：只依赖 node 内建。一个 server 一个子进程，JSON-RPC 走 stdin/stdout。
// 不实现采样/资源/提示词，只做 tools/list + tools/call —— 这是给聊天机器人用的最小闭环。

import { spawn } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { createLocalDnsLookup } from '../llm/local-dns.js';

const DEFAULT_TIMEOUT = 30000;
const PROTOCOL_VERSION = '2025-03-26';
const ENV_ALLOWLIST = [
  'PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP',
  'SystemRoot', 'WINDIR', 'APPDATA', 'LOCALAPPDATA', 'PATHEXT', 'COMSPEC',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'NPM_CONFIG_REGISTRY', 'UV_INDEX_URL',
  'UV_CACHE_DIR', 'NPM_CONFIG_CACHE'
];

const mcpDnsLookup = createLocalDnsLookup();

function safeEnv() {
  const out = {};
  for (const key of ENV_ALLOWLIST) {
    if (process.env[key] != null) out[key] = process.env[key];
  }
  if (process.platform !== 'win32') {
    const cur = String(out.PATH || '');
    const parts = cur.split(':').filter(Boolean);
    for (const p of ['/usr/local/bin', '/usr/bin', '/bin']) {
      if (!parts.includes(p)) parts.push(p);
    }
    out.PATH = parts.join(':');
  }
  return out;
}

export class McpStdioClient {
  constructor({ id, command, args = [], env = {}, cwd = '', timeoutMs = DEFAULT_TIMEOUT, log = () => {} }) {
    this.id = String(id || '').trim();
    this.command = String(command || '').trim();
    this.args = Array.isArray(args) ? args.map(String) : [];
    this.env = env && typeof env === 'object' ? env : {};
    this.cwd = String(cwd || '').trim() || undefined;
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT);
    this.log = log;
    this.proc = null;
    this.nextId = 0;
    this.pending = new Map();
    this.buffer = '';
    this.stderrTail = '';
    this.tools = [];
    this.startedAt = 0;
    this.lastError = '';
    this.ready = false;
  }

  get running() {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null);
  }

  async start() {
    if (!this.id) throw new Error('MCP server 缺少 id');
    if (!this.command) throw new Error(`MCP server ${this.id} 缺少 command`);
    if (this.running) return;
    this.ready = false;
    this.lastError = '';
    this.buffer = '';
    this.stderrTail = '';
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      // 不继承完整 process.env：第三方 server 不该读到宿主的所有凭据/代理变量。
      // 配置变量可以扩展，但 PATH/HOME/NODE_OPTIONS 等受控变量必须由宿主最终覆盖。
      env: { ...this.env, ...safeEnv() },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true
    });
    this.proc = child;
    this.startedAt = Date.now();
    child.stdin.on('error', (error) => {
      // 子进程退出/关闭 stdin 后再写会异步抛 EPIPE；没有监听会变成 uncaughtException，
      // 一个坏 MCP server 就能带走整个机器人。
      this.ready = false;
      this.lastError = `stdin: ${String(error?.message ?? error)}`;
      this.#failAll(new Error(`MCP ${this.id} 写入失败：${this.lastError}`));
    });
    child.stdout.on('error', (error) => {
      this.lastError = `stdout: ${String(error?.message ?? error)}`;
    });
    child.stderr.on('error', () => { /* stderr 只做诊断，读不了就算了 */ });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this.#onStdout(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-4000);
    });
    child.on('error', (error) => {
      this.lastError = String(error?.message ?? error);
      this.#failAll(new Error(`MCP ${this.id} 进程错误：${this.lastError}`));
    });
    child.on('exit', (code, signal) => {
      const detail = `MCP ${this.id} 进程退出 code=${code ?? 'null'} signal=${signal || 'null'}`;
      this.ready = false;
      this.lastError = detail;
      this.log.warn?.(detail);
      this.#failAll(new Error(detail));
    });
    try {
      await this.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'qq-agent-plus', version: '1' }
      });
      this.#send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      this.tools = await this.listTools();
      this.ready = true;
      this.log.info?.(`MCP ${this.id} 就绪，${this.tools.length} 个工具`);
    } catch (error) {
      this.lastError = String(error?.message ?? error);
      this.stop();
      throw error;
    }
  }

  #send(payload) {
    if (!this.proc?.stdin?.writable) throw new Error(`MCP ${this.id} 未启动`);
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  #onStdout(chunk) {
    this.buffer += chunk;
    if (this.buffer.length > 1024 * 1024) {
      this.lastError = 'stdout 单行超过 1MB，已停止该 server';
      this.buffer = '';
      this.#failAll(new Error(`MCP ${this.id} ${this.lastError}`));
      this.stop();
      return;
    }
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      index = this.buffer.indexOf('\n');
      if (!line) continue;
      let message = null;
      try { message = JSON.parse(line); } catch { continue; }
      if (message?.id != null && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id);
        entry.cleanup?.();
        this.consecutiveTimeouts = 0;
        if (message.error) entry.reject(new Error(String(message.error.message || 'MCP 调用失败')));
        else entry.resolve(message.result);
      }
    }
  }

  #failAll(error) {
    for (const entry of this.pending.values()) {
      entry.cleanup?.();
      entry.reject(error);
    }
    this.pending.clear();
  }

  request(method, params = {}, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('MCP 调用已取消'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        cleanup();
        reject(signal.reason instanceof Error ? signal.reason : new Error('MCP 调用已取消'));
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.pending.delete(id);
      };
      const timer = setTimeout(() => {
        // 单次调用超时 ≠ server 挂了：之前把 ready 置 false 之后没有任何路径能恢复，
        // 一次慢检索就会让该 server 的全部工具在进程剩余生命里一直报"没有就绪"。
        // 连续 3 次超时才认为 server 真的卡死（成功的应答会把计数清零）。
        this.consecutiveTimeouts = (Number(this.consecutiveTimeouts) || 0) + 1;
        this.lastError = `${method} 超时（${this.timeoutMs}ms）`;
        if (this.consecutiveTimeouts >= 3) {
          this.ready = false;
          this.lastError = `连续 ${this.consecutiveTimeouts} 次调用超时，已标记未就绪`;
        }
        cleanup();
        reject(new Error(`MCP ${this.id} ${this.lastError}`));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, cleanup });
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        this.#send({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  async listTools({ signal } = {}) {
    const out = [];
    let cursor = '';
    for (let page = 0; page < 20; page += 1) {
      const result = await this.request('tools/list', cursor ? { cursor } : {}, { signal });
      const tools = Array.isArray(result?.tools) ? result.tools : [];
      out.push(...tools);
      cursor = String(result?.nextCursor || '');
      if (!cursor) break;
    }
    return out;
  }

  async callTool(name, args = {}, { signal } = {}) {
    const result = await this.request('tools/call', { name, arguments: args }, { signal });
    return result;
  }

  stop() {
    const child = this.proc;
    this.proc = null;
    this.ready = false;
    this.#failAll(new Error(`MCP ${this.id} 已停止`));
    if (!child) return;
    try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }, 2000);
    timer.unref?.();
  }
}

/**
 * 远程 HTTP / Streamable-HTTP / SSE MCP 客户端（手机端优先推荐）：
 * - 支持 Streamable HTTP（application/json 与 text/event-stream 流式首包即返回，不卡 EOF）
 * - 支持标准 MCP SSE（GET 建立事件流接收 endpoint，再 POST 调用并从 SSE 流读取 JSON-RPC 应答）
 * - 接入手机/Termux 专用 local-dns.js 容错，避免系统 DNS 慢/超时导致海外远程 MCP 不可用
 */
function hasEnvProxy() {
  return Boolean(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy);
}

function dnsRequest(targetUrl, { method = 'GET', headers = {}, body = null, signal } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(targetUrl); } catch (e) { reject(e); return; }
    const mod = parsed.protocol === 'https:' ? https : http;
    const req = mod.request(parsed, {
      method,
      headers,
      lookup: (hostname, opts, cb) => {
        const wantAll = Boolean(opts && opts.all);
        mcpDnsLookup(hostname).then((addrs) => {
          if (wantAll) cb(null, addrs);
          else cb(null, addrs[0].address, addrs[0].family);
        }, (err) => cb(err));
      }
    }, (res) => {
      resolve(res);
    });
    const onAbort = () => {
      const err = signal?.reason instanceof Error ? signal.reason : new Error('请求已取消');
      req.destroy(err);
      reject(err);
    };
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      req.once('close', () => signal.removeEventListener('abort', onAbort));
    }
    req.once('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

async function readStreamedSseForId(streamOrResp, expectedId, isNodeRes) {
  let buffer = '';
  let lastMatch = null;
  const feed = (chunkText) => {
    buffer += chunkText;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const msg = JSON.parse(payload);
        if (expectedId == null || msg?.id === expectedId) {
          lastMatch = msg;
          return true;
        }
      } catch { /* ignore non-json SSE line */ }
    }
    return false;
  };
  if (isNodeRes) {
    return new Promise((resolve, reject) => {
      streamOrResp.setEncoding('utf8');
      const finish = () => {
        if (buffer.trim()) feed('\n');
        if (lastMatch) resolve(lastMatch);
        else reject(new Error('SSE 响应中未找到有效 JSON-RPC 结果'));
      };
      streamOrResp.on('data', (chunk) => {
        if (feed(chunk)) {
          streamOrResp.destroy();
          resolve(lastMatch);
        }
      });
      streamOrResp.once('end', finish);
      streamOrResp.once('error', (err) => {
        if (lastMatch) resolve(lastMatch);
        else reject(err);
      });
    });
  }
  const reader = streamOrResp.body?.getReader?.();
  if (!reader) {
    const raw = await streamOrResp.text();
    feed(raw + '\n');
    if (lastMatch) return lastMatch;
    throw new Error('SSE 响应中未找到有效 JSON-RPC 结果');
  }
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (feed(decoder.decode(value, { stream: true }))) {
        try { await reader.cancel(); } catch {}
        return lastMatch;
      }
    }
    feed(decoder.decode() + '\n');
  } finally {
    try { reader.releaseLock?.(); } catch {}
  }
  if (lastMatch) return lastMatch;
  throw new Error('SSE 响应中未找到有效 JSON-RPC 结果');
}

export class McpHttpClient {
  constructor({ id, url, transport = 'http', headers = {}, timeoutMs = DEFAULT_TIMEOUT, log = () => {} }) {
    this.id = String(id || '').trim();
    this.url = String(url || '').trim();
    this.transport = String(transport || 'http').trim().toLowerCase();
    this.headers = headers && typeof headers === 'object' ? { ...headers } : {};
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT);
    this.log = log;
    this.nextId = 0;
    this.sessionId = '';
    this.postUrl = '';
    this.sseMode = false;
    this.sseAbort = null;
    this.ssePending = new Map();
    this.tools = [];
    this.startedAt = 0;
    this.lastError = '';
    this.stderrTail = '';
    this.ready = false;
    this.active = false;
    this.consecutiveTimeouts = 0;
  }

  get running() {
    return this.active === true;
  }

  #wantSse() {
    if (this.transport === 'sse') return true;
    try {
      const p = new URL(this.url).pathname.toLowerCase();
      return p.endsWith('/sse');
    } catch { return false; }
  }

  async start() {
    if (!this.id) throw new Error('MCP server 缺少 id');
    if (!/^https?:\/\//i.test(this.url)) throw new Error(`MCP ${this.id} 远程地址必须以 http:// 或 https:// 开头`);
    this.active = true;
    this.ready = false;
    this.lastError = '';
    this.startedAt = Date.now();
    this.sseMode = false;
    this.postUrl = '';
    try {
      if (this.#wantSse()) {
        await this.#startSse();
      }
      try {
        await this.request('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'whale-onebot', version: '1.2.38' }
        });
      } catch (initErr) {
        // 若按 Streamable HTTP 尝试被拒（404/405/不支持），自动回退标准 MCP SSE 握手
        if (!this.sseMode && /HTTP (?:404|405)|SSE 响应中未找到/i.test(String(initErr?.message || ''))) {
          await this.#startSse();
          await this.request('initialize', {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'whale-onebot', version: '1.2.38' }
          });
        } else {
          throw initErr;
        }
      }
      await this.#notify('notifications/initialized').catch(() => {});
      this.tools = await this.listTools();
      this.ready = true;
      this.log.info?.(`MCP(${this.sseMode ? 'SSE' : 'HTTP'}) ${this.id} 就绪，${this.tools.length} 个工具`);
    } catch (error) {
      this.lastError = String(error?.message ?? error);
      this.stop();
      throw error;
    }
  }

  #buildHeaders(acceptOverride) {
    const out = {
      'content-type': 'application/json',
      accept: acceptOverride || 'application/json, text/event-stream'
    };
    for (const [k, v] of Object.entries(this.headers)) {
      const key = String(k || '').trim();
      const val = String(v ?? '').trim();
      if (key && val) out[key] = val;
    }
    if (this.sessionId) out['mcp-session-id'] = this.sessionId;
    return out;
  }

  async #openTransport(targetUrl, { method, headers, body, signal }) {
    if (hasEnvProxy()) {
      const resp = await fetch(targetUrl, { method, headers, body: body ?? undefined, signal });
      return { kind: 'fetch', resp };
    }
    try {
      const res = await dnsRequest(targetUrl, { method, headers, body, signal });
      return { kind: 'node', res };
    } catch (err) {
      // localhost/IP 或特殊环境回退原生 fetch
      const resp = await fetch(targetUrl, { method, headers, body: body ?? undefined, signal });
      return { kind: 'fetch', resp };
    }
  }

  async #startSse() {
    this.#stopSse();
    const ac = new AbortController();
    this.sseAbort = ac;
    const headers = this.#buildHeaders('text/event-stream');
    delete headers['content-type'];
    const opened = await this.#openTransport(this.url, { method: 'GET', headers, signal: ac.signal });
    const status = opened.kind === 'node' ? (opened.res.statusCode || 0) : opened.resp.status;
    if (status < 200 || status >= 300) {
      if (opened.kind === 'node') opened.res.destroy();
      throw new Error(`SSE 握手失败 HTTP ${status}`);
    }
    this.sseMode = true;
    await new Promise((resolve, reject) => {
      let resolved = false;
      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          reject(new Error(`SSE 握手等待 endpoint 超时（${Math.min(this.timeoutMs, 15000)}ms）`));
        }
      }, Math.min(this.timeoutMs, 15000));
      timer.unref?.();

      let curEvent = 'message';
      let curData = [];
      let buf = '';

      const flushEvent = () => {
        if (!curData.length) { curEvent = 'message'; return; }
        const dataStr = curData.join('\n').trim();
        const evName = curEvent;
        curEvent = 'message';
        curData = [];
        if (evName === 'endpoint' && dataStr) {
          try {
            this.postUrl = new URL(dataStr, this.url).toString();
            if (!resolved) {
              resolved = true;
              clearTimeout(timer);
              resolve();
            }
          } catch (e) {
            if (!resolved) { resolved = true; clearTimeout(timer); reject(e); }
          }
          return;
        }
        if (!dataStr || dataStr === '[DONE]') return;
        try {
          const msg = JSON.parse(dataStr);
          if (msg?.id != null && this.ssePending.has(msg.id)) {
            const waiter = this.ssePending.get(msg.id);
            this.ssePending.delete(msg.id);
            waiter.resolve(msg);
          }
        } catch { /* ignore non-json SSE data */ }
      };

      const feedChunk = (text) => {
        buf += text;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (line === '') { flushEvent(); continue; }
          if (line.startsWith(':')) continue;
          if (line.startsWith('event:')) curEvent = line.slice(6).trim() || 'message';
          else if (line.startsWith('data:')) curData.push(line.slice(5).trimStart());
        }
      };

      const failAll = (err) => {
        if (!resolved) { resolved = true; clearTimeout(timer); reject(err); }
        for (const waiter of this.ssePending.values()) waiter.reject(err);
        this.ssePending.clear();
      };

      if (opened.kind === 'node') {
        opened.res.setEncoding('utf8');
        opened.res.on('data', feedChunk);
        opened.res.once('end', () => failAll(new Error('SSE 连接已关闭')));
        opened.res.once('error', (err) => failAll(err));
      } else {
        const reader = opened.resp.body?.getReader?.();
        if (!reader) { failAll(new Error('SSE 响应不支持流读取')); return; }
        const decoder = new TextDecoder();
        (async () => {
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              feedChunk(decoder.decode(value, { stream: true }));
            }
            failAll(new Error('SSE 连接已关闭'));
          } catch (err) {
            failAll(err);
          }
        })();
      }
    });
  }

  #stopSse() {
    try { this.sseAbort?.abort(); } catch {}
    this.sseAbort = null;
    this.sseMode = false;
    this.postUrl = '';
    for (const waiter of this.ssePending.values()) {
      waiter.reject(new Error(`MCP ${this.id} SSE 连接已停止`));
    }
    this.ssePending.clear();
  }

  #parseRpcBody(rawText, contentType, expectedId) {
    const text = String(rawText || '').trim();
    if (!text) return null;
    if (String(contentType || '').toLowerCase().includes('text/event-stream') || text.startsWith('event:') || text.startsWith('data:')) {
      let lastMatch = null;
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const msg = JSON.parse(payload);
          if (expectedId == null || msg?.id === expectedId) lastMatch = msg;
        } catch { /* ignore non-json SSE line */ }
      }
      if (lastMatch) return lastMatch;
      throw new Error('SSE 响应中未找到有效 JSON-RPC 结果');
    }
    return JSON.parse(text);
  }

  async #notify(method, params = {}) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.min(this.timeoutMs, 8000));
    timer.unref?.();
    const target = this.sseMode && this.postUrl ? this.postUrl : this.url;
    try {
      const opened = await this.#openTransport(target, {
        method: 'POST',
        headers: this.#buildHeaders(),
        body: JSON.stringify({ jsonrpc: '2.0', method, params }),
        signal: ac.signal
      });
      if (opened.kind === 'node') opened.res.resume();
    } finally {
      clearTimeout(timer);
    }
  }

  async request(method, params = {}, { signal } = {}) {
    if (signal?.aborted) throw (signal.reason instanceof Error ? signal.reason : new Error('MCP 调用已取消'));
    const id = ++this.nextId;
    const ac = new AbortController();
    const onAbort = () => ac.abort(signal.reason || new Error('MCP 调用已取消'));
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ac.abort(new Error(`${method} 超时（${this.timeoutMs}ms）`)), this.timeoutMs);
    timer.unref?.();
    const target = this.sseMode && this.postUrl ? this.postUrl : this.url;
    try {
      let sseWaiterPromise = null;
      if (this.sseMode) {
        sseWaiterPromise = new Promise((resolve, reject) => {
          this.ssePending.set(id, { resolve, reject });
          ac.signal.addEventListener('abort', () => {
            if (this.ssePending.delete(id)) reject(ac.signal.reason || new Error(`${method} 超时`));
          }, { once: true });
        });
      }
      const opened = await this.#openTransport(target, {
        method: 'POST',
        headers: this.#buildHeaders(),
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: ac.signal
      });
      let status, ctype, sid, msg;
      if (opened.kind === 'node') {
        const res = opened.res;
        status = res.statusCode || 0;
        ctype = String(res.headers?.['content-type'] || '');
        sid = res.headers?.['mcp-session-id'];
        if (sid) this.sessionId = String(sid);
        if (status < 200 || status >= 300) {
          const chunks = [];
          for await (const c of res) chunks.push(c);
          const raw = Buffer.concat(chunks).toString('utf8');
          throw new Error(`HTTP ${status}: ${raw.slice(0, 200)}`);
        }
        if (this.sseMode && (status === 202 || !ctype.includes('json'))) {
          res.resume();
          msg = await sseWaiterPromise;
        } else if (ctype.toLowerCase().includes('text/event-stream')) {
          msg = await readStreamedSseForId(res, id, true);
        } else {
          const chunks = [];
          for await (const c of res) chunks.push(c);
          const raw = Buffer.concat(chunks).toString('utf8');
          msg = this.#parseRpcBody(raw, ctype, id);
        }
      } else {
        const resp = opened.resp;
        status = resp.status;
        ctype = resp.headers?.get?.('content-type') || '';
        sid = resp.headers?.get?.('mcp-session-id');
        if (sid) this.sessionId = sid;
        if (!resp.ok) {
          const raw = await resp.text().catch(() => '');
          throw new Error(`HTTP ${status}: ${raw.slice(0, 200)}`);
        }
        if (this.sseMode && (status === 202 || !ctype.includes('json'))) {
          try { await resp.body?.cancel?.(); } catch {}
          msg = await sseWaiterPromise;
        } else if (ctype.toLowerCase().includes('text/event-stream')) {
          msg = await readStreamedSseForId(resp, id, false);
        } else {
          const raw = await resp.text();
          msg = this.#parseRpcBody(raw, ctype, id);
        }
      }
      if (this.sseMode) this.ssePending.delete(id);
      this.consecutiveTimeouts = 0;
      if (msg?.error) throw new Error(String(msg.error.message || `MCP 错误 ${msg.error.code || ''}`));
      return msg?.result ?? {};
    } catch (error) {
      if (this.sseMode) this.ssePending.delete(id);
      this.lastError = String(error?.message ?? error);
      if (/超时|aborted/i.test(this.lastError)) {
        this.consecutiveTimeouts = (Number(this.consecutiveTimeouts) || 0) + 1;
        if (this.consecutiveTimeouts >= 3) this.ready = false;
      }
      throw new Error(`MCP ${this.id} ${this.lastError}`);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async listTools({ signal } = {}) {
    const out = [];
    let cursor = '';
    for (let page = 0; page < 20; page += 1) {
      const result = await this.request('tools/list', cursor ? { cursor } : {}, { signal });
      const tools = Array.isArray(result?.tools) ? result.tools : [];
      out.push(...tools);
      cursor = String(result?.nextCursor || '');
      if (!cursor) break;
    }
    return out;
  }

  async callTool(name, args = {}, { signal } = {}) {
    return this.request('tools/call', { name, arguments: args }, { signal });
  }

  stop() {
    this.active = false;
    this.ready = false;
    this.sessionId = '';
    this.#stopSse();
  }
}

/** 把 MCP 的 content 数组压成模型能读的文本。 */
export function mcpContentToText(result) {
  const parts = Array.isArray(result?.content) ? result.content : [];
  const text = parts.map((part) => {
    if (part?.type === 'text') return String(part.text ?? '');
    if (part?.type === 'image') return `[图片 ${part.mimeType || ''}]`;
    if (part?.type === 'resource') return `[资源 ${part.resource?.uri || ''}]`;
    return '';
  }).filter(Boolean).join('\n');
  return text || '(MCP 工具没有返回文本)';
}
