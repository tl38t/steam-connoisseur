/* 卡包定义与抽取。不做记账 —— 币和收藏由 economy.js 管。
 *
 * 【卡的身份是「卡池下标 i」】不是 card 对象、不是 appid。
 *   i 就是 appid 升序位序（见 pool.js），位图、存档、展示位全用它。
 *   取数一律走 SC.pool.xxxAt(i)，本文件不碰列数组。
 *
 * 【抽取模型】档位权重 × 档内均匀。
 *   TIER_WEIGHT 按稀有度下标 [?, N, R, SR, SSR, UR]。
 *   目的：把 UR 从池内 0.85% 压到出率 0.10%，避免头两天凑满顶级卡。
 *   价格升档后 UR 池从 1515 涨到 1707，出率 0.102%。
 *
 * 【包内不重复】用出数缓冲做线性扫描（一包 ≤10 张，零分配），不用 Set。
 *
 * 【单张成本】= 包价 / 张数，重复卡全额返还同样多的币。
 *   所以「单张成本」= 每张新卡的净支出，是调节奏的唯一旋钮（现在是 6 币）。
 */
(function () {
  'use strict';

  const TIER_WEIGHT = [20, 20, 40, 12, 3, 3];   // 下标同 pool.RARITY

  const P = () => window.SC.pool;

  /* 国产位图（构建期生成，见 data/cn_bit.js）。位序同卡池下标 i。
   * 规则：开发商/发行商含中文字符且不含日文假名（剔除东方Project同人）。
   * 独立位图而非卡池 flags：不动 pool_core、不影响存档 appidHash，file:// 下 script 直接加载。 */
  /* 【字段名坑】构建脚本 build 出的 cn_bit.js 用的是 `b64`（tools/rebuild-cn-bit.cjs 的 output），
   * 而 pack_runtime.js 用的是 `bits`。这里两个都接 —— 之前只读 bits，导致 isCN() 恒 false、
   * 国产包候选池为空（抽不出任何卡），因为包要 500 款才显示，一直没被发现。 */
  function cnBits() {
    const b = window.__CN_BIT__;
    const s = b && (b.bits || b.b64);
    if (!s) return null;
    if (!cnBits.cache) {
      const raw = atob(s);
      const arr = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
      cnBits.cache = { bytes: arr, size: b.size };
    }
    return cnBits.cache;
  }
  function isCN(i) {
    const b = cnBits();
    return !!(b && b.size > i && (b.bytes[i >> 3] & (1 << (i & 7))));
  }

  /* 类型包位图（构建期生成，见 data/pack_runtime.js，由 build-pack-bits.cjs 产出）。
   * 40 个标签包各占 bytePerPack 字节，位序同卡池下标；包之间可重叠。
   * 同样走 atob 同步解码：accept 是同步函数，运行期不能 fetch/.gz 解压。 */
  function typeBits() {
    const b = window.__TYPE_PACKS__;
    if (!b || !b.bits) return null;
    if (!typeBits.cache) {
      const raw = atob(b.bits);
      const arr = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
      typeBits.cache = { bytes: arr, size: b.size, bytePerPack: b.bytePerPack, count: b.count };
    }
    return typeBits.cache;
  }
  function isType(i, p) {
    const b = typeBits();
    return !!(b && b.size > i && b.count > p &&
      (b.bytes[p * b.bytePerPack + (i >> 3)] & (1 << (i & 7))));
  }

  /* 某张卡属于哪几个类型包 —— 详情页「类型」行的数据源。
   * 零新增数据：直接读 40 份位图的同一个 bit（40 次位测试，微秒级），不需要另打包一份「每卡标签」。
   * 排序按包体量升序：小包更「精准」，「沉浸潜行 3,144 款」比「动作 几万款」更能说明这是什么游戏。
   * 一款游戏最多落在 8 个包里（构建期 top8 规则），所以不需要截断。 */
  function typesOf(i) {
    const t = window.__TYPE_PACKS__;
    if (!t || !t.meta) return [];
    const out = [];
    for (let k = 0; k < t.meta.length; k++) {
      if (isType(i, k)) out.push({ id: t.meta[k].id, name: t.meta[k].name, tot: t.meta[k].tot });
    }
    out.sort((a, b) => a.tot - b.tot);
    return out;
  }

  /* ---------- 「已收集该包内容多少款」计数 ---------- */
  /* 用途：类型包 / 国产包的开放门槛不是「总收藏数」，而是「这个包里你已经有多少款」。
   * 算法：包位图 AND 收藏位图 + popcount（bitmap.andCount），40 × 21,658B = 866KB 一次扫完。
   * 缓存键是 eco.ownedCount()：它单调递增（每张新卡 +1，读档时由 BMAPI.count 重算），
   * 所以只在真的收到新卡时才重算一次，渲染路径上只是读缓存。 */
  let ownVer = -1, ownTagCnt = null, ownCNCnt = 0;
  function recountOwned() {
    const eco = window.SC.eco, bm = window.SC.bm;
    const owned = eco && eco.ownedBm ? eco.ownedBm() : null;
    const t = typeBits();
    const arr = (t ? t.count : 40), out = new Array(arr);
    for (let k = 0; k < arr; k++) out[k] = 0;
    let cn = 0;
    if (owned && bm) {
      if (t) {
        const bp = t.bytePerPack, len = Math.min(bp, owned.length);
        const own = owned.subarray(0, len);
        for (let k = 0; k < t.count; k++) {
          out[k] = bm.andCount(t.bytes.subarray(k * bp, k * bp + len), own);
        }
      }
      const c = cnBits();
      if (c) {
        const len = Math.min(c.bytes.length, owned.length);
        cn = bm.andCount(c.bytes.subarray(0, len), owned.subarray(0, len));
      }
    }
    ownTagCnt = out; ownCNCnt = cn;
    return { tag: out, cn };
  }
  function ownedStats() {
    const eco = window.SC.eco;
    const ver = eco ? eco.ownedCount() : 0;
    if (ownVer !== ver || !ownTagCnt) { ownVer = ver; return recountOwned(); }
    return { tag: ownTagCnt, cn: ownCNCnt };
  }

  /* 卡包定义。accept(i) 收卡池下标。
   * 价格一律是 30币/5张 = 6币/张 的倍数关系，改动须同步重算节奏（tools/calib_v3.cjs）。
   *
   * 【两种开放门槛，ownNeed 优先于 unlock】
   *   unlock   = 总收藏数门槛（cjk / r / sr / rare 这类「进度奖励」用）
   *   ownNeed  = 已收集「该包能出的卡」数量门槛（类型包 / 国产包用）
   *   类型包 ownTag = pack_runtime 里的包下标。
   *   为什么类型包要用 ownNeed：40 个包一次性摆出来，玩家不知道该点哪个；
   *   抽够 10 款同类型才开，等于让玩家自己的收藏决定货架，选包变成「我玩什么」而非「我猜什么」。
   */
  const TYPE_UNLOCK_OWNED = 10;
  const PACKS = {
    standard: {
      id: 'standard', name: '标准包', short: '标准',
      desc: '全池 5 张，6 币/张',
      cards: 5, price: 30, unlock: 0,
      accept: null,                                  // null = 全池
    },
    bulk: {
      id: 'bulk', name: '大量包', short: '大量',
      desc: '全池 10 张，6 币/张',
      cards: 10, price: 60, unlock: 100,
      accept: null,
    },
    bulk20: {
      id: 'bulk20', name: '超大量包', short: '超大量',
      desc: '全池 20 张，6 币/张',
      cards: 20, price: 120, unlock: 10000,
      accept: null,
    },
    cjk: {
      id: 'cjk', name: '中文包', short: '中文',
      desc: '只出有官方中文名的游戏，9 币/张，保底 SR',
      cards: 5, price: 45, unlock: 500,
      accept: (i) => !!(P().flagsAt(i) & 2),
      guarantee: 3,
    },
    cn: {
      id: 'cn', name: '国产包', short: '国产',
      desc: '只出中国团队开发的游戏（5,182 款），10 币/张，保底 SR',
      cards: 5, price: 50, unlock: 0, ownNeed: 1, ownSrc: 'cn',
      accept: isCN,
      guarantee: 3,
    },
    /* 定向包：单价高于标准包，换来「抽到的一定在目标档以上」。
     * 实测（tools/sim_packs.cjs）：它们的「每张新卡币成本」始终高于标准包，
     * 所以定位是「省操作 / 定向补图鉴」，不是省时间 —— 别指望它加速主线。
     *
     * 【门槛阶梯 2026-12-09】优质 1,000 → 精选 10,000 → 稀有 100,000。
     * 三档必须与单价同向递增；原来是 8,000 / 70,000 / 50,000，精选反而比稀有更晚解锁（倒挂）。
     * 粗算玩家节奏：约 1,025 款/小时 ⇒ 优质 ~1h、精选 ~10h、稀有 ~4 天。 */
    r: {
      id: 'r', name: '优质包', short: '优质',
      desc: '只出 R 及以上，40 币 3 张，中档定向',
      cards: 3, price: 40, unlock: 1000,
      accept: (i) => P().rarityAt(i) >= 2,
    },
    sr: {
      id: 'sr', name: '精选包', short: '精选',
      desc: '只出 SR 及以上，60 币 3 张，稀有档定向',
      cards: 3, price: 60, unlock: 10000,
      accept: (i) => P().rarityAt(i) >= 3,
    },
    rare: {
      id: 'rare', name: '稀有包', short: '稀有',
      desc: '单抽 SSR 及以上，60 币/张，赌 UR',
      cards: 1, price: 60, unlock: 100000,
      accept: (i) => P().rarityAt(i) >= 4,
      guarantee: 4,
    },
    newcard: {
      id: 'newcard', name: '必得包', short: '必得',
      desc: '5 款未收集游戏；未收集数量不足 5 款时暂不可开启',
      cards: 5, price: 0, unlock: 999999, notForSale: true,
      accept: null, newOnly: true,
    },
    super: {
      id: 'super', name: '超得包', short: '超得',
      desc: '5 款 SSR/UR 游戏，至少 1 款 UR',
      cards: 5, price: 0, unlock: 999999, notForSale: true,
      accept: (i) => P().rarityAt(i) >= 4,
      guarantee: 5,
    },
    legend: {
      id: 'legend', name: '名人包', short: '名人',
      desc: '单抽必出 UR，里程碑免费发放，不出售',
      cards: 1, price: 0, unlock: 999999, notForSale: true,
      accept: (i) => P().rarityAt(i) === 5,
      guarantee: 5,
    },
  };

  /* 40 个类型包：元数据来自 pack_runtime.js（标签并集，包之间可重叠）。
   * 没加载位图时静默不注册，游戏其余功能不受影响（旧缓存/直接开 packs.js 也能跑）。
   * 12 币/张，高于标准包的 6 币/张，价值在「只出某类」；无保底。
   * 开放门槛：已收集该类型 ≥ TYPE_UNLOCK_OWNED 款（ownNeed + ownTag）。 */
  {
    const t = window.__TYPE_PACKS__;
    if (t && t.meta) for (let k = 0; k < t.meta.length; k++) {
      const m = t.meta[k];
      if (PACKS[m.id]) continue;
      PACKS[m.id] = {
        id: m.id, name: m.name, short: m.name, type: 'tag', group: m.group,
        desc: '只出「' + m.name + '」类游戏 · ' + m.tot.toLocaleString('en-US') +
              ' 款 · UR ' + m.urRate + '%',
        cards: 5, price: 60, unlock: 0, ownNeed: TYPE_UNLOCK_OWNED, ownTag: k,
        accept: ((j) => (i) => isType(i, j))(k),
      };
    }
  }

  /* 单个包此刻是否开放：ownNeed 走「包内已收集数」，否则走总收藏数 */
  function packUnlocked(p, ownedCount, stats) {
    if (p.ownNeed != null) {
      const n = p.ownSrc === 'cn' ? stats.cn : stats.tag[p.ownTag] || 0;
      return n >= p.ownNeed;
    }
    return ownedCount >= p.unlock;
  }

  function packsFor(ownedCount) {
    const stats = ownedStats();
    const out = [];
    for (const id in PACKS) {
      const p = PACKS[id];
      if (p.notForSale) continue;
      out.push(Object.assign({ unlocked: packUnlocked(p, ownedCount, stats) }, p));
    }
    return out;
  }

  /* ---------- 天赋加成后的实际价格与退款率 ---------- */
  /* 单包议价每级 −2%，所用品类每级 −0.5%，合计最多 −45%，保留 1 位小数。
   * 所有包价读取点必须走这里，否则 UI 显示原价、实际扣折扣价会错位。 */
  function priceOf(pack) {
    if (pack.notForSale || !(pack.price > 0)) return pack.price;
    const eco = window.SC.eco, T = window.SC.talents;
    if (!eco || !T || !eco.state()) return pack.price;
    const talents = eco.state().talents;
    const lv = talents?.bargain?.[pack.id] || 0;
    const group = T.GROUP_OF[pack.id];
    const groupLv = group ? (talents?.['g:' + group] || 0) : 0;
    const multiplier = 1 - .02 * Math.min(20, lv) - .005 * Math.min(10, groupLv);
    const v = Math.round(pack.price * multiplier * 10) / 10;
    return v > 0 ? v : 0;
  }

  /* 退款率 = 50% + 2%×鉴赏返利级数（满 25 级恰好 100%，不会 >100% → 无套利）。
   * 注意这里乘的是 priceOf(pack)，与实付同源，避免「退款比实付贵」。 */
  function refundOf(pack) {
    const list = pack.refund != null ? pack.refund : priceOf(pack) / pack.cards;
    const eco = window.SC.eco, T = window.SC.talents;
    if (!eco || !T || !eco.state()) return list;
    const lv = (eco.state().talents && eco.state().talents.rebate) || 0;
    return list * (0.5 + 0.02 * Math.min(25, lv));
  }

  /* ---------- 候选池 ---------- */
  const candCache = new Map();

  /* 返回 { byR: [6 个 Uint32Array], wsum: [6], total, cum: [6 前缀权重] }
   * cum 用于「一次 rand 直接定位档位」，省掉逐档比较。 */
  function candidates(pack) {
    const ck = pack.id;
    if (candCache.has(ck)) return candCache.get(ck);

    const pool = P();
    const poolByR = pool.byRarity();
    let byR;
    if (!pack.accept) {
      byR = poolByR;                                   // 全池：零拷贝，直接用
    } else {
      const cnt = [0, 0, 0, 0, 0, 0];
      const N = pool.count();
      const rarity = pool.rarityArr();
      for (let i = 0; i < N; i++) if (pack.accept(i)) cnt[rarity[i]]++;
      byR = [];
      for (let t = 0; t < 6; t++) byR.push(new Uint32Array(cnt[t]));
      const fill = [0, 0, 0, 0, 0, 0];
      for (let i = 0; i < N; i++) {
        if (!pack.accept(i)) continue;
        const t = rarity[i];
        byR[t][fill[t]++] = i;
      }
    }

    /* 眼力：R/SR/SSR/UR 四档各 +1.5%/级（满 15%，相对权重）。
     * 权重是相对的：加 R 会稀释稀有档 —— 这是用户拍板的口径，见审阅表 v5。 */
    const eco = window.SC.eco, T = window.SC.talents;
    const talents = eco && eco.state() && eco.state().talents;
    const eyeIds = ['eyeR', 'eyeSR', 'eyeSSR', 'eyeUR'];
    const eyeMul = [1, 1, 1, 1, 1, 1];
    if (talents && T) {
      for (let i = 0; i < 4; i++) eyeMul[i + 2] = 1 + 0.015 * (talents[eyeIds[i]] || 0);
    }
    const wsum = [0, 0, 0, 0, 0, 0];
    const cum = [0, 0, 0, 0, 0, 0];
    let total = 0;
    for (let t = 0; t < 6; t++) {
      wsum[t] = byR[t].length * TIER_WEIGHT[t] * eyeMul[t];
      total += wsum[t];
    }
    let acc = 0;
    for (let t = 0; t < 6; t++) { acc += wsum[t]; cum[t] = acc; }

    const out = { byR, wsum, cum, total, counts: byR.map((a) => a.length), accept: pack.accept || null, collected: [0, 0, 0, 0, 0, 0], collectedReady: false };
    candCache.set(ck, out);
    return out;
  }

  function clearCandidateCache() { candCache.clear(); }

  /* ---------- 候选池里还剩多少张没收集 ---------- */
  /* 这个数必须便宜，因为「自动开包」在每轮循环前都要问一次。
   * 维护成本：每张新卡 +1（遍历已缓存候选池，最多 6 个 × 一次 accept）。
   * 首次询问时惰性重建（读档后 owned 可能已有几万张）。 */
  function ensureCollected(cand) {
    if (cand.collectedReady) return;
    const eco = window.SC.eco;
    const cnt = [0, 0, 0, 0, 0, 0];
    for (let t = 0; t < 6; t++) {
      const arr = cand.byR[t];
      let c = 0;
      for (let k = 0; k < arr.length; k++) if (eco && eco.hasOwned(arr[k])) c++;
      cnt[t] = c;
    }
    cand.collected = cnt;
    cand.collectedReady = true;
  }

  function remaining(pack) {
    const cand = candidates(pack);
    ensureCollected(cand);
    let n = 0;
    for (let t = 0; t < 6; t++) n += cand.counts[t] - cand.collected[t];
    return n;
  }

  /* economy 收到新卡时必须调这个，否则 remaining() 会虚高，
   * 导致「收满后自动开包」陷入净支出为 0 的死循环。 */
  function noteNewCard(i) {
    if (!candCache.size) return;
    const r = P().rarityAt(i);
    for (const cand of candCache.values()) {
      if (!cand.collectedReady) continue;
      if (cand.accept && !cand.accept(i)) continue;
      if (cand.collected[r] < cand.counts[r]) cand.collected[r]++;
    }
  }

  /* ---------- 抽取 ---------- */
  /* 抽一张：按 cum 定位档位（线性 6 次上限），档内均匀 */
  function drawOne(cand, rnd) {
    const r = rnd() * cand.total;
    let t = 0;
    while (t < 5 && r >= cand.cum[t]) t++;
    const arr = cand.byR[t];
    if (!arr.length) return -1;
    return arr[(rnd() * arr.length) | 0];
  }

  /* 档内取一张，档位 >= tMin（保底用） */
  function pickFrom(cand, rnd, tMin) {
    let total = 0;
    for (let t = tMin; t < 6; t++) total += cand.wsum[t];
    if (total <= 0) return -1;
    const r = rnd() * total;
    let acc = 0, chose = -1;
    for (let t = tMin; t < 6; t++) {
      acc += cand.wsum[t];
      if (r < acc) { chose = t; break; }
    }
    if (chose < 0) return -1;
    const arr = cand.byR[chose];
    if (!arr.length) return -1;
    return arr[(rnd() * arr.length) | 0];
  }

  /* 抽一包，写进 out（长度 >= pack.cards），返回实际张数。
   * 不分配、不查 owned（新卡判定由调用方做）。
   * 注意：队内去重是「同一包里不重复」，跨包允许重复 —— 跨包重复正是返币的来源。 */
  function drawPack(pack, cand, rnd, out) {
    const n = Math.min(pack.cards, cand.total > 0 ? pack.cards : 0);
    let got = 0;
    for (let k = 0; k < n; k++) {
      let id = -1;
      for (let t = 0; t < 4; t++) {
        id = drawOne(cand, rnd);
        if (id < 0) break;
        let dup = false;
        for (let j = 0; j < got; j++) if (out[j] === id) { dup = true; break; }
        if (!dup) break;
        id = -1;
      }
      if (id < 0) break;
      out[got++] = id;
    }
    // 保底：整包没有达到 guarantee 档的，把最后一张换成该档以上
    if (pack.guarantee != null && got > 0) {
      const pool = P();
      let ok = false;
      for (let j = 0; j < got; j++) if (pool.rarityAt(out[j]) >= pack.guarantee) { ok = true; break; }
      if (!ok) {
        const rep = pickFrom(cand, rnd, pack.guarantee);
        if (rep >= 0) out[got - 1] = rep;
      }
    }
    return got;
  }

  /* 抽取率（按卡包候选池，含权重） */
  function drawRates(pack) {
    const cand = candidates(pack);
    const out = {};
    const RARITY = P().RARITY;
    for (let t = 0; t < 6; t++) out[RARITY[t]] = cand.total ? cand.wsum[t] / cand.total : 0;
    return out;
  }

  window.SC = window.SC || {};
  window.SC.packs = {
    TIER_WEIGHT, PACKS, packsFor, priceOf, refundOf, candidates, clearCandidateCache,
    drawOne, drawPack, drawRates, remaining, noteNewCard,
    TYPE_UNLOCK_OWNED, packUnlocked, ownedStats, typesOf,
  };
})();
