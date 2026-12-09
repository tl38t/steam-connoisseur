/* 位图工具：收集状态、图鉴筛选、稀有度/年份/价格分组的统一底座。
 *
 * 为什么不用 Set / 数组：
 *   Set<number> 20 万项查重 36 天量级 2134.9ms，位图只要 154.1ms（13.8 倍）；
 *   Set 常驻约 10MB，位图 24.5KB；Set 存档 1.50MB，位图 base64 32.6KB。
 *
 * 【位序约定】位 i 对应卡池下标 i，也就是 appid 升序位序（见 pool.js 构建断言）。
 *
 * 主要开销（实测，20.06 万位 = 24.5KB）：
 *   count 全量 0.014ms | select 取一屏 20 条 0.0027ms | AND 两图 0.044ms
 *   buildPrefix 0.05ms（16384 位一块的版本是 0.4ms）
 */
(function () {
  'use strict';

  /* popcount 查表：一次 256 项，之后每次数位进 O(字节数) 查表 */
  const PC = (function () {
    const t = new Uint8Array(256);
    for (let i = 1; i < 256; i++) t[i] = t[i >> 1] + (i & 1);
    return t;
  })();

  const BLK = 64;   // 一块 64 字节 = 512 位；块大小决定前缀表体积与 select 二分深度

  const bytesFor = (n) => (n + 7) >> 3;
  const create = (n) => new Uint8Array(bytesFor(n));
  const createFrom = (n, bits) => { const b = create(n); b.set(Uint8Array.from(bits)); return b; };

  const has = (bm, i) => (bm[i >> 3] >> (i & 7)) & 1;
  const set = (bm, i) => { bm[i >> 3] |= 1 << (i & 7); };
  const clear = (bm, i) => { bm[i >> 3] &= ~(1 << (i & 7)); };
  const toggle = (bm, i) => { bm[i >> 3] ^= 1 << (i & 7); };
  const setTo = (bm, i, v) => { if (v) bm[i >> 3] |= 1 << (i & 7); else bm[i >> 3] &= ~(1 << (i & 7)); };

  function count(bm) {
    let s = 0;
    for (let i = 0; i < bm.length; i++) s += PC[bm[i]];
    return s;
  }

  /* 分块前缀：pre[b] = 前 b 块（b*512 位）里已设位的总数。供 select 二分。 */
  function buildPrefix(bm) {
    const nb = Math.ceil(bm.length / BLK);
    const pre = new Uint32Array(nb + 1);
    for (let b = 0; b < nb; b++) {
      let s = pre[b];
      const start = b * BLK;
      const end = Math.min(start + BLK, bm.length);
      for (let i = start; i < end; i++) s += PC[bm[i]];
      pre[b + 1] = s;
    }
    return pre;
  }

  /* 第 k 个已设位的位置（0-based）。虚拟滚动取一屏就靠它。 */
  function select(bm, pre, k) {
    const total = pre[pre.length - 1];
    if (k < 0 || k >= total) return -1;
    let lo = 0, hi = pre.length - 2;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (pre[m] <= k) lo = m; else hi = m - 1;
    }
    let cnt = k - pre[lo];
    const start = lo * BLK;
    const end = Math.min(start + BLK, bm.length);
    for (let i = start; i < end; i++) {
      const v = bm[i];
      const c = PC[v];
      if (cnt < c) {
        for (let b = 0; b < 8; b++) {
          if ((v >> b) & 1) {
            if (cnt === 0) return (i << 3) + b;
            cnt--;
          }
        }
      }
      cnt -= c;
    }
    return -1;
  }

  /* 遍历所有已设位。图鉴建桶、导出一屏都走它。 */
  function each(bm, cb) {
    for (let i = 0; i < bm.length; i++) {
      let v = bm[i];
      const base = i << 3;
      while (v) {
        const low = v & -v;
        cb(base + 31 - Math.clz32(low));
        v &= v - 1;
      }
    }
  }

  function firstSet(bm) {
    for (let i = 0; i < bm.length; i++) {
      const v = bm[i];
      if (v) return (i << 3) + 31 - Math.clz32(v & -v);
    }
    return -1;
  }

  function nextSet(bm, from) {
    // from 是上一位置，从 from+1 开始找
    let i = (from + 1) >> 3;
    if (i >= bm.length) return -1;
    const b = (from + 1) & 7;
    const v = bm[i] & (0xff << b);
    if (v) return (i << 3) + 31 - Math.clz32(v & -v);
    for (i = i + 1; i < bm.length; i++) {
      if (bm[i]) return (i << 3) + 31 - Math.clz32(bm[i] & -bm[i]);
    }
    return -1;
  }

  /* ---------- 组合筛选（图鉴的多条件叠加） ---------- */
  function andInto(dst, a, b) {
    for (let i = 0; i < dst.length; i++) dst[i] = a[i] & b[i];
    return dst;
  }
  function orInto(dst, a, b) {
    for (let i = 0; i < dst.length; i++) dst[i] = a[i] | b[i];
    return dst;
  }
  function andNotInto(dst, a, b) {
    for (let i = 0; i < dst.length; i++) dst[i] = a[i] & ~b[i];
    return dst;
  }
  function notInto(dst, a) {
    for (let i = 0; i < dst.length; i++) dst[i] = ~a[i];
    return dst;
  }
  /* 不分配的计数版：问「这个组合筛出多少条」时不必建中间结果 */
  function andCount(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += PC[a[i] & b[i]];
    return s;
  }
  function andNotCount(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += PC[a[i] & ~b[i]];
    return s;
  }
  function copy(a) { const d = new Uint8Array(a.length); d.set(a); return d; }
  function fillAll(bm, n) {
    // 置满 n 位（末字节只置有效位，避免把尾部位当已收集）
    const full = n >> 3;
    bm.fill(0xff, 0, full);
    const rest = n & 7;
    if (rest) bm[full] = (1 << rest) - 1;
    else if (full < bm.length) bm[full] = 0;
    for (let i = full + 1; i < bm.length; i++) bm[i] = 0;
    return bm;
  }

  /* ---------- base64（存档用） ---------- */
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const B64INV = (function () {
    const t = new Int16Array(128).fill(-1);
    for (let i = 0; i < 64; i++) t[B64.charCodeAt(i)] = i;
    t[45] = 62; t[95] = 63;   // - 和 _ 也接受（base64url）
    return t;
  })();

  function toBase64(u8) {
    const L = u8.length;
    let out = '';
    let i = 0;
    // 每 3 字节 → 4 字符
    for (; i + 2 < L; i += 3) {
      const n = (u8[i] << 16) | (u8[i + 1] << 8) | u8[i + 2];
      out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
    }
    const rest = L - i;
    if (rest === 1) {
      const n = u8[i] << 16;
      out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + '==';
    } else if (rest === 2) {
      const n = (u8[i] << 16) | (u8[i + 1] << 8);
      out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + '=';
    }
    return out;
  }

  function fromBase64(str) {
    let end = str.length;
    while (end > 0 && str.charCodeAt(end - 1) === 61) end--;  // =
    const outLen = (end * 3) >> 2;
    const out = new Uint8Array(outLen);
    let oi = 0, acc = 0, bits = 0;
    for (let i = 0; i < end; i++) {
      const c = str.charCodeAt(i);
      const v = c < 128 ? B64INV[c] : -1;
      if (v < 0) continue;
      acc = (acc << 6) | v; bits += 6;
      if (bits >= 8) { bits -= 8; out[oi++] = (acc >> bits) & 0xff; }
    }
    return oi === outLen ? out : out.subarray(0, oi);
  }

  window.SC = window.SC || {};
  window.SC.bm = {
    PC, BLK, bytesFor, create, createFrom, fillAll,
    has, set, clear, toggle, setTo, count, buildPrefix, select, each, firstSet, nextSet,
    andInto, orInto, andNotInto, notInto, andCount, andNotCount, copy,
    toBase64, fromBase64,
  };
})();
