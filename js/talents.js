/* 鉴赏家经验 + 天赋树：纯数据层（定义 / 价格 / 门槛 / XP 公式），不碰经济状态。
 *
 * 【为什么单独一个文件】economy.js 已经 800 行，把 53 条分支的定义和 40 档门槛塞进去
 *   会让经济文件变成配置表。本文件只导出常量和纯函数，购买/扣币/副作用仍由 economy.js 管。
 * 【加载顺序】packs.js → talents.js → economy.js：buildBargain() 要读 PK.PACKS 派生 47 条议价。
 *
 * 参数全部来自用户 2026-12-09 逐条拍板，见 web-demo/talent-tree-table.html v5。
 * 未由用户明给的价格（钞能力 / 眼力 / 返利）按「10 起 ×1.3」推定，标在 ASSUMED_PRICE。
 */
(function () {
  'use strict';

  const PK = () => window.SC.packs;
  const ASSUMED_PRICE = ['prod', 'eyeR', 'eyeSR', 'eyeSSR', 'eyeUR', 'rebate'];

  /* ---------- 鉴赏家经验（docs/鉴赏家等级-v1.md 定稿） ----------
   * XP = Σ 每次抽到的卡[t] × W[t]，新卡与重复卡同权（用户明确：重复给全额）。
   * T(1)=0；T(n)=ceil(100×(1.1^(n−1)−1))；Lv = 满足 T(n)≤xp 的最大 n。
   * 收满全池实测 xp≈36,633,180 → Lv135。 */
  const XP_W = [1, 2, 3, 6, 12, 30];
  function xpThreshold(n) {
    if (n <= 1) return 0;
    /* 减 1e-6 消浮点毛刺：1.1−1=0.10000000000000009，直接 ceil 会把 T(2) 算成 11。
     * 设计稿验收值 T(2)=10 / T(3)=21 / T(135)=35,206,154，必须逐字节对上。 */
    return Math.ceil(100 * (Math.pow(1.1, n - 1) - 1) - 1e-6);
  }
  function levelFromXp(xp) {
    if (!(xp > 0)) return 1;
    let lo = 1, hi = 200;                 // T(200)≈1.9e9，远超任何可达 xp
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (xpThreshold(mid) <= xp) lo = mid; else hi = mid - 1;
    }
    return lo;
  }
  function xpProgress(xp) {
    const lv = levelFromXp(xp);
    const base = xpThreshold(lv), next = xpThreshold(lv + 1);
    return { lv, xp, base, next, need: next - xp, inLv: next > base ? (xp - base) / (next - base) : 0 };
  }

  const TITLES = [
    [1, 9, '初入库', '#4b8fc4'], [10, 19, '探店员', '#c08a5a'],
    [20, 29, '品鉴师', '#b9c6d2'], [30, 44, '鉴赏家', '#e0b855'],
    [45, 59, '大藏家', '#a97fe0'], [60, 74, '资深鉴评', '#66c0f4'],
    [75, 89, '藏家', '#e0559a'], [90, 104, '名录编纂', '#5ed6a8'],
    [105, 119, '星海托管', '#ff9a4d'], [120, Infinity, '全知者', '#f2e14a'],
  ];
  function titleOf(lv) {
    for (const t of TITLES) if (lv >= t[0] && lv <= t[1]) return { name: t[2], color: t[3] };
    return { name: '全知者', color: '#f2e14a' };
  }

  /* 升级礼盒按等级发放，先进入待领取列表；额外随机包仅从当前已解锁的包型抽取。 */
  const GIFTS = [
    [2, 20, [{ id: 'standard', n: 2 }]],
    [21, 45, [{ id: 'bulk', n: 2 }]],
    [46, 70, [{ id: 'bulk', n: 2 }, { id: 'r', n: 1 }]],
    [71, 85, [{ id: 'bulk', n: 2 }, { id: 'sr', n: 1 }]],
    [86, 110, [{ id: 'bulk', n: 3 }, { id: 'rare', n: 1 }]],
  ];
  function giftAt(lv) {
    for (const g of GIFTS) if (lv >= g[0] && lv <= g[1]) return g[2];
    if (lv >= 111) return [{ id: 'bulk', n: 3 }, { id: 'rare', n: 1 }];
    return null;
  }
  function randomGiftCountAt(lv) {
    if (lv >= 111) return 3;
    if (lv >= 70) return 2;
    if (lv >= 20) return 1;
    return 0;
  }

  /* ---------- 统一等级门槛：40 档 Lv4..Lv130 ---------- */
  const GATE = [];
  for (let k = 1; k <= 40; k++) GATE.push(Math.round(4 + (130 - 4) * (k - 1) / 39));
  function gateOf(k) { return GATE[Math.max(0, Math.min(GATE.length - 1, k - 1))]; }

  /* 天赋树统一消耗鉴赏点：每提升一级消耗 1 点；等级门槛与前置负责控制成长节奏。 */
  function geo(n) {
    const costs = Array.from({ length: n }, (_, i) => 1 + 2 * Math.floor(i / 5));
    return { costs, total: costs.reduce((sum, cost) => sum + cost, 0) };
  }
  function eyeGeo(n, base) {
    const costs = Array.from({ length: n }, (_, i) => base + 2 * i);
    return { costs, total: costs.reduce((sum, cost) => sum + cost, 0) };
  }

  const GROUP_RULES = [
    ['基础补给', 'prod', 5],
    ['建设经营', 'prod', 12],
    ['动作', 'cd', 5],
    ['社交介质', 'display', 3],
    ['角色扮演', 'rebate', 5],
    ['卡牌解谜叙事', 'rebate', 12],
    ['驾驶体育音乐', 'eyeR', 5],
    ['题材世界', 'eyeSR', 5],
    ['策略', 'eyeSSR', 5],
  ];
  const RING_ORDER = GROUP_RULES.map(([name]) => name);
  const GROUP_OF = Object.create(null);
  for (const id of ['standard', 'bulk', 'bulk20', 'cjk', 'cn', 'r', 'sr', 'rare']) {
    GROUP_OF[id] = '基础补给';
  }
  for (const pack of window.__TYPE_PACKS__?.meta || []) GROUP_OF[pack.id] = pack.group;

  const BRANCHES = [];
  function add(b) {
    b.gate = [];
    for (let k = 1; k <= b.levels; k++) b.gate.push(gateOf(b.gateFrom + k - 1));
    BRANCHES.push(b);
    return b;
  }

  function buildBargain() {
    const PACKS = PK().PACKS;
    for (const id in PACKS) {
      const p = PACKS[id];
      if (p.notForSale || !(p.price > 0)) continue;   // 名人包 price=0，不生成
      const g = geo(20);
      add({
        id: 'bargain:' + id, kind: 'bargain', packId: id,
        name: '议价：' + p.name, desc: '该包价格 −2%/级 · 满级 −40%',
        levels: 20, gateFrom: 1, costs: g.costs, total: g.total,
      });
    }
  }

  function buildGroups() {
    for (const [name, parent, need] of GROUP_RULES) {
      const packIds = BRANCHES.filter((b) => b.kind === 'bargain' && GROUP_OF[b.packId] === name)
        .map((b) => b.packId);
      const { costs, total } = geo(10);
      add({ id: 'g:' + name, kind: 'group', name, parent, need, packIds,
        desc: '该品类包价 −0.5%/级 · 满级 −5%', levels: 10, gateFrom: 1, costs, total });
    }
  }

  function buildFixed() {
    let g;
    g = { costs: [1, 4, 16, 64, 256], total: 341 };
    add({ id: 'display', kind: 'display', name: '展示位', desc: '展示位 +1 格/级 · 满级 +5 格',
      levels: 5, gateFrom: 1, costs: g.costs, total: g.total });

    g = { costs: [1], total: 1 };
    add({ id: 'autoOpen', kind: 'autoOpen', name: '自动开包', desc: '解锁在线与离线自动开包',
      levels: 1, gateFrom: 6, costs: g.costs, total: g.total });

    g = geo(20);
    add({ id: 'prod', kind: 'prod', name: '钞能力', desc: '币获取 +1.5%/级 · 满级 +30%',
      levels: 20, gateFrom: 1, costs: g.costs, total: g.total });

    g = geo(30);
    add({ id: 'cd', kind: 'cd', name: '手速', desc: '自动开包 CD 180→15 秒 · 每级 −5.5s',
      levels: 30, gateFrom: 1, costs: g.costs, total: g.total });

    const eye = [
      ['eyeR', '眼力：R', 2, 1], ['eyeSR', '眼力：SR', 3, 11],
      ['eyeSSR', '眼力：SSR', 4, 21], ['eyeUR', '眼力：UR', 5, 31],
    ];
    for (const [id, name, tier, from] of eye) {
      g = eyeGeo(10, tier - 1);
      add({ id, kind: 'eye', tier, name, desc: RNAME(tier) + ' 权重 +1.5%/级 · 满级 +15%',
        levels: 10, gateFrom: from, costs: g.costs, total: g.total });
    }

    g = geo(25);
    add({ id: 'rebate', kind: 'rebate', name: '鉴赏返利', desc: '重复退款率 50% +2%/级 · 满级 100%',
      levels: 25, gateFrom: 1, costs: g.costs, total: g.total });
  }

  function RNAME(t) { return ['?', 'N', 'R', 'SR', 'SSR', 'UR'][t] || '?'; }

  let built = false;
  function ensure() {
    if (built) return;
    built = true;
    buildBargain();
    buildFixed();
    buildGroups();
  }
  const list = () => { ensure(); return BRANCHES; };
  const byId = (id) => { ensure(); return BRANCHES.find((b) => b.id === id) || null; };

  /* 空天赋状态：旧档缺字段时用它补齐 */
  function freshTalents() {
    const t = { bargain: {}, display: 0, prod: 0, cd: 0, eyeR: 0, eyeSR: 0, eyeSSR: 0, eyeUR: 0, rebate: 0 };
    for (const name of RING_ORDER) t['g:' + name] = 0;
    return t;
  }
  function normalizeTalents(t) {
    const f = freshTalents();
    if (!t || typeof t !== 'object') return f;
    f.bargain = {};
    if (t.bargain && typeof t.bargain === 'object') {
      for (const b of list()) {
        if (b.kind !== 'bargain') continue;
        const v = t.bargain[b.packId] | 0;
        if (v > 0) f.bargain[b.packId] = Math.max(0, Math.min(b.levels, v));
      }
    }
    for (const b of list()) {
      if (b.kind === 'bargain') continue;
      const v = t[b.id] | 0;
      f[b.id] = Math.max(0, Math.min(b.levels, v));
    }
    return f;
  }
  function lvOf(t, b) { return b.kind === 'bargain' ? (t.bargain[b.packId] || 0) : (t[b.id] || 0); }

  const EYE_NEED = 5;
  const EYE_CHAIN = ['eyeR', 'eyeSR', 'eyeSSR', 'eyeUR'];
  function prereq(b, t) {
    let parentId, need;
    if (b.kind === 'group') {
      ({ parent: parentId, need } = b);
    } else if (b.kind === 'bargain' && GROUP_OF[b.packId]) {
      parentId = 'g:' + GROUP_OF[b.packId];
      need = 1;
    } else if (b.kind === 'cd') {
      parentId = 'autoOpen';
      need = 1;
    } else if (b.kind === 'eye') {
      const index = EYE_CHAIN.indexOf(b.id);
      if (index > 0) { parentId = EYE_CHAIN[index - 1]; need = EYE_NEED; }
    }
    const parent = parentId && byId(parentId);
    if (!parent) return null;
    const level = lvOf(t, parent);
    return level < need ? { id: parent.id, name: parent.name, need, level } : null;
  }

  window.SC = window.SC || {};
  window.SC.talents = {
    XP_W, xpThreshold, levelFromXp, xpProgress, TITLES, titleOf, giftAt, randomGiftCountAt, GATE, gateOf,
    list, byId, freshTalents, normalizeTalents, lvOf, prereq, EYE_CHAIN, EYE_NEED,
    ASSUMED_PRICE, GROUP_OF, RING_ORDER,
  };
})();
