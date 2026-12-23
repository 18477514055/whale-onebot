// Identity, never merely socket readiness. The parent associates messages with its child handle.
// 2026-12-18（P0-1 防风控降噪）：取消原 5 秒高频 get_login_info 轮询（31 分钟可打 50 次并反复触发原生探针），
// 改为纯事件驱动（onBindingProofRevoked / onStatus）+ 300 秒极低频兜底，且仅在已连上但尚未完成双验证时补探一次；
// 正常已验证在线期间 0 次多余 get_login_info 调用。
export function monitorBinding(onebot) {
  let probing = false;
  const report = () => { if (process.connected) process.send({bindingState: onebot.dualVerified ? 'verified' : 'disconnected'}, () => {}); };
  const tick = async () => {
    report();
    if (!onebot.connected || onebot.dualVerified || probing) return;
    probing = true;
    try { await onebot.call('get_login_info', {}, 2500); } catch { /* guard revoked */ }
    finally { probing = false; report(); }
  };
  onebot.onBindingProofRevoked = report;
  onebot.onStatus(report);
  report();
  const timer = setInterval(tick, 300_000); timer.unref();
}
