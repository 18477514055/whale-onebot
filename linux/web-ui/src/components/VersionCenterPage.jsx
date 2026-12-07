import React, { useCallback, useEffect, useState } from 'react';
import { apiJson, callPeerRpc, osBadge } from '../api.js';

/**
 * 侧栏第 5 项独立栏目「版本更新中心」（对齐 Q2-6 / Q4-2）：
 * - 全景跨设备版本检查：顶部「一键检查全部」，分列本机桌面控制台+本机核心（D297 core-channel-desktop-v1）
 *   与全部已连接远端设备（Linux / Android 各自走隔离渠道与索引，绝不串端）；
 * - 支持一键触发更新、查看签名校验状态与快捷打开官方 Release。
 */
export default function VersionCenterPage({ onOpenDesktopSettings }) {
  const [overview, setOverview] = useState(null);
  const [desktopVersion, setDesktopVersion] = useState('');
  const [checking, setChecking] = useState(false);
  const [busyId, setBusyId] = useState('');
  const [toast, setToast] = useState('');

  useEffect(() => {
    if (window.whaleDesktop?.getDesktopInfo) {
      window.whaleDesktop.getDesktopInfo().then((info) => {
        if (info?.version) setDesktopVersion(String(info.version));
      }).catch(() => {});
    }
    apiJson('/api/host/info').then((info) => {
      if (info?.version) setDesktopVersion((cur) => cur || String(info.version));
    }).catch(() => {});
  }, []);

  const notify = (m) => {
    setToast(m);
    setTimeout(() => setToast((cur) => (cur === m ? '' : cur)), 5000);
  };

  const checkAll = useCallback(async () => {
    setChecking(true);
    try {
      const res = await apiJson('/api/updates/overview');
      setOverview(res);
    } catch (err) {
      notify(`版本检查失败：${err.message}`);
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    checkAll();
  }, [checkAll]);

  const handleRemoteAction = async (item, method, params, label) => {
    setBusyId(item.peerId);
    try {
      await callPeerRpc(item.peerId, method, params);
      notify(`「${item.name}」${label}已触发`);
      await checkAll();
    } catch (err) {
      notify(`「${item.name}」${label}失败：${err.message}`);
    } finally {
      setBusyId('');
    }
  };

  const items = overview?.items || [];
  const localItem = items.find((i) => i.isLocal);
  const remoteItems = items.filter((i) => !i.isLocal);

  return (
    <div className="col" style={{ gap: 'var(--spacingVerticalL)' }}>
      <header className="command-bar">
        <div>
          <div className="command-breadcrumb">Whale OneBot 控制台 / 版本更新中心</div>
          <h1 className="command-title">⬆️ 版本更新中心（全端隔离验签渠道）</h1>
        </div>
        <div className="row" style={{ gap: 8 }}>
          {onOpenDesktopSettings && (
            <button className="f-btn sm" onClick={onOpenDesktopSettings}>🌐 镜像与代理设置</button>
          )}
          <button className="f-btn primary" disabled={checking} onClick={checkAll}>
            {checking ? '正在验签检查全部设备…' : '🔄 一键检查全部设备'}
          </button>
        </div>
      </header>

      {toast && <div className="f-card accent-border" style={{ padding: '10px 16px' }} role="status">{toast}</div>}

      {/* 本机桌面控制台与本机核心（D297 core-channel-desktop-v1） */}
      <section className="f-card accent-border col">
        <div className="f-card-header">
          <div>
            <h2 className="f-card-title">💻 本机桌面控制台与核心组件</h2>
            <div className="caption">
              D297 端隔离渠道（<span className="mono">core-channel-desktop-v1</span>）· RSA-3072 验签防回滚 · 仅检索电脑端与通用共享部件，不混入手机 APK/环境包
            </div>
          </div>
          <span className={`f-pill ${localItem?.ok ? (localItem.coreUpdateAvailable ? 'warn' : 'ok') : 'warn'}`}>
            {localItem?.ok
              ? (localItem.coreUpdateAvailable ? `发现新核心 v${localItem.latestCoreVersion}` : '已是最新')
              : (checking ? '检查中…' : '离线 / 待检查')}
          </span>
        </div>

        {localItem ? (
          <div>
            <div className="f-list-row">
              <div>
                <strong>桌面控制台壳（Whale OneBot Desktop）</strong>
                <div className="caption">
                  当前版本：{desktopVersion || localItem.desktopVersion ? `v${desktopVersion || localItem.desktopVersion}` : '—'} · 渠道平台视图：<span className="mono">{localItem.indexPlatform || 'desktop'}</span>
                  {localItem.sequence ? ` · 签名序号 seq=${localItem.sequence}` : ''}
                </div>
              </div>
              <a className="f-btn sm" href="https://github.com/18477514055/whale-onebot/releases" target="_blank" rel="noreferrer">
                查看电脑端 Release ↗
              </a>
            </div>
            <div className="f-list-row">
              <div>
                <strong>本机内置机器人核心（bot-core）</strong>
                <div className="caption">
                  当前：{localItem.currentVersion ? `v${localItem.currentVersion}` : '—'}
                  {localItem.latestCoreVersion ? ` · 渠道最新：v${localItem.latestCoreVersion}` : ''}
                  {localItem.channelPublicKeyFingerprint ? ` · 信任公钥：${localItem.channelPublicKeyFingerprint}` : ''}
                </div>
              </div>
              <span className={`f-pill ${localItem.coreUpdateAvailable ? 'warn' : 'ok'}`}>
                {localItem.coreUpdateAvailable ? '可更新' : '已对齐'}
              </span>
            </div>
            {localItem.desktopProtocol && (
              <div className="f-list-row">
                <div>
                  <strong>独立 OneBot 11 协议端（desktopProtocol）</strong>
                  <div className="caption">最新独立发版：{localItem.desktopProtocol.version ? `v${localItem.desktopProtocol.version}` : '—'}</div>
                </div>
                <span className="f-pill">独立产物</span>
              </div>
            )}
            {!localItem.ok && localItem.error && (
              <div className="caption" style={{ color: 'var(--statusWarnFg)', marginTop: 8 }}>
                检查提示（{localItem.stage || 'network'}）：{localItem.error}
              </div>
            )}
          </div>
        ) : (
          <div className="muted">正在从 RSA-3072 签名渠道检查更新…</div>
        )}
      </section>

      {/* 已配对远端设备全景更新列表 */}
      <section className="f-card col">
        <div className="f-card-header">
          <h2 className="f-card-title">🌐 已配对远端设备版本状态（{remoteItems.length} 台）</h2>
          <span className="caption">Android 走手机视图（core-channel-v1），Linux 走电脑视图（core-channel-desktop-v1）</span>
        </div>

        {!remoteItems.length ? (
          <div className="muted">当前没有已配对的远端设备。在「首页 · 设备管理」配对手机或 Linux 服务器后，可在此全景检查并一键触发远端更新。</div>
        ) : (
          <div>
            {remoteItems.map((item) => {
              const b = osBadge(item.os);
              const isAndroid = (item.os || '').toLowerCase() === 'android';
              return (
                <div key={item.peerId} className="f-list-row" style={{ flexWrap: 'wrap', gap: 10 }}>
                  <div>
                    <div className="row" style={{ gap: 8 }}>
                      <strong>{b.icon} {item.name}</strong>
                      <span className={`f-pill ${item.connected ? 'ok' : 'err'}`}>{item.connected ? '在线' : '离线'}</span>
                      <span className="f-pill">{isAndroid ? 'Android 手机视图' : 'PC/Linux 视图'}</span>
                    </div>
                    <div className="caption">
                      {item.connected
                        ? `当前版本：${item.currentVersion || item.appVersionName || '已连接'}${item.latestCoreVersion ? ` · 最新核心：${item.latestCoreVersion}` : ''}${item.error ? ` · ${item.error}` : ''}`
                        : '设备离线，上线后自动检查'}
                    </div>
                  </div>
                  <div className="row" style={{ gap: 6 }}>
                    {isAndroid && item.connected && (
                      <>
                        <button className="f-btn sm" disabled={busyId === item.peerId} onClick={() => handleRemoteAction(item, 'cores.download', { version: '', count: 1 }, '下载最新核心')}>
                          更新核心
                        </button>
                        <button
                          className="f-btn sm primary"
                          disabled={busyId === item.peerId}
                          onClick={() => {
                            if (item.latestApkUrl) {
                              handleRemoteAction(item, 'version.downloadAppApk', { url: item.latestApkUrl, tag: item.latestAppTag || '' }, '下载新版 APK');
                            } else {
                              handleRemoteAction(item, 'version.status', {}, '检查手机版本状态');
                            }
                          }}
                        >
                          {item.latestApkUrl ? `下载 ${item.latestAppTag || '新版 APK'}` : '刷新手机版本'}
                        </button>
                      </>
                    )}
                    {!isAndroid && item.connected && (
                      <span className="f-pill ok">{item.coreUpdateAvailable ? `可更新 v${item.latestCoreVersion}` : '已最新'}</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
