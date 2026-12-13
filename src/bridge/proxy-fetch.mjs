/**
 * [layer: protocol] 轻量零依赖 HTTP / HTTPS / SOCKS5 代理 fetch 适配器。
 * - 用于 web-cgi.mjs 与出口 IP 观测（注：腾讯 wrapper.node MSF 长连接走原生 socket，全流量代理需配合系统级透明代理）；
 * - 未配置 proxyUrl 时零开销直接透传 globalThis.fetch；
 * - 支持 http://、https://、socks5://、socks5h:// 以及用户名密码鉴权，严禁在日志中回显明文密码。
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export function normalizeProxyUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(u.protocol)) return '';
    if (!u.hostname) return '';
    return u.toString();
  } catch {
    return '';
  }
}

export function maskProxyUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s.replace(/(https?|socks5h?):\/\/([^:@/\s]+):([^@/\s]+)@/gi, '$1://$2:***@');
}

export function resolveConfiguredProxyUrl(explicitUrl = '') {
  return normalizeProxyUrl(
    explicitUrl
    || process.env.WHALE_EGRESS_PROXY
    || process.env.HTTPS_PROXY
    || process.env.https_proxy
    || process.env.ALL_PROXY
    || process.env.all_proxy
    || ''
  );
}

function connectHttpTunnel(proxyUrl, targetHost, targetPort, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const p = new URL(proxyUrl);
    const proxyPort = Number(p.port) || (p.protocol === 'https:' ? 443 : 8080);
    const headers = { Host: `${targetHost}:${targetPort}` };
    if (p.username || p.password) {
      const cred = Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64');
      headers['Proxy-Authorization'] = `Basic ${cred}`;
    }
    const mod = p.protocol === 'https:' ? https : http;
    const req = mod.request({
      host: p.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs
    });
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`HTTP proxy CONNECT rejected (${res.statusCode})`));
        return;
      }
      resolve(socket);
    });
    req.on('timeout', () => { req.destroy(new Error('HTTP proxy CONNECT timeout')); });
    req.on('error', reject);
    req.end();
  });
}

function readExact(socket, n, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('SOCKS5 handshake timeout'));
    }, timeoutMs);
    const onData = (buf) => {
      chunks.push(buf);
      total += buf.length;
      if (total >= n) {
        const merged = Buffer.concat(chunks);
        const head = merged.subarray(0, n);
        const rest = merged.subarray(n);
        cleanup();
        if (rest.length > 0) socket.unshift(rest);
        resolve(head);
      }
    };
    const onErr = (err) => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); reject(new Error('SOCKS5 socket closed during handshake')); };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onErr);
      socket.off('close', onClose);
    };
    socket.on('data', onData);
    socket.on('error', onErr);
    socket.on('close', onClose);
  });
}

async function connectSocks5Tunnel(proxyUrl, targetHost, targetPort, timeoutMs = 10_000) {
  const p = new URL(proxyUrl);
  const proxyPort = Number(p.port) || 1080;
  const socket = await new Promise((resolve, reject) => {
    const s = net.connect({ host: p.hostname, port: proxyPort });
    const timer = setTimeout(() => { s.destroy(); reject(new Error('SOCKS5 connect timeout')); }, timeoutMs);
    s.once('connect', () => { clearTimeout(timer); resolve(s); });
    s.once('error', (err) => { clearTimeout(timer); reject(err); });
  });

  try {
    const hasAuth = Boolean(p.username || p.password);
    const greeting = hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
    socket.write(greeting);
    const sel = await readExact(socket, 2, timeoutMs);
    if (sel[0] !== 0x05 || sel[1] === 0xff) throw new Error('SOCKS5 auth method rejected');
    if (sel[1] === 0x02) {
      const uBuf = Buffer.from(decodeURIComponent(p.username || ''), 'utf8');
      const pwBuf = Buffer.from(decodeURIComponent(p.password || ''), 'utf8');
      const auth = Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pwBuf.length]), pwBuf]);
      socket.write(auth);
      const authRes = await readExact(socket, 2, timeoutMs);
      if (authRes[1] !== 0x00) throw new Error('SOCKS5 username/password authentication failed');
    }

    const hostBuf = Buffer.from(targetHost, 'utf8');
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    const reqBuf = Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuf.length]), hostBuf, portBuf]);
    socket.write(reqBuf);
    const head = await readExact(socket, 4, timeoutMs);
    if (head[0] !== 0x05 || head[1] !== 0x00) throw new Error(`SOCKS5 CONNECT failed (rep=${head[1]})`);
    if (head[3] === 0x01) await readExact(socket, 4 + 2, timeoutMs);
    else if (head[3] === 0x04) await readExact(socket, 16 + 2, timeoutMs);
    else if (head[3] === 0x03) {
      const lenB = await readExact(socket, 1, timeoutMs);
      await readExact(socket, lenB[0] + 2, timeoutMs);
    }
    return socket;
  } catch (err) {
    socket.destroy();
    throw err;
  }
}

async function performProxiedRequest(proxyUrl, inputUrl, init = {}) {
  const target = new URL(typeof inputUrl === 'string' ? inputUrl : inputUrl.url);
  const isHttps = target.protocol === 'https:';
  const port = Number(target.port) || (isHttps ? 443 : 80);
  const isSocks = proxyUrl.startsWith('socks5');
  const rawSocket = isSocks
    ? await connectSocks5Tunnel(proxyUrl, target.hostname, port, 12_000)
    : await connectHttpTunnel(proxyUrl, target.hostname, port, 12_000);

  const socket = isHttps
    ? await new Promise((resolve, reject) => {
      const tlsSock = tls.connect({ socket: rawSocket, servername: target.hostname });
      tlsSock.once('secureConnect', () => resolve(tlsSock));
      tlsSock.once('error', (err) => { rawSocket.destroy(); reject(err); });
    })
    : rawSocket;

  const headersObj = {};
  if (init.headers) {
    if (typeof init.headers.forEach === 'function') {
      init.headers.forEach((v, k) => { headersObj[k] = v; });
    } else if (Array.isArray(init.headers)) {
      for (const [k, v] of init.headers) headersObj[k] = v;
    } else {
      Object.assign(headersObj, init.headers);
    }
  }
  const method = String(init.method || 'GET').toUpperCase();
  let bodyBuf = null;
  if (init.body !== undefined && init.body !== null) {
    if (Buffer.isBuffer(init.body)) bodyBuf = init.body;
    else if (init.body instanceof Uint8Array) bodyBuf = Buffer.from(init.body);
    else if (typeof init.body === 'string') bodyBuf = Buffer.from(init.body, 'utf8');
    else if (typeof URLSearchParams !== 'undefined' && init.body instanceof URLSearchParams) {
      bodyBuf = Buffer.from(init.body.toString(), 'utf8');
    } else {
      bodyBuf = Buffer.from(String(init.body), 'utf8');
    }
    if (!Object.keys(headersObj).some((k) => k.toLowerCase() === 'content-length')) {
      headersObj['Content-Length'] = String(bodyBuf.length);
    }
  }

  return new Promise((resolve, reject) => {
    const mod = isHttps ? https : http;
    const req = mod.request({
      host: target.hostname,
      port,
      method,
      path: `${target.pathname}${target.search}`,
      headers: headersObj,
      createConnection: () => socket
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const hdrs = new Headers();
        for (const [k, v] of Object.entries(res.headers || {})) {
          if (Array.isArray(v)) {
            for (const item of v) hdrs.append(k, String(item));
          } else if (v !== undefined) {
            hdrs.set(k, String(v));
          }
        }
        const status = Number(res.statusCode || 200);
        resolve({
          ok: status >= 200 && status < 300,
          status,
          statusText: res.statusMessage || '',
          url: target.toString(),
          headers: hdrs,
          text: async () => buf.toString('utf8'),
          json: async () => JSON.parse(buf.toString('utf8')),
          arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
        });
      });
    });

    const onAbort = () => { req.destroy(new Error('Request aborted')); };
    if (init.signal) {
      if (init.signal.aborted) { onAbort(); return; }
      init.signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('error', (err) => {
      if (init.signal) init.signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.on('close', () => {
      if (init.signal) init.signal.removeEventListener('abort', onAbort);
    });
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

/**
 * 创建带可选代理的 fetch 函数（支持自动追踪重定向，最多 5 跳；无代理时原样透传 baseFetch）。
 */
export function createProxiedFetch({ proxyUrl = '', getProxyUrl = null, baseFetch = globalThis.fetch } = {}) {
  return async function proxiedFetch(url, init = {}) {
    const resolved = normalizeProxyUrl(typeof getProxyUrl === 'function' ? getProxyUrl() : proxyUrl);
    if (!resolved) {
      return baseFetch(url, init);
    }
    let currentUrl = typeof url === 'string' ? url : url.url;
    let currentInit = { ...init };
    const redirectMode = currentInit.redirect || 'follow';
    for (let hop = 0; hop < 5; hop += 1) {
      const res = await performProxiedRequest(resolved, currentUrl, currentInit);
      if (redirectMode === 'manual') return res;
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get('location');
        if (!loc) return res;
        currentUrl = new URL(loc, currentUrl).toString();
        if (res.status === 303) {
          currentInit = { ...currentInit, method: 'GET', body: undefined };
        }
        continue;
      }
      return res;
    }
    return performProxiedRequest(resolved, currentUrl, currentInit);
  };
}
