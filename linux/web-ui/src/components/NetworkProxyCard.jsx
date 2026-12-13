import React, { useCallback, useEffect, useState } from 'react';
import { apiJson } from '../api.js';

/**
 * [layer: shell-desktop] 网络出口监控、应用层代理可视化表单与 Linux/Android 透明代理实操指引（Q5）。
 */
export default function NetworkProxyCard({ peerId = 'local', botId, onNotify }) {
  const isLocal = peerId === 'local' || peerId === 'local-wsl2';
  const hostPrefix = peerId === 'local-wsl2' ? '/api/peers/local-wsl2/host' : '/api/host';
  const baseUrl = `${hostPrefix}/bots/${encodeURIComponent(botId)}/network-proxy`;

  const [proxyEnabled, setProxyEnabled] = useState(false);
  const [protocol, setProtocol] = useState('http:');
  const [host, setHost] = useState('');
  const [port, setPort] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [hasPassword, setHasPassword] = useState(false);
  const [proxyMasked, setProxyMasked] = useState('');
  const [egress, setEgress] = useState(null);
  const [testResult, setTestResult] = useState(null);
  const [showGuide, setShowGuide] = useState(false);
  const [busy, setBusy] = useState(false);

  const notify = (m) => { if (onNotify) onNotify(m); };

  const load = useCallback(async () => {
    if (!isLocal || !botId) return;
    try {
      const res = await apiJson(baseUrl);
      if (res?.ok) {
        const n = res.network || {};
        setProxyEnabled(Boolean(n.proxyEnabled));
        setProtocol(n.protocol || 'http:');
        setHost(n.host || '');
        setPort(n.port || '');
        setUsername(n.username || '');
        setHasPassword(Boolean(n.hasPassword));
        setPassword('');
        setProxyMasked(n.proxyUrlMasked || '');
        setEgress(res.egress || null);
      }
    } catch {}
  }, [isLocal, botId, baseUrl]);

  useEffect(() => { load(); }, [load]);

  if (!isLocal || !botId) return null;

  const handleSave = async () => {
    setBusy(true);
    try {
      const res = await apiJson(baseUrl, {
        method: 'POST',
        body: JSON.stringify({
          proxyEnabled,
          protocol,
          host: host.trim(),
          port: port.trim(),
          username: username.trim(),
          password,
          keepExistingPassword: !password && hasPassword
        })
      });
      if (!res?.ok) throw new Error(res?.error || '保存失败');
      setProxyMasked(res.network?.proxyUrlMasked || '');
      if (password) setHasPassword(true);
      setPassword('');
      notify(res.network?.proxyEnabled ? '✅ 已保存网络代理配置（立即对 Web CGI 与出口观测生效）' : '✅ 已切换为直连网络出口');
      await load();
    } catch (err) {
      notify(`保存网络代理失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async () => {
    setBusy(true);
    setTestResult(null);
    try {
      const res = await apiJson(`${baseUrl}/test`, {
        method: 'POST',
        body: JSON.stringify(proxyEnabled && host.trim()
          ? {
            protocol,
            host: host.trim(),
            port: port.trim(),
            username: username.trim(),
            password,
            keepExistingPassword: !password && hasPassword
          }
          : {})
      });
      setTestResult(res);
      if (res?.ok) {
        notify(`✅ 出口连通正常：${res.ip}（耗时 ${res.rttMs}ms，${res.viaProxy ? '经代理' : '直连'}）`);
      } else {
        notify(`❌ 出口探测失败：${res?.error || '连接超时'}`);
      }
    } catch (err) {
      notify(`出口测试失败：${err.message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="f-card col" style={{ gap: 12 }}>
      <div className="f-card-header" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div>
          <h2 className="f-card-title">🌐 网络出口监控与代理配置（第一模式）</h2>
          <div className="caption">
            系统每 20 分钟自动观测一次公网出口 IP 并将漂移记录进「监测中心」。此处可配置应用层 HTTP/SOCKS5 代理（覆盖 Web CGI 与出口探测）。
          </div>
        </div>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <span className={`f-pill ${egress?.changedSinceLogin ? 'warn' : 'ok'}`}>
            {egress?.currentIp ? `当前出口：${egress.currentIp}` : '待首次观测出口 IP'}
          </span>
          {egress?.loginIp && egress.loginIp !== egress.currentIp && (
            <span className="f-pill warn">登录基线：{egress.loginIp}（已变更）</span>
          )}
          <span className={`f-pill ${proxyEnabled ? 'ok' : ''}`}>
            {proxyEnabled ? `代理已启用` : '当前直连'}
          </span>
        </div>
      </div>

      {/* 可视化代理表单 */}
      <div className="col" style={{ gap: 10 }}>
        <label className="row" style={{ gap: 8, alignItems: 'center', cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={proxyEnabled}
            onChange={(e) => setProxyEnabled(e.target.checked)}
          />
          <strong style={{ fontSize: 13 }}>启用应用层代理（HTTP / HTTPS / SOCKS5）</strong>
          {proxyMasked && <span className="caption mono">当前生效：{proxyMasked}</span>}
        </label>

        <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <select
            className="f-select"
            style={{ width: 120 }}
            value={protocol}
            onChange={(e) => setProtocol(e.target.value)}
            disabled={!proxyEnabled}
          >
            <option value="http:">http://</option>
            <option value="https:">https://</option>
            <option value="socks5:">socks5://</option>
            <option value="socks5h:">socks5h://</option>
          </select>
          <input
            className="f-input mono"
            style={{ flex: 2, minWidth: 160 }}
            placeholder="代理主机（如 127.0.0.1 或 proxy.example.com）"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            disabled={!proxyEnabled}
          />
          <input
            className="f-input mono"
            style={{ width: 100 }}
            placeholder="端口"
            value={port}
            onChange={(e) => setPort(e.target.value.replace(/[^\d]/g, ''))}
            disabled={!proxyEnabled}
          />
          <input
            className="f-input"
            style={{ width: 130 }}
            placeholder="用户名（可选）"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            disabled={!proxyEnabled}
          />
          <input
            className="f-input"
            type="password"
            style={{ width: 150 }}
            placeholder={hasPassword ? '已保存密码（留空保持不变）' : '密码（可选）'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={!proxyEnabled}
          />
        </div>

        <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <button className="f-btn primary sm" disabled={busy} onClick={handleSave}>💾 保存出口配置</button>
          <button className="f-btn sm" disabled={busy} onClick={handleTest}>🧪 测试连通性与当前出口 IP</button>
          <button className="f-btn sm" onClick={() => setShowGuide((v) => !v)}>
            {showGuide ? '收起透明代理指引' : '📘 Linux / Android 全流量透明代理指引'}
          </button>
        </div>

        {testResult && (
          <div className="caption" style={{ color: testResult.ok ? 'var(--statusOkFg)' : 'var(--statusErrFg)' }}>
            {testResult.ok
              ? `✅ 探测成功：公网出口 IP = ${testResult.ip} · 耗时 ${testResult.rttMs}ms · 通道：${testResult.viaProxy ? `代理 (${testResult.proxyMasked})` : '本机直连'}`
              : `❌ 探测失败：${testResult.error || '无法连接'}（耗时 ${testResult.rttMs}ms）`}
          </div>
        )}
      </div>

      {/* Linux / Android 全流量透明代理指引 */}
      {showGuide && (
        <div className="f-log-box" style={{ fontSize: 12, lineHeight: 1.65, whiteSpace: 'pre-wrap' }}>
          {`【重要原理说明】
上方应用层代理负责 HTTP Web CGI（空间、群列表、文件链接）与公网出口 IP 观测；
腾讯官方 wrapper.node 的核心 MSF 长连接走原生底层 TCP Socket，如需让 QQ 全流量固定走住宅/本地出口，请配合系统级透明代理：

1) Linux / WSL 2 推荐做法（tun2socks / redsocks / 固定家宽出口）：
   • 优先直接使用本机家庭宽带直连（与扫码手机同城），最稳且零额外代理特征；
   • 若在云主机需导流全部出站（含 MSF 长连接），可使用 tun2socks 或 redsocks 创建独立网卡/路由表，将 Whale OneBot 所在用户/进程组的 TCP 流量透明转发至固定 SOCKS5 住宅出口；
   • 严禁开启「自动按分钟轮换节点」，30 分钟内 IP 连续跳变极易触发 1006501 安全复核。

2) Android 手机端推荐做法（系统 VPN 分应用代理）：
   • 优先直接用手机自身 Wi-Fi / 运营商网络直连，与同机手机 QQ 保持同城同出口；
   • 如需单独指定固定节点，在 Clash / v2rayNG / sing-box 等客户端开启「分应用代理（仅代理 Whale OneBot）」，并锁定单一固定地区节点（关闭自动测速切节点）。`}
        </div>
      )}
    </section>
  );
}
