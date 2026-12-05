/**
 * 桌面端多字体与自定义壁纸（静图 / GIF / 视频）视觉引擎。
 * 默认字体为「霞鹜文楷（LXGW WenKai）」（圆润且具飘逸楷风，SIL OFL 1.1 开源），
 * 并提供寒蝉全圆体 / 得意黑 / 朱雀仿宋 / 系统默认 / 用户本地导入字体切换。
 */

export const FONT_CATALOG = [
  {
    id: 'lxgw-wenkai',
    name: '霞鹜文楷（默认 · 圆润飘逸）',
    desc: '圆润柔和且保留手写楷风笔意，中文长文阅读极舒适（已内嵌）',
    family: "'WhaleLXGWWenKai', 'LXGW WenKai', 'Kaiti SC', 'STKaiti', 'PingFang SC', 'Microsoft YaHei UI', sans-serif",
    bundled: true
  },
  {
    id: 'chill-round',
    name: '寒蝉全圆体 / 柔圆风',
    desc: '现代清甜圆润无衬线风格，圆角界面极搭',
    family: "'WhaleChillRound', 'ChillRoundGothic', 'Resource Han Rounded CN', 'YouYuan', 'Hiragino Maru Gothic ProN', 'PingFang SC', 'Microsoft YaHei UI', sans-serif",
    bundled: false
  },
  {
    id: 'smiley-sans',
    name: '得意黑（灵动倾斜）',
    desc: '略带人文手写与斜体动感的几何风格（已内嵌）',
    family: "'WhaleSmileySans', 'Smiley Sans', 'PingFang SC', 'Microsoft YaHei UI', sans-serif",
    bundled: true
  },
  {
    id: 'zhuque-fangsong',
    name: '朱雀仿宋（典雅清秀）',
    desc: '书卷气清秀仿宋，适合轻盈文雅氛围（已内嵌）',
    family: "'WhaleZhuqueFangsong', 'Zhuque Fangsong', 'FangSong', 'STFangsong', 'PingFang SC', serif",
    bundled: true
  },
  {
    id: 'system',
    name: '系统默认无衬线',
    desc: '零额外渲染开销，使用操作系统原生 UI 字体',
    family: "'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', -apple-system, BlinkMacSystemFont, Roboto, sans-serif",
    bundled: true
  },
  {
    id: 'custom',
    name: '本地导入自定义字体',
    desc: '使用你自己导入的 .ttf / .otf / .woff2 字体文件',
    family: "'WhaleCustomFont', 'WhaleLXGWWenKai', 'PingFang SC', 'Microsoft YaHei UI', sans-serif",
    bundled: false
  }
];

export function applyFontAppearance(fontId = 'lxgw-wenkai', customFontUpdatedAt = 0) {
  const id = FONT_CATALOG.some((f) => f.id === fontId) ? fontId : 'lxgw-wenkai';
  const entry = FONT_CATALOG.find((f) => f.id === id) || FONT_CATALOG[0];

  let styleEl = document.getElementById('whale-font-faces');
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = 'whale-font-faces';
    document.head.appendChild(styleEl);
  }
  const customRule = customFontUpdatedAt
    ? `@font-face { font-family: 'WhaleCustomFont'; src: url('/api/ui/font/file?id=custom&v=${customFontUpdatedAt}'); font-display: swap; }`
    : '';
  styleEl.textContent = `
@font-face {
  font-family: 'WhaleLXGWWenKai';
  src: url('/fonts/LXGWWenKaiLite-Regular.woff2') format('woff2'),
       url('/fonts/LXGWWenKaiLite-Regular.ttf') format('truetype');
  font-weight: 100 900;
  font-display: swap;
}
@font-face {
  font-family: 'WhaleSmileySans';
  src: url('/fonts/SmileySans-Oblique.woff2') format('woff2'),
       url('/fonts/SmileySans-Oblique.ttf') format('truetype');
  font-weight: 100 900;
  font-display: swap;
}
@font-face {
  font-family: 'WhaleZhuqueFangsong';
  src: url('/fonts/ZhuqueFangsong-Regular.woff2') format('woff2'),
       url('/fonts/ZhuqueFangsong-Regular.ttf') format('truetype');
  font-weight: 100 900;
  font-display: swap;
}
${customRule}
`;
  document.documentElement.style.setProperty('--fontFamilyBase', entry.family);
  document.documentElement.setAttribute('data-font', id);
}

export function applyBackgroundVars({
  hasBackground = false,
  bgOverlayOpacity = 55,
  cardOpacity = 82,
  bgBlurPx = 6
} = {}) {
  const root = document.documentElement;
  root.setAttribute('data-has-bg', hasBackground ? 'true' : 'false');
  const overlay = Math.max(15, Math.min(92, Number(bgOverlayOpacity ?? 55)));
  const card = Math.max(50, Math.min(100, Number(cardOpacity ?? 82)));
  const blur = Math.max(0, Math.min(24, Number(bgBlurPx ?? 6)));
  root.style.setProperty('--bg-overlay-alpha', `${(overlay / 100).toFixed(2)}`);
  root.style.setProperty('--card-surface-alpha', `${card}%`);
  root.style.setProperty('--bg-blur-px', `${blur}px`);
}
