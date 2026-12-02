/**
 * [layer: environment] 零依赖 ISO-18004 QR Code 终端 UTF-8 矩阵渲染器（Versions 1..18, ECC Level L）。
 * 供 Linux / Windows CLI (`whale qr` / `whale pair`) 与独立协议端使用，无需任何图形界面或第三方 npm 依赖。
 */

const ECC_CODEWORDS_L = [
  0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30
];
const NUM_BLOCKS_L = [
  0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6
];

function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >> 7) * 0x11d);
    if ((y >> i) & 1) z ^= x;
  }
  return z;
}

function rsDivisor(deg) {
  const res = new Uint8Array(deg);
  res[deg - 1] = 1;
  let root = 1;
  for (let i = 0; i < deg; i++) {
    for (let j = 0; j < deg; j++) {
      res[j] = gfMul(res[j], root);
      if (j + 1 < deg) res[j] ^= res[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return res;
}

function rsRemainder(data, divisor) {
  const res = new Uint8Array(divisor.length);
  for (const b of data) {
    const factor = b ^ res[0];
    res.copyWithin(0, 1);
    res[res.length - 1] = 0;
    for (let i = 0; i < divisor.length; i++) res[i] ^= gfMul(divisor[i], factor);
  }
  return res;
}

function getNumRawDataModules(ver) {
  let res = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const numAlign = Math.floor(ver / 7) + 2;
    res -= (25 * numAlign - 10) * numAlign - 55;
    if (ver >= 7) res -= 36;
  }
  return res;
}

function getNumDataCodewordsL(ver) {
  return Math.floor(getNumRawDataModules(ver) / 8) - ECC_CODEWORDS_L[ver] * NUM_BLOCKS_L[ver];
}

function appendBits(val, len, bits) {
  for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
}

function alignmentPositions(ver) {
  if (ver === 1) return [];
  const n = Math.floor(ver / 7) + 2;
  const step = Math.ceil((ver * 4 + 4) / (n * 2 - 2)) * 2;
  const res = [6];
  for (let pos = ver * 4 + 10; res.length < n; pos -= step) res.splice(1, 0, pos);
  return res;
}

export function encodeQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let ver = 1;
  let dataBits = [];
  for (; ver <= 18; ver++) {
    const ccLen = ver < 10 ? 8 : 16;
    const capBits = getNumDataCodewordsL(ver) * 8;
    const needBits = 4 + ccLen + bytes.length * 8;
    if (needBits <= capBits) {
      dataBits = [];
      appendBits(0b0100, 4, dataBits);
      appendBits(bytes.length, ccLen, dataBits);
      for (const b of bytes) appendBits(b, 8, dataBits);
      appendBits(0, Math.min(4, capBits - dataBits.length), dataBits);
      while (dataBits.length % 8 !== 0) dataBits.push(0);
      for (let pad = 0xec; dataBits.length < capBits; pad ^= 0xec ^ 0x11) {
        appendBits(pad, 8, dataBits);
      }
      break;
    }
  }
  if (ver > 18) throw new Error('Text too long for QR matrix');

  const dataCw = new Uint8Array(dataBits.length / 8);
  for (let i = 0; i < dataCw.length; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | dataBits[i * 8 + j];
    dataCw[i] = b;
  }

  const numBlocks = NUM_BLOCKS_L[ver];
  const blockEccLen = ECC_CODEWORDS_L[ver];
  const rawCodewords = Math.floor(getNumRawDataModules(ver) / 8);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);
  const rsDiv = rsDivisor(blockEccLen);
  const blocks = [];
  let k = 0;
  for (let i = 0; i < numBlocks; i++) {
    const dat = dataCw.subarray(k, k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1));
    k += dat.length;
    const ecc = rsRemainder(dat, rsDiv);
    blocks.push({ datLen: dat.length, ecc, dat });
  }

  const allCw = [];
  for (let i = 0; i < shortBlockLen - blockEccLen + 1; i++) {
    for (let j = 0; j < blocks.length; j++) {
      if (i < blocks[j].datLen) allCw.push(blocks[j].dat[i]);
    }
  }
  for (let i = 0; i < blockEccLen; i++) {
    for (let j = 0; j < blocks.length; j++) allCw.push(blocks[j].ecc[i]);
  }

  const size = ver * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));
  const setFunc = (x, y, dark) => { modules[y][x] = dark ? 1 : 0; isFunc[y][x] = 1; };

  for (let i = 0; i < size; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }
  const drawFinder = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < size && y >= 0 && y < size) {
          const d = Math.max(Math.abs(dx), Math.abs(dy));
          setFunc(x, y, d !== 2 && d !== 4);
        }
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  const align = alignmentPositions(ver);
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) setFunc(align[i] + dx, align[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) { setFunc(8, i, false); setFunc(i, 8, false); }
  }
  for (let i = size - 8; i < size; i++) { setFunc(8, i, false); setFunc(i, 8, false); }
  setFunc(8, size - 8, true);

  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
    const vBits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunc[y][x] && bitIdx < allCw.length * 8) {
          modules[y][x] = (allCw[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
      }
    }
  }

  const mask = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (!isFunc[y][x] && ((x + y) % 2 === 0)) modules[y][x] ^= 1;
    }
  }
  const data = (1 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >> 9) * 0x537);
  const fBits = ((data << 10) | rem) ^ 0x5412;
  for (let i = 0; i <= 5; i++) setFunc(8, i, ((fBits >> i) & 1) !== 0);
  setFunc(8, 7, ((fBits >> 6) & 1) !== 0);
  setFunc(8, 8, ((fBits >> 7) & 1) !== 0);
  setFunc(7, 8, ((fBits >> 8) & 1) !== 0);
  for (let i = 9; i < 15; i++) setFunc(14 - i, 8, ((fBits >> i) & 1) !== 0);
  for (let i = 0; i < 8; i++) setFunc(size - 1 - i, 8, ((fBits >> i) & 1) !== 0);
  for (let i = 8; i < 15; i++) setFunc(8, size - 15 + i, ((fBits >> i) & 1) !== 0);

  return { size, modules };
}

/**
 * 使用 UTF-8 上下半块字符（█ ▀ ▄ ' '）渲染紧凑终端二维码。
 * 默认反转色（暗色终端上白底黑码，手机扫码识别率最高）。
 */
export function renderQrTerminal(text, { title = '', margin = 2, invert = true } = {}) {
  const { size, modules } = encodeQrMatrix(text);
  const total = size + margin * 2;
  const isDark = (x, y) => {
    const mx = x - margin;
    const my = y - margin;
    const bit = (mx >= 0 && my >= 0 && mx < size && my < size) ? modules[my][mx] === 1 : false;
    return invert ? !bit : bit;
  };
  const lines = [];
  if (title) lines.push(title);
  for (let y = 0; y < total; y += 2) {
    let row = '';
    for (let x = 0; x < total; x++) {
      const top = isDark(x, y);
      const bot = (y + 1 < total) ? isDark(x, y + 1) : invert;
      if (top && bot) row += '█';
      else if (top && !bot) row += '▀';
      else if (!top && bot) row += '▄';
      else row += ' ';
    }
    lines.push(row);
  }
  lines.push(`URI: ${text}`);
  return lines.join('\n');
}
