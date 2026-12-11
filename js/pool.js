/* 卡池访问层：全项目唯一的取数入口。
 *
 * 【契约】任何模块都不许直接碰 pool_core.json 的列数组，一律走本文件的函数。
 *   取数：appidAt(i) relAt(i) posAt(i) negAt(i) priceAt(i) discountAt(i)
 *         tierAt(i) flagsAt(i) ownersAt(i) rarityAt(i) nameAt(i) imgAt(i) yearAt(i)
 *   反查：idxOfAppid(appid) → i（找不到 -1）
 *   集合：byRarity[t] 是 Uint32Array，元素是卡池下标
 *   就绪：ready() namesReady() imgReady()
 *   加载：load(loaderFn) → Promise；loaderFn(segName) → Promise<string>
 *
 * 【为什么这样设计】底层存什么格式是可替换的。这轮用「列式明文 JSON + 名字文本块」，
 * 将来若真机首屏 > 800ms 要换二进制 bin，只改本文件，其它模块一行不动。
 *
 * 【存档稳定性】i（卡池下标）就是 appid 升序位序 —— 构建脚本断言 appid 严格升序，
 * 所以 owned 位图的第 i 位永远对应同一个 appid。池子增删游戏会让位序平移，
 * 因此存档必须带 appidHash，不匹配时 fail-closed 而不是静默错位。
 *
 * 【稀有度规则】评测档与价格档取高（价格升档），免费与「？」不参与价格升档：
 *   评测：≥10000 UR / ≥1000 SSR / ≥100 SR / ≥1 R / 0 N
 *   价格：≥¥500 UR / ≥¥250 SSR / ≥¥120 SR / ≥¥60 R
 *   被价格顶上来的卡打 TOLL 标记，卡面给「天价」角标，保住 UR 的「神作」语义。
 */
(function () {
  'use strict';

  const RARITY = ['?', 'N', 'R', 'SR', 'SSR', 'UR'];
  const R = { '?': 0, N: 1, R: 2, SR: 3, SSR: 4, UR: 5 };
  const FLAG = { est: 1, cn: 2, dlc: 4, free: 8 };

  /* 每段两个形态：
   *   .js   —— (window.__POOL_SEG__=window.__POOL_SEG__||{}).<key>=<JSON 字符串>
   *            ★ 运行时唯一可用形态。TapTap H5 是 file:// 协议，fetch/XHR 被 CORS 拦，
   *            但 <script src> 同目录放行（SHELLBREAK 630 文件 / EVE-IDLE 1144 文件已上线验证）。
   *   .json/.txt —— 明文，给 Node 侧工具与人工排查用，不参与运行时加载。
   * 实测（headless Chrome file://，不带 allow-file-access）：core 下载 41ms + JSON.parse 13ms
   * = 首屏 54ms；names 30ms；img 3ms；全部就绪 94ms，heap 22MB。 */
  const SEG = {
    meta: { key: 'meta', file: 'pool_meta.js', plain: 'pool_meta.json' },
    core: { key: 'core', file: 'pool_core.js', plain: 'pool_core.json' },
    names: { key: 'names', file: 'pool_names.js', plain: 'pool_names.txt' },
    img: { key: 'img', file: 'pool_img.js', plain: 'pool_img.json' },
    aliases: { key: 'aliases', file: 'pool_aliases.js', plain: 'pool_aliases.json' },
  };
  const COL = ['appid', 'rel', 'pos', 'neg', 'price', 'disc', 'tier', 'flags', 'owners'];

  const REL_MIN = 631152000;    // 1990-01-01
  const REL_MAX = 4102444800;   // 2100-01-01
  const PRICE_CAP = 64800;      // ¥648 封顶，防钓鱼价炸产能

  /* 每张卡的固定 11 位交换码。仿射置换把 AppID 一一映射到 10^11 个代码，
   * 单个目标码的盲猜概率为 1 / 100,000,000,000；可逆映射避免保存 17 万条码表。 */
  const EXCHANGE_MOD = 100000000000n;
  const EXCHANGE_A = 73928473721n; // 与 10^11 互质
  const EXCHANGE_B = 49136092113n;
  function modInverse(a, m) {
    let r0 = a, r1 = m, s0 = 1n, s1 = 0n;
    while (r1 !== 0n) {
      const q = r0 / r1;
      [r0, r1] = [r1, r0 - q * r1];
      [s0, s1] = [s1, s0 - q * s1];
    }
    return ((s0 % m) + m) % m;
  }
  const EXCHANGE_A_INV = modInverse(EXCHANGE_A, EXCHANGE_MOD);

  /* 价格档阈值（分），用于「价格升档」 */
  const PRICE_TIER = [6000, 12000, 25000, 50000]; // R / SR / SSR / UR 的下限

  let base = 'data/';
  function configure(o) { if (o && o.base != null) base = o.base; }

  const st = {
    loading: null,
    ready: false,
    namesReady: false,
    imgReady: false,
    N: 0,
    cols: null,
    rarity: null,       // Uint8Array(N) 稀有度下标
    toll: null,         // Uint8Array(N) 1=因价格升档（天价）
    year: null,         // Uint16Array(N) UTC 年；0=无日期或越界
    byRarity: null,     // Array(6) of Uint32Array
    rarityCount: null,  // Array(6) 数量
    nameBlob: null,
    nameOverrides: Object.create(null),
    nameOff: null,      // Uint32Array(N+1)
    imgMap: null,       // Map<idx, hash>
    hasImg: null,       // Uint8Array((N+7)>>3)
    meta: null,
    namesLoading: null,
    imgLoading: null,
    namesCbs: [],
    imgCbs: [],
  };

  /* ---------- 取数（唯一入口） ---------- */
  const appidAt = (i) => st.cols.appid[i];
  const relAt = (i) => st.cols.rel[i];
  const posAt = (i) => st.cols.pos[i];
  const negAt = (i) => st.cols.neg[i];
  const reviewAt = (i) => st.cols.pos[i] + st.cols.neg[i];
  const priceAt = (i) => st.cols.price[i];
  const discountAt = (i) => st.cols.disc[i];
  const tierAt = (i) => st.cols.tier[i];
  const flagsAt = (i) => st.cols.flags[i];
  const ownersAt = (i) => st.cols.owners[i];
  const rarityAt = (i) => st.rarity[i];
  /* 【命名陷阱】rarityNameAt 取的是「卡下标 i」，返回该卡的档位名；
   * 想按档位值（0..5）取名字用 tierName(t)。原先叫 rarityName(i)，和 rarityAt(i) 太像，
   * 实测连自己都会误传档位值进去（rarityName(5) 得到的是「第 5 张卡的档位」而不是 UR）。 */
  const rarityNameAt = (i) => RARITY[st.rarity[i]];
  const tierName = (t) => RARITY[t] || '?';
  const isToll = (i) => st.toll[i] === 1;
  const yearAt = (i) => st.year[i];
  const priceYuan = (i) => st.cols.price[i] / 100;
  const hasImgAt = (i) => (st.hasImg[i >> 3] >> (i & 7)) & 1;
  const imgAt = (i) => (st.imgMap ? st.imgMap.get(i) || null : null);

  /* 拥有者数：SteamSpy 分桶码，码表来自 tools/merge_pool_v2.cjs 的 OT 数组，0 = 无数据。
   * 只存了分桶（1 字节）而不是精确值，省 3 字节/条；详情页展示成「5000 万+」这种区间说法。 */
  const OWN_LABEL = ['未知', '2 万+', '5 万+', '10 万+', '20 万+', '50 万+',
    '100 万+', '200 万+', '500 万+', '1000 万+', '2000 万+', '5000 万+', '1 亿+'];
  const ownersLabelAt = (i) => OWN_LABEL[st.cols.owners[i]] || '未知';
  /* 好评率：41.7% 的卡没有评价数，必须返回 null 让 UI 显示「评价不足」而不是 0% */
  const reviewRatioAt = (i) => {
    const n = st.cols.pos[i] + st.cols.neg[i];
    return n > 0 ? st.cols.pos[i] / n : null;
  };

  /* 名字：未就绪返回 null，UI 应显示占位而不是空串 */
  function nameAt(i) {
    if (i < 0 || i >= st.N) return null;
    if (!st.namesReady) return null;
    let a = st.nameOff[i], b = st.nameOff[i + 1];
    // off[i+1] 指向「下一段的起点」，比本段末尾多一个分隔符。
    // 最后一条没有分隔符，所以要判断而不是无脑 -1。
    if (st.nameBlob.charCodeAt(b - 1) === st.sepCode) b--;
    // 源数据里有 0.19% 的名字首/尾带空格（实测尾部 260 条、首部 120 条），
    // 只砍分隔符会把 "Disciples II: Rise of the Elves " 这种原样上屏。
    // 用 charCode 循环而不是 trim()：无分配，干净名字只多一次比较。
    while (a < b) {
      const c = st.nameBlob.charCodeAt(a);
      if (c === 32 || c === 9) a++; else break;
    }
    while (b > a) {
      const c = st.nameBlob.charCodeAt(b - 1);
      if (c === 32 || c === 9 || c === 13) b--; else break;
    }
    const original = st.nameBlob.substring(a, b);
    return st.nameOverrides[st.cols.appid[i]] || original;
  }

  /* appid → 下标：二分（appid 严格升序，构建时断言） */
  function exchangeCodeAt(i) {
    if (!st.ready || i < 0 || i >= st.N) return null;
    const id = BigInt(st.cols.appid[i]);
    return ((id * EXCHANGE_A + EXCHANGE_B) % EXCHANGE_MOD)
      .toString().padStart(11, '0');
  }
  function idxFromExchangeCode(code) {
    const s = String(code == null ? '' : code).trim();
    if (!/^\d{11}$/.test(s)) return -1;
    const value = BigInt(s);
    const delta = (value - EXCHANGE_B + EXCHANGE_MOD) % EXCHANGE_MOD;
    const id = (delta * EXCHANGE_A_INV) % EXCHANGE_MOD;
    if (id > BigInt(Number.MAX_SAFE_INTEGER)) return -1;
    return idxOfAppid(Number(id));
  }

  function idxOfAppid(id) {
    if (!st.ready) return -1;
    const a = st.cols.appid;
    let lo = 0, hi = st.N - 1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      const v = a[m];
      if (v === id) return m;
      if (v < id) lo = m + 1; else hi = m - 1;
    }
    return -1;
  }

  /* ---------- 稀有度预计算 ---------- */
  function rarityOfRaw(tier, pos, neg, price) {
    if (tier === 2) return 0;
    const n = pos + neg;
    let b = n >= 10000 ? 5 : n >= 1000 ? 4 : n >= 100 ? 3 : n >= 1 ? 2 : 1;
    if (price > 0) {
      let pt = 0;
      if (price >= PRICE_TIER[3]) pt = 5;
      else if (price >= PRICE_TIER[2]) pt = 4;
      else if (price >= PRICE_TIER[1]) pt = 3;
      else if (price >= PRICE_TIER[0]) pt = 2;
      if (pt > b) return ~pt;   // 取反表示「被价格顶上来的」，供 toll 标记
    }
    return b;
  }

  function buildDerived() {
    const N = st.N;
    const c = st.cols;
    const rarity = new Uint8Array(N);
    const toll = new Uint8Array(N);
    const year = new Uint16Array(N);
    const hasImg = new Uint8Array((N + 7) >> 3);
    const cnt = [0, 0, 0, 0, 0, 0];

    for (let i = 0; i < N; i++) {
      const rv = rarityOfRaw(c.tier[i], c.pos[i], c.neg[i], c.price[i]);
      if (rv < 0) { rarity[i] = ~rv; toll[i] = 1; } else { rarity[i] = rv; }
      cnt[rarity[i]]++;
      const rel = c.rel[i];
      if (rel >= REL_MIN && rel <= REL_MAX) {
        year[i] = new Date(rel * 1000).getUTCFullYear();
      }
    }
    // 两遍填 byRarity（先计数再填，避免 20 万次 push）
    const byRarity = [];
    for (let t = 0; t < 6; t++) byRarity.push(new Uint32Array(cnt[t]));
    const fill = [0, 0, 0, 0, 0, 0];
    for (let i = 0; i < N; i++) byRarity[rarity[i]][fill[rarity[i]]++] = i;

    st.rarity = rarity; st.toll = toll; st.year = year; st.hasImg = hasImg;
    st.byRarity = byRarity; st.rarityCount = cnt;
    return { cnt };
  }

  /* ---------- 加载 ---------- */
  /* 三级装载，按环境自动选择，代码不变：
   *   ① 已内联  window.__POOL_SEG__[key] 有值 —— 单文件包或前一轮已加载，直接命中
   *   ② script 注入 —— TapTap H5（file://）的唯一可行路径
   *   ③ fetch 兜底 —— Node / HTTP 环境（浏览器 file:// 下不会被走到）
   * 顺序是「先易后难」，同一段不会重复请求（inflight 去重）。 */
  const inflight = Object.create(null);

  function injectScript(seg) {
    if (inflight[seg.key]) return inflight[seg.key];
    const p = new Promise((res, rej) => {
      if (typeof document === 'undefined' || !document.head) {
        rej(new Error('无 document，无法注入脚本：' + seg.file)); return;
      }
      const w = window;
      w.__POOL_SEG__ = w.__POOL_SEG__ || {};
      const s = document.createElement('script');
      s.src = base + seg.file;
      s.async = false;
      s.charset = 'utf-8';
      s.onload = () => {
        const v = w.__POOL_SEG__[seg.key];
        if (v == null) rej(new Error('段 ' + seg.file + ' 已加载但未写入 __POOL_SEG__.' + seg.key +
          '（重跑 tools/build-pool-split.cjs）'));
        else res(v);
      };
      s.onerror = () => rej(new Error('装载失败 ' + s.src + '（检查文件是否存在、路径是否相对 index.html）'));
      document.head.appendChild(s);
    });
    inflight[seg.key] = p;
    p.catch(() => { delete inflight[seg.key]; });   // 失败可重试
    return p;
  }

  function defaultLoader(seg) {
    const w = typeof window !== 'undefined' ? window : null;
    if (w && w.__POOL_SEG__ && w.__POOL_SEG__[seg.key] != null) {
      return Promise.resolve(w.__POOL_SEG__[seg.key]);
    }
    if (w && typeof document !== 'undefined' && document.head) return injectScript(seg);
    const url = base + seg.plain;
    if (typeof fetch !== 'function') {
      return Promise.reject(new Error('此环境无 document 也无 fetch，需传入自定义 loader：' + seg.file));
    }
    return fetch(url).then((r) => {
      if (!r.ok) throw new Error('装载失败 ' + url + ' HTTP ' + r.status);
      return r.text();
    });
  }

  function load(loader) {
    if (st.ready) return Promise.resolve(api);
    if (st.loading) return st.loading;
    const L = loader || defaultLoader;
    st.loading = Promise.resolve(L(SEG.meta))
      .then((metaTxt) => { try { st.meta = JSON.parse(metaTxt); } catch (e) { st.meta = null; } },
        () => { st.meta = null; })
      .then(() => L(SEG.core))
      .then((coreTxt) => {
        const cols = JSON.parse(coreTxt);
        for (const k of COL) {
          if (!cols[k] || cols[k].length === undefined) throw new Error('卡池缺列 ' + k);
        }
        const N = cols.appid.length;
        for (const k of COL) {
          if (cols[k].length !== N) {
            throw new Error('卡池列长不一致 ' + k + '=' + cols[k].length + ' 期望 ' + N +
              '（若刚改过源数据，重跑 tools/build-pool-split.cjs）');
          }
        }
        // appid 严格升序是存档位图的前提
        for (let i = 1; i < N; i++) {
          if (cols.appid[i] <= cols.appid[i - 1]) {
            throw new Error('卡池 appid 非严格升序 @' + i + '：' + cols.appid[i - 1] + '→' + cols.appid[i] +
              '。存档位图按升序位序存，必须重跑构建脚本');
          }
        }
        st.cols = cols; st.N = N;
        st.ready = true;
        const d = buildDerived();
        return d;
      });
    return st.loading;
  }

  function loadNames(loader) {
    if (st.namesReady) return Promise.resolve(true);
    if (st.namesLoading) return st.namesLoading;
    const L = loader || defaultLoader;
    st.namesLoading = Promise.all([
      Promise.resolve().then(() => L(SEG.names)),
      Promise.resolve().then(() => L(SEG.aliases)).catch(() => null),
    ]).then(([txt, aliasesTxt]) => {
      const N = st.N;
      const sep = st.meta && st.meta.sep === '\\u0001' ? '\u0001' : '\n';
      const off = new Uint32Array(N + 1);
      let p = 0;
      for (let i = 0; i < N; i++) {
        off[i] = p;
        const j = txt.indexOf(sep, p);
        p = j < 0 ? txt.length : j + 1;
      }
      off[N] = txt.length;
      st.nameBlob = txt;
      try { st.nameOverrides = JSON.parse(aliasesTxt || '{}') || Object.create(null); }
      catch (_) { st.nameOverrides = Object.create(null); }
      st.nameOff = off; st.sepCode = sep.charCodeAt(0); st.namesReady = true;
      const cbs = st.namesCbs; st.namesCbs = [];
      for (const cb of cbs) { try { cb(); } catch (e) { console.warn(e); } }
      return true;
    });
    return st.namesLoading;
  }

  function loadImg(loader) {
    if (st.imgReady) return Promise.resolve(true);
    if (st.imgLoading) return st.imgLoading;
    const L = loader || defaultLoader;
    st.imgLoading = Promise.resolve(L(SEG.img)).then((txt) => {
      const pairs = JSON.parse(txt);
      const m = new Map();
      for (let k = 0; k < pairs.length; k += 2) m.set(pairs[k], pairs[k + 1]);
      st.imgMap = m; st.imgReady = true;
      /* 【必须在这里填 hasImg 位图】buildDerived 只分配了数组、没有数据可填（那时 img 段还没加载）。
       * 曾经漏了这一步，导致 hasImgAt() 永远返回 0 —— 详情页据此判断「有没有封面」会全判无封面。 */
      const bm = st.hasImg;
      for (const i of m.keys()) bm[i >> 3] |= 1 << (i & 7);
      const cbs = st.imgCbs; st.imgCbs = [];
      for (const cb of cbs) { try { cb(); } catch (e) { console.warn(e); } }
      return true;
    });
    return st.imgLoading;
  }

  function onNames(cb) { if (st.namesReady) { cb(); return; } st.namesCbs.push(cb); }
  function onImg(cb) { if (st.imgReady) { cb(); return; } st.imgCbs.push(cb); }

  /* 封面 URL。img 字段是相对路径，两种形态都实测可用（HTTP 200）：
   *   老格式 "header.jpg" / "capsule_231x87.jpg"（无 hash 目录）
   *   新格式 "{sha1}/header.jpg" / "{sha1}/header_alt_assets_0.jpg"
   * 统一走 shared.akamai.steamstatic.com/store_item_assets/steam/apps/{appid}/{相对路径}。
   * 【铁律】列表/图鉴不加载封面 —— 20,966 张会同时打爆 CDN 与图片解码线程，只在详情页取。 */
  const CDN = 'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/';

  function imgUrlAt(i) {
    if (!st.ready) return null;
    const p = imgAt(i);
    if (!p) return null;
    return CDN + st.cols.appid[i] + '/' + p;
  }

  /* 展示位专用：img 段只覆盖了 10.6% 的卡（采集漏了，不是真没图）。
   * 2026-12-09 抽样实测（各价格档随机 40 张「无 img 记录」的卡，HEAD {appid}/header.jpg）：
   *   ≥¥500 70% / ¥250-500 57% / ¥120-250 75% / ¥60-120 88% / <¥60 57% 返回 200。
   * 所以无记录时也拼老格式 header.jpg —— 命中就白得一张封面，不命中由 <img> onerror 兜底。
   * 注意：只有展示位/详情页这类「一格一张」的地方可以用，图鉴列表仍然禁止批量取图。 */
  function coverUrlAt(i) {
    if (!st.ready) return null;
    const u = imgUrlAt(i);
    if (u) return u;
    /* img 段就绪前不许猜：有 hash 目录的卡（如影之刃零 4115450）老格式 header.jpg 是 404，
     * 抢先猜一次就会被 UI 记进「404 黑名单」，之后图片段到了也救不回来。等就绪再给。 */
    if (!st.imgReady) return null;
    return CDN + st.cols.appid[i] + '/header.jpg';
  }

  /* 存档指纹：appid 集合变了就变。用首尾+稀疏采样+总数做轻量 hash。 */
  function appidHash() {
    const a = st.cols.appid, N = st.N;
    let h = 2166136261 >>> 0;
    const mix = (v) => { h ^= v & 0xffffffff; h = Math.imul(h, 16777619) >>> 0; };
    mix(N);
    const step = Math.max(1, Math.floor(N / 512));
    for (let i = 0; i < N; i += step) mix(a[i]);
    mix(a[N - 1]);
    return (h >>> 0).toString(36);
  }

  function stats() {
    const out = { N: st.N, ready: st.ready, namesReady: st.namesReady, imgReady: st.imgReady };
    if (st.rarityCount) {
      out.byRarity = {};
      for (let t = 0; t < 6; t++) out.byRarity[RARITY[t]] = st.rarityCount[t];
    }
    return out;
  }

  const api = {
    RARITY, R, FLAG, SEG, COL, PRICE_CAP, PRICE_TIER,
    configure, load, loadNames, loadImg, onNames, onImg, defaultLoader,
    ready: () => st.ready,
    namesReady: () => st.namesReady,
    imgReady: () => st.imgReady,
    count: () => st.N,
    meta: () => st.meta,
    cols: () => st.cols,
    rarityArr: () => st.rarity,
    tollArr: () => st.toll,
    yearArr: () => st.year,
    byRarity: () => st.byRarity,
    rarityCount: () => st.rarityCount,
    appidAt, relAt, posAt, negAt, reviewAt, priceAt, priceYuan, discountAt,
    tierAt, flagsAt, ownersAt, ownersLabelAt, reviewRatioAt, rarityAt, rarityNameAt, tierName,
    isToll, yearAt, hasImgAt, imgAt, imgUrlAt, coverUrlAt,
    nameAt, idxOfAppid, exchangeCodeAt, idxFromExchangeCode, appidHash, stats, rarityOfRaw,
  };

  window.SC = window.SC || {};
  window.SC.pool = api;
})();
