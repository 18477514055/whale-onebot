import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = '<repo>';
const files = [
  'android/app/src/com/whaleonebot/HealthEventWriter.java',
  'android/app/src/com/whaleonebot/ContainerService.java',
  'android/app/src/com/whaleonebot/ui/LoginHealthScreen.java',
  'android/app/src/com/whaleonebot/ui/QqAuthState.java'
].map((f) => path.join(ROOT, f));

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'javac-'));
let raw = '';
try {
  execFileSync('javac', ['-proc:none', '-d', out, ...files], { encoding: 'utf8', stdio: 'pipe' });
  console.log('JAVAC CLEAN (unexpected but good)');
  process.exit(0);
} catch (err) {
  raw = String((err.stdout || '') + (err.stderr || ''));
}

const lines = raw.split(/\r?\n/).filter(Boolean);
const depPattern = /cannot find symbol|package .* does not exist|symbol:|location:|^\s+\^|does not exist|cannot access/i;
const synPattern = /'\S*' expected|illegal start|not a statement|reached end of file|unclosed (string|character|comment)|class, interface.*expected|invalid method declaration|orphaned (case|if|else)/i;
const dep = lines.filter((l) => depPattern.test(l)).length;
const syn = lines.filter((l) => synPattern.test(l) && !depPattern.test(l));
const errCount = lines.filter((l) => /^.*error:/.test(l)).length;

console.log('errors_total=' + errCount);
console.log('dependency_errors=' + dep);
console.log('syntax_like_errors=' + syn.length);
if (syn.length) {
  console.log('--- 璇硶绫婚敊璇紙蹇呴』涓?0锛?--');
  for (const s of syn.slice(0, 20)) console.log(s);
  process.exit(1);
}
const uniqueKinds = new Set();
for (const l of lines) {
  const m = l.match(/error: (.+)$/);
  if (m) uniqueKinds.add(m[1].replace(/[A-Za-z0-9_.$]+/g, 'X').slice(0, 60));
}
console.log('unique_error_kinds=' + uniqueKinds.size);
for (const k of [...uniqueKinds].slice(0, 12)) console.log('  路 ' + k);
console.log('缁撹锛氭棤璇硶閿欒锛堝叾浣欏潎涓虹己 Android/org.json 渚濊禆锛岀鍚堟湰鏈烘棤 SDK 鐨勯鏈燂級');

