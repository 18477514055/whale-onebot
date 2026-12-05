// rc=42 / rc=43 的 proot 透传：整套「终态不自动重拉 / 二维码跨代交接」的地基。
//
// 宿主（ContainerService）靠 np.waitFor() 拿到的退出码分流：
//   42 → 记 QQ_PROCESS_STOPPED_AWAITING_USER 后返回，**不重拉**
//   43 → 核实还有未提交的用户意图才起新代
//   其它非 0 → 当异常退出处理
// 所以只要 proot / bash -lc / exec 这条链上任何一环把退出码吞成 0，
// 「票据失效后不再反复重登」这条修复就静默失效 —— 而这正是过去 51 次
// 「异常先于本地动作」之后我们仍在反复唤醒的原因之一。
//
// ★ 2026-12-05 真机实测（android-device，proot 5.1.107.102，容器内 node v24.20.0），
//   用与 containerBuilder() 逐字同形的 bash -lc + exec node：
//     exit 42 → 42    exit 43 → 43    exit 137 → 137    exit 0 → 0
//   全部原样到达 Android 侧。
//
// 这里锁两件事：
//   1. 宿主侧代码仍然把 42/43 当作**专用**退出码，且先于崩溃分支判断。
//   2. 宿主侧的 proot 调用形状没有变成会吞退出码的写法。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const host = fs.readFileSync(new URL('../android/app/src/com/whaleonebot/ContainerService.java', import.meta.url), 'utf8');
const entry = fs.readFileSync(new URL('../android/container-bot.mjs', import.meta.url), 'utf8');

test('两个专用退出码在容器侧与宿主侧是同一组常量', () => {
  const healthModule = fs.readFileSync(new URL('../android/health/manual-qr-request.mjs', import.meta.url), 'utf8');
  assert.match(healthModule, /MANUAL_QR_HANDOFF_EXIT\s*=\s*43/, '交接退出码必须定义在健康模块里');
  // 容器入口不许自己再写一个数字：两处各写一个数字，改了一处忘了另一处就静默失配。
  assert.match(entry, /import \{[^}]*MANUAL_QR_HANDOFF_EXIT[^}]*\} from '\.\/health\/manual-qr-request\.mjs'/,
    '容器入口必须从健康模块 import 交接退出码，不能自己另写一份');
  assert.ok(!/MANUAL_QR_HANDOFF_EXIT\s*=\s*\d+/.test(entry), '容器入口里不许重新定义这个常量');
  assert.match(host, /MANUAL_QR_HANDOFF_EXIT\s*=\s*43/, '宿主侧的常量值必须也是 43');
  assert.match(host, /if \(rc == 42\)/, '宿主必须认 42 这个终态退出码');
});

test('42/43 分支必须先于「异常退出」分支判断', () => {
  const handoffAt = host.indexOf('if (rc == MANUAL_QR_HANDOFF_EXIT)');
  const terminalAt = host.indexOf('if (rc == 42)');
  const abnormalAt = host.indexOf('if (rc != 0 && !botStopRequested)');
  assert.ok(handoffAt > 0, '找不到 43 分支');
  assert.ok(terminalAt > 0, '找不到 42 分支');
  assert.ok(abnormalAt > 0, '找不到异常退出分支');
  assert.ok(handoffAt < abnormalAt, '43 分支必须排在异常退出之前');
  assert.ok(terminalAt < abnormalAt, '42 分支必须排在异常退出之前 —— 否则终态会被当成崩溃去重拉');
});

test('42 分支只记录并返回，绝不重启机器人', () => {
  const start = host.indexOf('if (rc == 42)');
  const body = host.slice(start, host.indexOf('if (rc != 0 && !botStopRequested)', start));
  assert.match(body, /QQ_PROCESS_STOPPED_AWAITING_USER/, '必须落下「等待人工登录」的事件');
  assert.match(body, /不执行自动重拉/, '必须明确写明不重拉');
  assert.ok(!/startBot\s*\(/.test(body), '42 分支里不许出现 startBot —— 终态重拉就是反复重登的根源');
});

test('43 分支只有核实到未提交的用户意图才起新代', () => {
  const start = host.indexOf('if (rc == MANUAL_QR_HANDOFF_EXIT)');
  const body = host.slice(start, host.indexOf('if (rc == 42)', start));
  assert.match(body, /ownsGeneration/, '必须确认句柄仍属于本代');
  assert.match(body, /canHandOffManualQr/, '必须核实还有未提交的用户意图');
  assert.match(body, /startBot\(this, true\)/, '核实通过才起带 --manual-qr 的新代');
  assert.match(body, /waiting for manual action/, '核实不过必须停在等待人工');
});

test('proot 调用形状不得吞掉退出码', () => {
  const start = host.indexOf('static ProcessBuilder containerBuilder(');
  assert.ok(start > 0, '找不到 containerBuilder');
  const body = host.slice(start, host.indexOf('\n    }', start));

  // 1. 必须用 exec 让被执行的命令顶替 bash —— 否则 bash 的退出码取决于最后一条命令，
  //    中间任何一条失败都会被抹平（真机实测：exec 与不 exec 都能透传，但 exec 才是设计意图）。
  assert.match(body, /c\.add\("\/bin\/bash"\);\s*c\.add\("-lc"\)/,
    '容器入口必须是 bash -lc（实测可透传退出码）');

  // 2. 绝不能把输出接到没人读的管道再 waitFor：SIGPIPE 会打死 node（rc 变成信号而不是 42/43）。
  const spawnTo = host.indexOf('static Process spawnInContainerTo(');
  const spawnBody = host.slice(spawnTo, host.indexOf('\n    }', spawnTo));
  assert.match(spawnBody, /redirectOutput\(ProcessBuilder\.Redirect\.appendTo\(out\)\)/,
    '必须把 stdout/stderr 定向到文件，不能用管道');
  assert.match(spawnBody, /redirectErrorStream\(true\)/);

  // 3. --kill-on-exit 不能去掉：去掉后旧代 QQ 子进程会残留，新代与旧代并存。
  assert.match(body, /--kill-on-exit/, '--kill-on-exit 必须保留');
});

test('容器侧确实以这两个退出码收尾', () => {
  assert.match(entry, /process\.exit\(MANUAL_QR_HANDOFF_EXIT\)|exit\(MANUAL_QR_HANDOFF_EXIT\)/,
    '二维码交接必须以 43 退出');
  assert.match(entry, /process\.exit\(42\)|exit\(42\)/, '终态必须以 42 退出');
});
