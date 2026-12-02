// [layer: shell-android] 组装 v1.1.8 完整五类发行资产目录（对齐 P7–P11），并重算覆盖全部资产的 SHA256SUMS。
// 不自动上传 GitHub，不触碰任何设备；本地测试包（debug + beta 并排包）隔离放在 dist/local-test-v1.1.8/（P1/P12）。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const root = path.resolve(import.meta.dirname, '..');
const V = '1.1.8';
const built = path.join(root, '.tmp', `bot-release-v${V}`);
const outRelease = path.join(root, 'dist', `release-v${V}`);
const outLocal = path.join(root, 'dist', `local-test-v${V}`);

const nativeSources = [
  ['aosp-libsepol.tar.gz', path.join(root, '.tmp', 'apk-native-audit', 'historical', 'aosp-libsepol.tar.gz')],
  ['apk-native-build-tool-notices-and-patches.tar.gz', path.join(root, '.tmp', 'apk-native-audit', 'historical', 'apk-native-build-tool-notices-and-patches.tar.gz')],
  ['apk-native-historical-build-sources.tar.gz', path.join(root, '.tmp', 'apk-native-audit', 'historical', 'apk-native-historical-build-sources.tar.gz')],
  ['apk-native-source-materials.tar.gz', path.join(root, '.tmp', 'apk-native-audit', 'apk-native-source-materials.tar.gz')],
];

const apkOfficial = path.join(root, 'android', 'out', 'whale-onebot-release.apk');
const apkDebug = path.join(root, 'android', 'out', 'whale-onebot-debug.apk');
const apkBeta = path.join(root, 'android', 'out-side', 'whale-onebot-release.apk');

fs.rmSync(outRelease, { recursive: true, force: true });
fs.mkdirSync(outRelease, { recursive: true });
fs.rmSync(outLocal, { recursive: true, force: true });
fs.mkdirSync(outLocal, { recursive: true });

const makes = [];
for (const name of fs.readdirSync(built)) {
  if (name === 'SHA256SUMS') continue;
  fs.copyFileSync(path.join(built, name), path.join(outRelease, name));
  makes.push(name);
}
for (const [name, src] of nativeSources) {
  if (!fs.existsSync(src)) { console.error('missing native compliance material: ' + src); process.exit(2); }
  fs.copyFileSync(src, path.join(outRelease, name));
  makes.push(name);
}

const officialName = `whale-onebot-${V}.apk`;
fs.copyFileSync(apkOfficial, path.join(outRelease, officialName));
makes.push(officialName);

const sha = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
fs.writeFileSync(
  path.join(outRelease, 'SHA256SUMS'),
  makes.sort().map((n) => `${sha(path.join(outRelease, n))}  ${n}`).join('\n') + '\n',
  'utf8',
);

// 本机测试包隔离存放（P1/P12：绝不进入对外 Release 目录）
const debugDest = path.join(outLocal, `whale-onebot-debug-${V}.apk`);
const betaDest = path.join(outLocal, `whale-onebot-beta-${V}.apk`);
fs.copyFileSync(apkDebug, debugDest);
fs.copyFileSync(apkBeta, betaDest);

console.log(JSON.stringify({
  releaseDir: path.relative(root, outRelease).replaceAll('\\', '/'),
  releaseAssetCount: makes.length + 1,
  officialApk: { name: officialName, bytes: fs.statSync(path.join(outRelease, officialName)).size, sha256: sha(path.join(outRelease, officialName)) },
  releaseIndexSha256: sha(path.join(outRelease, 'release-index.json')),
  localTestDir: path.relative(root, outLocal).replaceAll('\\', '/'),
  debugApk: { name: path.basename(debugDest), bytes: fs.statSync(debugDest).size, sha256: sha(debugDest) },
  betaApk: { name: path.basename(betaDest), bytes: fs.statSync(betaDest).size, sha256: sha(betaDest) },
}, null, 2));
