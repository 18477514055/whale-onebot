# [layer: tooling] P14 第三/四/五步：把「非 App 部件」各自打包成独立产物，并出 v2 索引。
#
# 产出目录：dist/components-<VER>/
#   whale-environment-arm64-1.1.8.tar.gz      （未变，原样搬）
#   bot-core-1.1.8.zip                        （未变，原样搬）
#   bot-qq-1.1.8.zip / bot-bilibili-1.1.8.zip （未变，原样搬）
#   platform-qq-<VER>.zip                     （新：从 APK 资产 + src/bridge 收出来的平台后端）
#   platform-bilibili-<VER>.zip               （新：从环境包 + src/platforms/bilibili 收出来，自带 ws 依赖）
#   whale-desktop-protocol-<VER>.zip          （新：src/ 整棵树 → /qq-onebot）
#   release-index.json                        （v2：components{} 按部件 + releases[] 兼容旧 App）
#   SHA256SUMS
#   README.md                                 （验收清单）
#
# 全部 zip 确定性构建：条目按名字排序、mtime 固定 1980-01-01、统一正斜杠（硬事实 4）。
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VER = '1.2.0-beta.1'
# 本次要发布到的 Release tag。组件产物会全部随该 Release 一起上传，所以 components 里的 url 指向它；
# 但 releases[] 一个字都不改（旧 App 认它，且它指的文件仍在 v1.1.8 那个 Release 里，能正常下载）。
TAG = os.environ.get('WHALE_RELEASE_TAG', 'v1.2.0')
BASE_URL = 'https://github.com/18477514055/whale-onebot/releases/download/%s/' % TAG
SRC_DIST = os.path.join(ROOT, 'dist', 'release-v1.1.8')
OUT = os.path.join(ROOT, 'dist', 'components-' + VER)
EPOCH = (1980, 1, 1, 0, 0, 0)

SKIP_DIRS = {'.git', 'node_modules', '__pycache__', '.tmp', 'dist'}


def sha256_file(p):
    h = hashlib.sha256()
    with open(p, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def walk_files(base, rel_prefix, skip=()):
    """返回 [(abs, rel)]，按 rel 排序；rel 一律正斜杠。"""
    out = []
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for name in sorted(filenames):
            abs_p = os.path.join(dirpath, name)
            rel = os.path.relpath(abs_p, base).replace(os.sep, '/')
            full = (rel_prefix + '/' + rel).lstrip('/')
            if any(full.startswith(s) for s in skip):
                continue
            out.append((abs_p, full))
    out.sort(key=lambda x: x[1])
    return out


def write_zip(path, entries):
    """entries: [(bytes, name)]；确定性：排序 + 固定 mtime。"""
    entries = sorted(entries, key=lambda x: x[1])
    names = [n for _, n in entries]
    assert len(names) == len(set(names)), 'duplicate zip entry'
    with zipfile.ZipFile(path, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for data, name in entries:
            info = zipfile.ZipInfo(name, date_time=EPOCH)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            z.writestr(info, data)
    return sha256_file(path), os.path.getsize(path)


def read(p):
    with open(p, 'rb') as f:
        return f.read()


def component_json(cid, kind, version, extra=None):
    doc = {
        'schemaVersion': 1,
        'id': cid,
        'kind': kind,
        'version': version,
        'abi': 1,
    }
    if extra:
        doc.update(extra)
    return (json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True) + '\n').encode('utf-8')


def build_platform_qq(version):
    entries = []
    assets = os.path.join(ROOT, 'android', 'app', 'assets')
    for name in ('container-bot.mjs', 'container-login.mjs', 'binding-host.mjs'):
        entries.append((read(os.path.join(assets, name)), 'payload/opt/whale/' + name))
    entries.append((read(os.path.join(assets, 'native', 'loader.node')), 'payload/opt/whale/native/loader.node'))
    for abs_p, rel in walk_files(os.path.join(ROOT, 'src', 'bridge'), 'payload/qq-onebot/src/bridge'):
        entries.append((read(abs_p), rel))
    entries.append((
        component_json('qq', 'platform-backend', version, {
            'note': 'QQ 后端 = 我们的胶水（OneBot 服务端外壳 + loader）；真正的收发在 QQ 客户端自带的 native 库，不随本包分发',
            'installHint': 'payload/ 覆盖到容器根；opt/whale/*.mjs 由外壳每次启动写入，见 ContainerService.java:366',
        }),
        'component.json'))
    return write_zip(os.path.join(OUT, 'platform-qq-%s.zip' % version), entries)


def build_platform_bilibili(version):
    entries = []
    assets = os.path.join(ROOT, 'android', 'app', 'assets')
    entries.append((read(os.path.join(assets, 'bili-protocol-host.mjs')), 'payload/opt/whale/bili-protocol-host.mjs'))
    for base, prefix in (
        (os.path.join(ROOT, 'src', 'platforms', 'bilibili'), 'payload/opt/whale/bili-protocol/src/platforms/bilibili'),
        (os.path.join(ROOT, 'src', 'transport'), 'payload/opt/whale/bili-protocol/src/transport'),
    ):
        for abs_p, rel in walk_files(base, prefix):
            entries.append((read(abs_p), rel))
    entries.append((read(os.path.join(ROOT, 'src', 'segments.mjs')),
                    'payload/opt/whale/bili-protocol/src/segments.mjs'))
    entries.append((
        (json.dumps({'name': 'whale-bili-protocol', 'license': 'MIT', 'type': 'module',
                     'dependencies': {'ws': '8.18.3'}}, indent=2, sort_keys=True) + '\n').encode('utf-8'),
        'payload/opt/whale/bili-protocol/package.json'))

    # ws 依赖从环境包里取（当前环境包里有 opt/whale/bili-protocol/node_modules/ws），
    # 这样这个部件是自足的，不必再连带整个 51 MB 环境包。
    env_tar = os.path.join(SRC_DIST, 'whale-environment-arm64-1.1.8.tar.gz')
    got = 0
    with tarfile.open(env_tar, 'r:gz') as t:
        for m in t.getmembers():
            if not m.isfile():
                continue
            if not m.name.startswith('opt/whale/bili-protocol/node_modules/'):
                continue
            f = t.extractfile(m)
            if f is None:
                continue
            entries.append((f.read(), 'payload/' + m.name))
            got += 1
    if got == 0:
        raise SystemExit('环境包里没找到 opt/whale/bili-protocol/node_modules，无法让 B 站后端自足')

    entries.append((
        component_json('bilibili', 'platform-backend', version, {
            'note': 'B 站后端 = 我们自己的独立进程（bili-protocol-host.mjs），自带 ws 依赖，不再寄生在环境包里',
            'selfContained': True,
            'bundledNodeModules': got,
        }),
        'component.json'))
    return write_zip(os.path.join(OUT, 'platform-bilibili-%s.zip' % version), entries) + (got,)


def build_desktop_protocol(version):
    entries = []
    for abs_p, rel in walk_files(os.path.join(ROOT, 'src'), 'payload/qq-onebot/src'):
        entries.append((read(abs_p), rel))
    entries.append((
        component_json('desktop-protocol', 'protocol-tree', version, {
            'note': '桌面/旧路径用的协议端整棵树，容器内路径 /qq-onebot；安卓内置核心路径改由核心提供契约层',
        }),
        'component.json'))
    return write_zip(os.path.join(OUT, 'whale-desktop-protocol-%s.zip' % version), entries)


def main():
    if not os.path.isdir(SRC_DIST):
        raise SystemExit('缺少基准发行目录 dist/release-v1.1.8（1.1.8 的资产在那里）')
    os.makedirs(OUT, exist_ok=True)
    report = []

    # 1) 未变的四个部件：原样搬（P7：同版本号产物不替换，这里只是把已发布的字节复制进来便于一起验收）
    unchanged = [
        ('environment', 'whale-environment-arm64-1.1.8.tar.gz', '1.1.8'),
        ('core', 'bot-core-1.1.8.zip', '1.1.8'),
        ('plugin:qq', 'bot-qq-1.1.8.zip', '1.1.8'),
        ('plugin:bilibili', 'bot-bilibili-1.1.8.zip', '1.1.8'),
    ]
    for cid, name, v in unchanged:
        src = os.path.join(SRC_DIST, name)
        dst = os.path.join(OUT, name)
        shutil.copyfile(src, dst)
        report.append((cid, v, name, sha256_file(dst), os.path.getsize(dst)))

    # 2) 三个新部件
    s_qq, b_qq = build_platform_qq(VER)
    report.append(('backend:qq', VER, 'platform-qq-%s.zip' % VER, s_qq, b_qq))

    r_bili = build_platform_bilibili(VER)
    s_bili, b_bili = r_bili[0], r_bili[1]
    report.append(('backend:bilibili', VER, 'platform-bilibili-%s.zip' % VER, s_bili, b_bili))

    s_desk, b_desk = build_desktop_protocol(VER)
    report.append(('desktop-protocol', VER, 'whale-desktop-protocol-%s.zip' % VER, s_desk, b_desk))

    # 3) 给 v2 索引补上 backends / desktopProtocol 三块（component-index 的 --extra 接口）
    extra = {
        'backends': {
            'qq': [{'version': VER, 'file': 'platform-qq-%s.zip' % VER, 'sha256': s_qq, 'bytes': b_qq, 'abi': 1,
                    'url': BASE_URL + 'platform-qq-%s.zip' % VER}],
            'bilibili': [{'version': VER, 'file': 'platform-bilibili-%s.zip' % VER, 'sha256': s_bili, 'bytes': b_bili, 'abi': 1,
                          'url': BASE_URL + 'platform-bilibili-%s.zip' % VER}],
        },
        'desktopProtocol': [
            {'version': VER, 'file': 'whale-desktop-protocol-%s.zip' % VER, 'sha256': s_desk, 'bytes': b_desk, 'abi': 1,
             'url': BASE_URL + 'whale-desktop-protocol-%s.zip' % VER},
        ],
    }
    extra_path = os.path.join(OUT, '.extra-components.json')
    with open(extra_path, 'w', encoding='utf-8') as f:
        json.dump(extra, f, ensure_ascii=False, indent=2, sort_keys=True)

    index_path = os.path.join(OUT, 'release-index.json')
    r = subprocess.run(
        ['node', os.path.join(ROOT, 'scripts', 'component-index.mjs'), 'build',
         '--v1', os.path.join(SRC_DIST, 'release-index.json'),
         '--catalog', os.path.join(SRC_DIST, 'catalog.json'),
         '--extra', extra_path,
         '--out', index_path],
        cwd=ROOT, capture_output=True, text=True, encoding='utf-8')
    sys.stdout.write(r.stdout)
    if r.returncode != 0:
        sys.stderr.write(r.stderr)
        raise SystemExit('component-index build 失败')
    os.remove(extra_path)

    # 3b) components 里的 url 统一指向本次发布 tag（这些文件会随同一 Release 上传）。
    #     ★ releases[] 一个字都不改：旧 App 认它，且它指向的文件仍在 v1.1.8 那个 Release 里。
    with open(index_path, encoding='utf-8') as f:
        idx = json.load(f)
    rewritten = 0
    comp = idx.get('components', {})
    groups = [comp.get('environment', []), comp.get('core', [])]
    groups += list((comp.get('plugins') or {}).values())
    groups += list((comp.get('backends') or {}).values())
    groups.append(comp.get('desktopProtocol', []))
    for rows in groups:
        for row in rows:
            if not isinstance(row, dict) or not row.get('file'):
                continue
            row['url'] = BASE_URL + row['file']
            rewritten += 1
    with open(index_path, 'w', encoding='utf-8', newline='\n') as f:
        f.write(json.dumps(idx, ensure_ascii=False, indent=2, sort_keys=True) + '\n')
    print('components url 已统一指向 %s（%d 条）' % (TAG, rewritten))

    # 4) SHA256SUMS（全部产物 + 索引）
    lines = []
    for name in sorted(os.listdir(OUT)):
        p = os.path.join(OUT, name)
        if not os.path.isfile(p) or name in ('SHA256SUMS', 'README.md'):
            continue
        lines.append('%s  %s' % (sha256_file(p), name))
    with open(os.path.join(OUT, 'SHA256SUMS'), 'w', encoding='ascii', newline='\n') as f:
        f.write('\n'.join(lines) + '\n')

    print('\n=== 部件产物 ===')
    for cid, v, name, digest, size in report:
        print('%-18s %-14s %-38s %11d  %s' % (cid, v, name, size, digest[:16] + '…'))
    print('\n索引：%s' % os.path.relpath(index_path, ROOT))
    print('校验：%s' % os.path.relpath(os.path.join(OUT, 'SHA256SUMS'), ROOT))


if __name__ == '__main__':
    main()
