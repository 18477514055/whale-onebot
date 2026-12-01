import test from 'node:test';
import assert from 'node:assert/strict';
import { createPassportChallenge } from '../src/platforms/bilibili/passport.mjs';
import { BiliClient } from '../src/platforms/bilibili/client.mjs';

test('createPassportChallenge forwards refreshToken in second argument without breaking single-arg callers', async () => {
  const key = '0123456789abcdef'.repeat(2);
  const url = `https://account.bilibili.com/h5/account-h5/auth/scan-web?navhide=1&callback=close&qrcode_key=${key}&from=`;
  const scope = '; Domain=.bilibili.com; Path=/; Secure';
  const cookies = ['SESSDATA=s1' + scope, 'bili_jct=c1' + scope];
  const seq = [
    Response.json({ code: 0, data: { url, qrcode_key: key } }),
    Response.json({ code: 0, data: { code: 0, refresh_token: 'rt_998877' } }, { headers: cookies.map(c => ['set-cookie', c]) })
  ];
  let time = 0;
  let gotCookie = '';
  let gotMeta = null;
  const ch = createPassportChallenge({
    now: () => time,
    fetchImpl: async () => seq.shift(),
    onApproved: (cookie, meta) => { gotCookie = cookie; gotMeta = meta; }
  });
  await ch.start();
  time += 3500;
  const r = await ch.poll();
  assert.equal(r.status, 'approved');
  assert.equal(gotCookie, 'SESSDATA=s1; bili_jct=c1');
  assert.deepEqual(gotMeta, { refreshToken: 'rt_998877' });
});

test('BiliClient.ensureFingerprints and maintainSession refresh cookies and persist updated tokens', async () => {
  const seenCookies = [];
  let persistedCookie = '';
  let persistedMeta = null;
  const seq = [
    // 1. /x/frontend/finger/spi
    () => Response.json({ code: 0, data: { b_3: 'BUVID3_TEST', b_4: 'BUVID4_TEST' } }),
    // 2. /cookie/info
    () => Response.json({ code: 0, data: { refresh: true, timestamp: 1730000000000 } }),
    // 3. /correspond/1/<path>
    () => new Response('<html><body><div id="1-name">csrf_correspond_123</div></body></html>', { status: 200 }),
    // 4. /cookie/refresh
    () => Response.json(
      { code: 0, data: { refresh_token: 'rt_new_2' } },
      { headers: [['set-cookie', 'SESSDATA=s_new; Domain=.bilibili.com; Path=/'], ['set-cookie', 'bili_jct=c_new; Domain=.bilibili.com; Path=/']] }
    ),
    // 5. /confirm/refresh
    () => Response.json({ code: 0, data: {} }),
    // 6. subsequent identity nav uses refreshed SESSDATA + buvid3/4
    () => Response.json({ code: 0, data: { isLogin: true, mid: 12345, uname: 'bili-bot' } })
  ];

  const client = new BiliClient({
    cookie: 'SESSDATA=s_old; bili_jct=c_old',
    selfId: '12345',
    refreshMeta: { refreshToken: 'rt_old_1' },
    onPersist: (c) => { persistedCookie = c; },
    onRefreshMeta: (m) => { persistedMeta = m; },
    fetchImpl: async (url, init) => {
      seenCookies.push({ url: String(url), cookie: init?.headers?.Cookie || '' });
      return seq.shift()();
    }
  });

  const out = await client.maintainSession();
  assert.equal(out.refreshed, true);
  assert.equal(persistedCookie, 'SESSDATA=s_new; bili_jct=c_new');
  assert.equal(persistedMeta.refreshToken, 'rt_new_2');
  assert.equal(persistedMeta.buvid3, 'BUVID3_TEST');
  assert.equal(persistedMeta.buvid4, 'BUVID4_TEST');

  const id = await client.identity();
  assert.equal(id.nickname, 'bili-bot');
  const lastNav = seenCookies.at(-1);
  assert.ok(lastNav.cookie.includes('SESSDATA=s_new'));
  assert.ok(lastNav.cookie.includes('buvid3=BUVID3_TEST'));
});
