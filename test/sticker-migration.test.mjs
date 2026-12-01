import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-sticker-mig-'));
process.env.QQ_AGENT_DATA_DIR = tmpDir;

const { StickerManager } = await import('../input/agent-app/src/onebot/sticker-manager.js');
const { isStickerSendable } = await import('../input/agent-app/src/onebot/stickers.js');

// Minimal valid 1x1 PNG
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);
const PNG_B64_URL = `base64://${PNG_1X1.toString('base64')}`;

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}
async function checkAsync(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

try {
  await checkAsync('启动自动无损迁出已有的 base64:// 条目，且原有本地资产与缺损资产均可恢复', async () => {
    const assetDir = path.join(tmpDir, 'sticker-assets');
    fs.mkdirSync(assetDir, { recursive: true });
    fs.writeFileSync(path.join(assetDir, 'collected_existing.png'), PNG_1X1);

    const legacyStore = [
      {
        id: 'collected_existing',
        resId: 'collected_existing',
        url: PNG_B64_URL,
        localFile: 'sticker-assets/collected_existing.png',
        md5: '',
        srcKey: 'base64://iVBORw0KGgo',
        desc: '已有文件',
        localNote: '已有文件',
        tags: ['测试'],
        usage: '日常',
        source: 'ai',
        hidden: false,
        metadataEdited: false,
        useCount: 3,
        missCount: 0,
        lastUsedAt: 1000,
        lastContext: '',
        createdAt: '2026-11-20T00:00:00.000Z',
        updatedAt: '2026-11-20T00:00:00.000Z'
      },
      {
        id: 'collected_orphan',
        resId: 'collected_orphan',
        url: `data:image/png;base64,${PNG_1X1.toString('base64')}`,
        localFile: '',
        md5: '',
        srcKey: 'data:image/png',
        desc: '丢失资产需抢救',
        localNote: '丢失资产需抢救',
        tags: [],
        usage: '',
        source: 'ai',
        hidden: false,
        metadataEdited: false,
        useCount: 1,
        missCount: 0,
        lastUsedAt: 500,
        lastContext: '',
        createdAt: '2026-11-20T00:00:00.000Z',
        updatedAt: '2026-11-20T00:00:00.000Z'
      },
      {
        id: 'qq_remote',
        resId: 'qq_remote',
        url: 'https://p.qpic.cn/qq_expression/10000/abc/0',
        localFile: '',
        md5: 'ABC',
        srcKey: 'qq_remote',
        desc: 'QQ自带',
        localNote: 'QQ自带',
        tags: [],
        usage: '',
        source: 'qq',
        hidden: false,
        metadataEdited: false,
        useCount: 0,
        missCount: 0,
        lastUsedAt: 0,
        lastContext: '',
        createdAt: '2026-11-20T00:00:00.000Z',
        updatedAt: '2026-11-20T00:00:00.000Z'
      }
    ];
    const storeFile = path.join(tmpDir, 'stickers.json');
    fs.writeFileSync(storeFile, JSON.stringify(legacyStore, null, 2), 'utf8');

    const mgr = new StickerManager(null);
    const savedText = fs.readFileSync(storeFile, 'utf8');
    assert.equal(savedText.includes('base64://'), false, 'stickers.json 中不应残留 base64://');
    assert.equal(savedText.includes('data:image/'), false, 'stickers.json 中不应残留 data:image/');

    const e1 = mgr.peek('collected_existing');
    assert.equal(e1.url, '');
    assert.equal(e1.localFile, 'sticker-assets/collected_existing.png');
    assert.equal(e1.useCount, 3);
    assert.equal(isStickerSendable(e1), true);

    const e2 = mgr.peek('collected_orphan');
    assert.equal(e2.url, '');
    assert.match(e2.localFile, /^sticker-assets\/collected_orphan\.png$/);
    assert.equal(fs.existsSync(path.join(tmpDir, e2.localFile)), true, '抢救落盘的文件应真实存在');
    assert.equal(isStickerSendable(e2), true);

    const img2 = mgr.readImage('collected_orphan');
    assert.ok(img2 && img2.buffer.equals(PNG_1X1), 'readImage 应能完整读回原图字节');

    const sent2 = await mgr.findForSend('collected_orphan');
    assert.equal(sent2.url, PNG_B64_URL, 'findForSend 应仍在内存态组装 base64:// 发给协议端');

    const e3 = mgr.peek('qq_remote');
    assert.equal(e3.url, 'https://p.qpic.cn/qq_expression/10000/abc/0', 'QQ http 永久链接应原样保留');

    // 验证全套功能完整保留：markUsed / note / update / addManual / remove / collect
    mgr.markUsed('collected_orphan', '群聊测试');
    assert.equal(mgr.peek('collected_orphan').useCount, 2);

    mgr.note('collected_existing', { note: '新备注', tags: ['猫猫'] });
    assert.equal(mgr.peek('collected_existing').localNote, '新备注');

    const manual = mgr.addManual({ imageBuffer: PNG_1X1, desc: '手传', localNote: '手传图' });
    assert.equal(isStickerSendable(manual), true);
    assert.equal(mgr.readImage(manual.id)?.buffer.equals(PNG_1X1), true);

    mgr.remove(manual.id);
    assert.equal(mgr.peek(manual.id), null);
  });

  await checkAsync('新 collect() 传入 base64:// 时落盘文件但不在 stickers.json 写回 base64://', async () => {
    const storeFile = path.join(tmpDir, 'stickers.json');
    const { updateConfig } = await import('../input/agent-app/src/core/config.js');
    updateConfig({ sticker: { enabled: true, collectEnabled: true } });

    const mgr = new StickerManager(null);
    const created = await mgr.collect('999888', { url: PNG_B64_URL, note: '新收表情', chatKey: 'group:100' });
    assert.equal(created.url, '');
    assert.equal(created.localFile, 'sticker-assets/collected_999888.png');
    assert.equal(created.srcKey.startsWith('sha1:'), true);

    const disk = fs.readFileSync(storeFile, 'utf8');
    assert.equal(disk.includes('base64://'), false);
    const sendable = await mgr.findForSend('collected_999888');
    assert.equal(sendable.url, PNG_B64_URL);
  });

  check('外部损坏 stickers.json 时 assertStorageWritable 仍能拦截并阻止覆盖', () => {
    const storeFile = path.join(tmpDir, 'stickers.json');
    const mgr = new StickerManager(null);
    const beforeBytes = fs.readFileSync(storeFile);
    // 故意写坏磁盘 JSON（长度与内容均改变）
    fs.writeFileSync(storeFile, '{corrupted json!!!', 'utf8');
    assert.throws(() => mgr.addManual({ imageBuffer: PNG_1X1, desc: '应被拦截' }), /表情库读取失败/);
    // 恢复正常文件，验证不影响后续恢复
    fs.writeFileSync(storeFile, beforeBytes);
    assert.doesNotThrow(() => mgr.assertStorageWritable());
  });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
