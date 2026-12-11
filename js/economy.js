/* 经济与进度：币、产能、展示位、批量开包、离线结算。
 *
 * 产能 = Σ(展示位卡价元 / OUTPUT_DIV) 币/秒    ← OUTPUT_DIV 是唯一节奏旋钮
 *   DIV=5000 + 价格升档：开局 3.9 天到 10%，7.05 天收满 17.33 万（见 tools/sim-level.cjs）
 * 开包净支出 = 包价 − 重复卡返还。返还 = priceOf(pack)/张数 × refundRate()。
 *   refundRate = 0.5 + 0.02×鉴赏返利级数（0 级 50%，满 25 级 100%）。
 *   议价天赋把 priceOf 压到最低 0.6×原价，退款同步跟随，无套利空间。
 * 鉴赏家经验：每张抽到的卡（含重复）按档位给 XP，等级每级 +1% 币速；
 *   天赋树 53 条分支用币购买，接入价格 / 产能 / CD / 权重 / 展示位 / 退款率六处。
 *   卡池已剔除成人 8,828 + 擦边 54 + 长尾暴力 18,415 款（口径 C3，见 docs/内容审核-v1.md）
 *
 * 【为什么全用位图和增量计数器】
 *   owned 用 Set<number>：36 天量级查重 2134.9ms / 内存 10MB / 存档 1.50MB
 *   owned 用位图 24.5KB：查重 154.1ms / 内存 24.5KB / 存档 32.6KB   → 查重快 13.8 倍
 *   稀有度分布用 Set 遍历 20 万要 8.3ms，改成 6 个增量计数器后 O(1)
 *   展示位原本每次全量 filter→map→sort 48.8ms，改成「只有更贵才替换」+ 缓存总价后 O(位数)
 *
 * 【展示位自动最优】实测：手动摆卡（best）15.4 天收满，不摆（auto）44.3 天 —— 差 2.9 倍。
 *   所以默认全自动：每张新卡只要比当前最便宜的位更贵就顶掉它，玩家不需要点任何按钮。
 *   optimizeSlots() 仍保留，作为「补漏」用（正常流程下无事可做）。
 */
(function () {
  'use strict';

  const SAVE_KEY = 'sc_steam_card_v2';
  const SAVE_VERSION = 2;

  let OUTPUT_DIV = 5000;
  function setOutputDiv(v) { if (v > 0) OUTPUT_DIV = v; }
  function outputDiv() { return OUTPUT_DIV; }

  /* 展示位：5 起，随收集里程碑 +1，超出最后一个里程碑后每 10 万再 +1 */
  const SLOT_MILESTONES = [500, 2000, 8000, 30000, 100000];
  const SLOT_ENDLESS_STEP = 100000;

  /* 离线封顶：8h 起，每达成一个里程碑 +3h，24h 封顶 */
  const OFFLINE_BASE_H = 8;
  const OFFLINE_MAX_H = 24;
  const OFFLINE_PER_MILESTONE_H = 3;
  const OFFLINE_MILESTONES = [500, 2000, 8000, 30000, 100000, 200000];

  const RECENT_MAX = 100;
  const SEED_SLOTS = 5;

  function slotsFor(ownedCount) {
    let s = SEED_SLOTS;
    for (const m of SLOT_MILESTONES) if (ownedCount >= m) s++;
    if (ownedCount > SLOT_MILESTONES[SLOT_MILESTONES.length - 1]) {
      s += Math.floor((ownedCount - SLOT_MILESTONES[SLOT_MILESTONES.length - 1]) / SLOT_ENDLESS_STEP);
    }
    const bonus = state && state.talents ? (state.talents.display || 0) : 0;
    return s + bonus;
  }
  function nextSlotAt(ownedCount) {
    for (const m of SLOT_MILESTONES) if (ownedCount < m) return m;
    const last = SLOT_MILESTONES[SLOT_MILESTONES.length - 1];
    const k = Math.floor((ownedCount - last) / SLOT_ENDLESS_STEP) + 1;
    return last + k * SLOT_ENDLESS_STEP;
  }

  /* 鉴赏家等级：XP 驱动（docs/鉴赏家等级-v1.md）。
   * XP = Σ 每张抽到的卡按档位权重（新卡与重复同权），由 T 模块纯函数算等级。
   * xp 必须进存档 —— 重复卡的抽取次数无法从 owned 位图反推（位图只记新卡）。
   * giftLv 记录已处理到哪一级的礼盒，待领取数量与库存都单独进存档。 */
  let xp = 0, giftLv = 1;
  function T() { return window.SC.talents; }
  function xpWeightOf(r) { return T().XP_W[r] || 0; }
  function levelInfo() {
    const p = T().xpProgress(xp);
    const title = T().titleOf(p.lv);
    const N = POOL ? POOL.count() : 0;
    return {
      lv: p.lv, xp: p.xp, base: p.base, next: p.next, need: p.need,
      inLv: p.inLv, title: title.name, color: title.color,
      pct: N > 0 ? ownedCount / N : 0,
      mul: 1 + 0.01 * (p.lv - 1),
    };
  }

  function offlineCapSec(ownedCount) {
    const o = ownedCount == null ? ownedCountLive() : ownedCount;
    let h = OFFLINE_BASE_H;
    for (const m of OFFLINE_MILESTONES) if (o >= m) h += OFFLINE_PER_MILESTONE_H;
    return Math.min(h, OFFLINE_MAX_H) * 3600;
  }
  function offlineCapHours(ownedCount) { return offlineCapSec(ownedCount) / 3600; }

  /* 里程碑奖励：名人包（免费 UR 单抽）按收集里程碑发放 */
  const LEGEND_GRANTS = [500, 2000, 8000, 30000, 100000, 200000];

  const COLLECTION_MILESTONES = [
    { id: '1', percent: 1, rewards: { standard: 5 } },
    { id: '5', percent: 5, rewards: { standard: 10 } },
    { id: '10', percent: 10, rewards: { bulk: 10 } },
    { id: '20', percent: 20, rewards: { r: 10 } },
    { id: '40', percent: 40, rewards: { sr: 10 } },
    { id: '70', percent: 70, rewards: { rare: 10 } },
    { id: '100', percent: 100, rewards: { newcard: 5, super: 5 } },
  ];

  const WEEKDAY_TITLE_RE = /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|星期[一二三四五六日]|[月火水木金土日]曜日/i;
  const MONTH_TITLE_RE = /\b(?:january|february|march|april|may|june|july|august|september|october|november|december)\b|(?:十二|十一|十|[一二三四五六七八九])月|(?:^|[^0-9])(?:1[0-2]|[1-9])月/i;
  const SPECIAL_TITLE_GAMES = Object.create(null);

  function collectSpecialTitleGames(key, pattern) {
    if (!POOL || !POOL.namesReady()) return null;
    if (!SPECIAL_TITLE_GAMES[key]) {
      const found = [];
      for (let i = 0; i < POOL.count(); i++) {
        const name = POOL.nameAt(i);
        if (name && pattern.test(name)) found.push({ index: i, appid: POOL.appidAt(i), name });
      }
      found.sort((a, b) => a.name.localeCompare(b.name));
      SPECIAL_TITLE_GAMES[key] = found;
    }
    return SPECIAL_TITLE_GAMES[key].map((game) => Object.assign({}, game, {
      available: true,
      owned: hasOwned(game.index),
    }));
  }

  function collectSpecialNamedGames(key, titles) {
    if (!POOL || !POOL.namesReady()) return null;
    const cacheKey = 'named:' + key;
    if (!SPECIAL_TITLE_GAMES[cacheKey]) {
      const wanted = new Map();
      titles.forEach((name, index) => wanted.set(String(name).toLowerCase(), index));
      const found = new Map();
      for (let i = 0; i < POOL.count(); i++) {
        const name = POOL.nameAt(i);
        if (!name) continue;
        const targetIndex = wanted.get(name.toLowerCase());
        if (targetIndex != null && !found.has(targetIndex)) {
          found.set(targetIndex, { index: i, appid: POOL.appidAt(i), name });
        }
      }
      SPECIAL_TITLE_GAMES[cacheKey] = titles.map((name, index) =>
        found.get(index) || { index: -1, appid: null, name });
    }
    return SPECIAL_TITLE_GAMES[cacheKey].map((game) => Object.assign({}, game, {
      available: game.index >= 0,
      owned: game.index >= 0 && hasOwned(game.index),
    }));
  }

  const SPECIAL_MILESTONES = [
    {
      id: 'bread-surgery', title: '主刀医生，面包患者',
      description: '把手术台、面包和八爪鱼都收进图鉴。',
      games: [
        { appid: 233720, name: 'Surgeon Simulator' },
        { appid: 327890, name: 'I Am Bread' },
        { appid: 224480, name: 'Octodad: Dadliest Catch' },
      ],
      talentPoints: 5,
    },
    {
      id: 'rage-jump', title: '再跳一次就通关',
      description: '这三款游戏都说“再来一次”，这次也一样。',
      games: [
        { appid: 240720, name: 'Getting Over It with Bennett Foddy' },
        { appid: 1061090, name: 'Jump King' },
        { appid: 688130, name: 'Pogostuck: Rage With Your Friends' },
      ],
      talentPoints: 5,
    },
    {
      id: 'after-work', title: '下班继续打卡',
      description: '白天上班，晚上洗地、装修、割草。',
      games: [
        { appid: 613100, name: 'House Flipper' },
        { appid: 1290000, name: 'PowerWash Simulator' },
        { appid: 1480560, name: 'Lawn Mowing Simulator' },
      ],
      talentPoints: 5,
    },
    {
      id: 'team-building', title: '团建：回来的人要报数',
      description: '开会找内鬼，出门找同事，最后确认谁还活着。',
      games: [
        { appid: 945360, name: 'Among Us' },
        { appid: 1568590, name: 'Goose Goose Duck' },
        { appid: 1966720, name: 'Lethal Company' },
      ],
      talentPoints: 5,
    },
    {
      id: 'weekday-titles', title: '日日不停',
      description: '把名称含有 Monday–Sunday、星期一–星期日或月曜日–日曜日的游戏都收进图鉴。',
      titleMatcher: 'weekday',
      talentPoints: 5,
    },
    {
      id: 'month-titles', title: '月月不休',
      description: '把名称含有 January–December、中文月份或日文数字月份的游戏都收进图鉴。',
      titleMatcher: 'month',
      talentPoints: 5,
    },
    {
      id: 'valve-catalog', title: '1、2…4',
      description: '收齐 V 社代表作：系列编号停在 2，Left 4 Dead 又把数字带到了 4。',
      gameNames: [
        'Half-Life', 'Half-Life 2', 'Portal', 'Portal 2',
        'Left 4 Dead 2', 'Team Fortress 2', 'Dota 2',
      ],
      talentPoints: 5,
    },
    {
      id: 'capcom-catalog', title: '魔物猎人铁定留守PSV',
      description: '收齐卡普空在生化危机、魔物猎人、街霸和鬼泣里的代表作。',
      gameNames: [
        'Resident Evil 2', 'Resident Evil 3', 'Resident Evil 4',
        'Resident Evil 7 Biohazard', 'Resident Evil Village',
        'Monster Hunter: World', 'MONSTER HUNTER RISE',
        'Street Fighter 6', 'Devil May Cry 5',
      ],
      talentPoints: 5,
    },
    {
      id: 'paradox-catalog', title: '大奸大恶',
      description: '收齐五款 P 社大地图战略游戏：殖民、扩张、改写历史，罪证齐全。',
      gameNames: [
        'Europa Universalis IV', 'Hearts of Iron IV',
        'Crusader Kings III', 'Stellaris', 'Victoria 3',
      ],
      talentPoints: 5,
    },
  ];

  /* 新增的设计合集只扩展「特殊」页；线上已有的图鉴、类型及杂项里程碑保持原样。 */
  const DESIGNED_SPECIAL_MILESTONES = (window.__SPECIAL_MILESTONES__ && window.__SPECIAL_MILESTONES__.defs) || [];
  SPECIAL_MILESTONES.push(...DESIGNED_SPECIAL_MILESTONES);

  const MISC_MILESTONES = {
    packs: {
      name: '累计开包',
      thresholds: [10, 50, 100, 500, 2000, 10000, 50000],
      talentPoints: [2, 4, 6, 10, 20, 40, 100],
    },
    duplicates: {
      name: '重复卡',
      thresholds: [100, 500, 2000, 10000, 50000, 200000, 500000],
      talentPoints: [1, 2, 3, 5, 10, 20, 50],
    },
  };

  const AUTO_UNLOCK_LEVEL = 20;
  function autoUnlocked() { return !!(state && state.talents && state.talents.autoOpen > 0); }
  function autoEnabled() { return !!state && state.autoEnabled !== false; }
  function autoOpenCountdown() {
    return autoUnlocked() && autoEnabled() ? Math.max(0, Math.ceil(autoCdSec() - onlineAutoElapsed)) : null;
  }
  function setAutoEnabled(enabled) {
    if (!autoUnlocked()) return false;
    const value = !!enabled;
    if (state.autoEnabled !== value) {
      state.autoEnabled = value;
      onlineAutoElapsed = 0;
      touch();
    }
    return value;
  }

  /* ---------- 运行时状态 ---------- */
  let POOL = null, BMAPI = null, PK = null;
  let state = null;
  let specialProdCount = 0;
  let onlineAutoElapsed = 0;  // 页面在线时累计的自动开包冷却
  let owned = null;            // Uint8Array 位图
  let ownedCount = 0;
  let rarityCnt = [0, 0, 0, 0, 0, 0];
  let bestRarity = 0;
  let placed = [];             // 展示位卡池下标，null = 空位
  let placedPrice = [];        // 与 placed 平行的价格缓存
  let slotSum = 0;             // 展示位总价（分），O(1) 取产能
  let slotCount = SEED_SLOTS;
  let nextSlotThreshold = SLOT_MILESTONES[0];
  let recent = [];             // 最近获得，环形

  function attach() {
    POOL = window.SC.pool;
    BMAPI = window.SC.bm;
    PK = window.SC.packs;
    if (!POOL || !POOL.ready()) throw new Error('economy.attach 需在 pool.load() 之后调用');
    PK.clearCandidateCache();       // 候选池的「已收计数」绑定当前 owned，换局必须清
    owned = BMAPI.create(POOL.count());
    state = freshState();
    specialProdCount = 0;
    onlineAutoElapsed = 0;
    return state;
  }

  function freshState() {
    return {
      v: SAVE_VERSION,
      poolCount: POOL ? POOL.count() : 0,
      appidHash: POOL ? POOL.appidHash() : '',
      coins: 90,               // 开局送 3 包
      talentPoints: 0,          // 鉴赏点：等级提升及特殊/杂项里程碑奖励
      talentRewardLv: 1,
      exchangeDate: localDayKey(),
      exchangeAttempts: 0,
      exchangeDisplayCount: 0,
      exchangeImportCount: 0,
      exchangeRevealed: [],
      last: Date.now(),
      placed: [],
      recent: [],
      stats: { packs: 0, cards: 0, dup: 0, best: 0, openedAt: Date.now() },
      bought: {},                 // 历史开包数，只作统计
      packInventory: {},           // 未开启的库存包
      pendingGifts: {},            // 等待领取的等级礼盒
      giftSystemVersion: 1,
      seenPacks: ['standard'],
      autoPack: 'standard',    // 在线与离线自动开这个包
      autoEnabled: true,        // 旧档默认保持原有自动开包行为
      legendLeft: 0,
      legendClaimed: [],
      milestoneClaimed: [],
      xp: 0,
      giftLv: 1,
      talentRewardLv: 1,
      talentMilestoneBackfillVersion: 2,
      talents: T().freshTalents(),
    };
  }

  function ownedCountLive() { return ownedCount; }

  /* ---------- 展示位维护（热路径，必须 O(位数)） ---------- */
  function growSlotsIfNeeded() {
    if (ownedCount < nextSlotThreshold) return false;
    slotCount = slotsFor(ownedCount);
    while (placed.length < slotCount) { placed.push(null); placedPrice.push(-1); }
    // 新开的空位用「未上位最贵的」补齐
    fillEmptySlots();
    // 推进阈值
    nextSlotThreshold = nextSlotAt(ownedCount);
    return true;
  }

  /* 从已收集里找最贵的若干张补空位。只在扩容那一瞬跑一次（≤6 次）。
   * 扫位图 + 列数组的紧密循环，20 万位约 3-6ms。 */
  function fillEmptySlots() {
    const empty = [];
    for (let i = 0; i < placed.length; i++) if (placed[i] == null) empty.push(i);
    if (!empty.length) return 0;
    const N = POOL.count();
    const price = POOL.cols().price;
    const inSlot = new Set(placed.filter((x) => x != null));
    // 容量 empty.length 的最小堆
    const hp = [], hi = [];
    let n = 0;
    for (let i = 0; i < N; i++) {
      if (!BMAPI.has(owned, i)) continue;
      if (inSlot.has(i)) continue;
      const p = price[i];
      if (n < empty.length) { hp.push(p); hi.push(i); n++; if (n === empty.length) buildHeap(hp, hi); }
      else if (p > hp[0]) { hp[0] = p; hi[0] = i; siftDown(hp, hi, 0, n); }
    }
    // 堆内元素逐个取出（堆顶是最便宜的，取完再按价格降序填位）
    const picked = [];
    let m = n;
    for (let k = 0; k < n; k++) {
      picked.push(hi[0]);
      m--;
      if (m > 0) { hp[0] = hp[m]; hi[0] = hi[m]; siftDown(hp, hi, 0, m); }
    }
    picked.sort((a, b) => price[b] - price[a]);
    let c = 0;
    for (const pos of empty) {
      if (c >= picked.length) break;
      placed[pos] = picked[c];
      placedPrice[pos] = price[picked[c]];
      slotSum += price[picked[c]];
      c++;
    }
    if (c) { normalizeSlots(); touch(); }
    return c;
  }

  function buildHeap(hp, hi) {
    for (let i = (hp.length >> 1) - 1; i >= 0; i--) siftDown(hp, hi, i, hp.length);
  }
  function siftDown(hp, hi, i, n) {
    const p = hp[i], it = hi[i];
    for (;;) {
      let c = (i << 1) + 1;
      if (c >= n) break;
      if (c + 1 < n && hp[c + 1] < hp[c]) c++;
      if (hp[c] >= p) break;
      hp[i] = hp[c]; hi[i] = hi[c];
      i = c;
    }
    hp[i] = p; hi[i] = it;
  }

  /* 新卡进来：只要比最便宜的展示位更贵，就顶掉它 */
  function onNewCard(i) {
    const pr = POOL.priceAt(i);
    if (placed.length < slotCount) {
      placed.push(i); placedPrice.push(pr); slotSum += pr;
    } else {
      let mi = 0, mp = placedPrice[0];
      for (let j = 1; j < placedPrice.length; j++) if (placedPrice[j] < mp) { mp = placedPrice[j]; mi = j; }
      if (pr > mp) {
        if (mi < placed.length) {
          slotSum += pr - placedPrice[mi];
          placed[mi] = i; placedPrice[mi] = pr;
        }
      }
    }
    normalizeSlots();
    PK.noteNewCard(i);          // 候选池剩余 -1，否则收满后自动开包会死循环
    // 最近获得（环形，最多 100）
    if (recent.length < RECENT_MAX) recent.push(i);
    else { recent.shift(); recent.push(i); }
  }

  /* ---------- 展示位：手动放置 / 移除 ----------
   * onNewCard 是「新卡自动顶掉最便宜的位」的自动路径；玩家手动操作走这里。
   * 手动放进去的卡之后仍可能被更贵的新卡顶掉——这是既定机制，不是 bug，
   * 所以 UI 必须在放置后提示「新卡比它贵就会被顶掉」，否则玩家会以为放错了。
   */
  function slotPriceAt(k) { return placedPrice[k] < 0 ? 0 : placedPrice[k]; }

  /* ---------- 展示位排序：卡价降序，空位一律沉底 ----------
   * 产能 = Σ价格 / 5000，与摆放顺序无关，所以排序纯是「让最强的卡一眼可读」。
   *
   * 【为什么在 state 层排，而不是渲染时排】
   *   满位弹层（openPicker）拿的是 state 下标 k 去调 placeCard(i, k)。一旦渲染顺序和
   *   k 脱钩，玩家点「换掉第 2 张」实际换的是第 4 格 —— 这种错位极难发现。
   *   把 placed 本身维持成有序，渲染顺序 / k / 存档三者永远一致。
   *
   * 【同价怎么办】用卡下标做次级键。否则每次重排同价卡都会互换位置，看着像在抽动。 */
  function normalizeSlots() {
    const n = placed.length;
    if (n < 2) return false;
    const idx = [], pr = [];
    for (let k = 0; k < n; k++) {
      if (placed[k] == null) continue;
      idx.push(placed[k]); pr.push(placedPrice[k]);
    }
    if (!idx.length) return false;
    const order = idx.map((_, m) => m).sort((a, b) => (pr[b] - pr[a]) || (idx[a] - idx[b]));
    let changed = false;
    for (let m = 0; m < n; m++) {
      const wI = m < order.length ? idx[order[m]] : null;
      const wP = m < order.length ? pr[order[m]] : -1;
      if (placed[m] !== wI || placedPrice[m] !== wP) changed = true;
      placed[m] = wI; placedPrice[m] = wP;
    }
    return changed;
  }

  /* 返回值统一成 { ok, reason, slot }，UI 只认 reason 决定提示文案：
   *   'not-owned' 没收集 / 'already' 已在这个位上 / 'ok' 已放入
   *   'full' 满位且没有指定替换 → UI 弹「选一张移出」
   * 【slot 是重排后的真实位置】展示位恒按卡价降序，所以放进去的卡可能被排到别的格；
   *   直接用写入时的下标返回，UI 的「已放入第 N 位」会指错格。
   */
  function placedAt(i) {
    const k = placed.indexOf(i);
    return k < 0 ? -1 : k;
  }

  function placeCard(i, replaceSlot) {
    if (i == null || i < 0 || !hasOwned(i)) return { ok: false, reason: 'not-owned' };
    const pr = POOL.priceAt(i);
    if (replaceSlot !== undefined && replaceSlot !== null && replaceSlot >= 0) {
      if (replaceSlot >= placed.length) return { ok: false, reason: 'badslot' };
      if (placed[replaceSlot] === i) return { ok: false, reason: 'already', slot: replaceSlot };
      slotSum += pr - slotPriceAt(replaceSlot);
      placed[replaceSlot] = i; placedPrice[replaceSlot] = pr;
      normalizeSlots();
      touch();
      return { ok: true, reason: 'ok', slot: placedAt(i) };
    }
    const inAt = placed.indexOf(i);
    if (inAt >= 0) return { ok: false, reason: 'already', slot: inAt };
    const k = placed.indexOf(null);
    if (k >= 0) {
      placed[k] = i; placedPrice[k] = pr; slotSum += pr;
      normalizeSlots();
      touch();
      return { ok: true, reason: 'ok', slot: placedAt(i) };
    }
    /* 旧档可能 placed 比 slotCount 短（里程碑加位后没补齐），先补齐再说满不满 */
    if (placed.length < slotCount) {
      placed.push(i); placedPrice.push(pr); slotSum += pr;
      normalizeSlots();
      touch();
      return { ok: true, reason: 'ok', slot: placedAt(i) };
    }
    return { ok: false, reason: 'full' };
  }

  function removeSlot(k) {
    if (k < 0 || k >= placed.length || placed[k] == null) return { ok: false, reason: 'empty' };
    const gone = placed[k];
    slotSum -= slotPriceAt(k);
    placed[k] = null; placedPrice[k] = -1;
    normalizeSlots();       // 移出一格后空位沉底，后面的卡整体前移，不留在中间
    touch();
    return { ok: true, reason: 'ok', card: gone };
  }

  /* ---------- 置脏 ----------
   * 【为什么在这里统一置脏】存档层的 autosave 只在 dirty 时才落盘，而 dirty 原先只由
   *   UI 的三个入口（换离线包 / 展示位增删 / 重置）置位。结果是：开包、在线收益、
   *   离线结算、自动开包这些真正改状态的地方全都没置脏 → 自动保存永不触发，
   *   玩十分钟刷新全丢（实测：点 CTA 开两包，coins 90.19→60.73、已收 5→10 张，
   *   dirty 仍 false，8 秒后 localStorage 键还是 null）。
   * 【晚绑定】save.js 在 economy.js 之后加载，所以不能在模块初始化时抓 window.SC.save
   *   的引用，必须调用时现取。
   * 【每帧都置脏不吃亏】markDirty 只是赋 true；saveNow 完成后会把自己清回 false，
   *   所以在线滴答场景等价于「每 5 秒存一次」，不会变成每帧写盘。 */
  function touch() {
    const S = window.SC && window.SC.save;
    if (S && S.markDirty) S.markDirty();
  }

  /* ---------- 产能 ----------
   * 等级 +1%/级、钞能力 +1.5%/级，都只接这一个入口（在线 tick / 离线 / 倒计时全走它）。 */
  function prodMul() {
    const t = state && state.talents;
    const lvMul = 1 + 0.01 * (T().levelFromXp(xp) - 1);
    const talentMul = 1 + 0.015 * (t ? (t.prod || 0) : 0);
    return lvMul * talentMul * (1 + 0.01 * specialProdCount);
  }
  function coinsPerSec() { return slotSum / 100 / OUTPUT_DIV * prodMul(); }
  function coinsPerDay() { return coinsPerSec() * 86400; }
  function secondsPerPack(packPrice) { const c = coinsPerSec(); return c > 0 ? packPrice / c : Infinity; }

  /* 手速：自动开包 CD 180→15s，每级 −5.5s。
   * 只影响离线自动开包的每小时包数上限；在线手动开包不受限。 */
  function autoCdSec() {
    const lv = state && state.talents ? (state.talents.cd || 0) : 0;
    return 180 - 5.5 * lv;
  }
  function autoPacksPerHour() {
    return Math.min(200000, Math.max(1, Math.floor(3600 / autoCdSec())));
  }

  function slotCards() {
    const out = [];
    for (const i of placed) if (i != null) out.push(i);
    return out;
  }

  /* ---------- 批量开包（严格记账） ---------- */
  const PREVIEW_MAX = 24;      // 返回给 UI 做动画的新卡上限
  const DRAW_LOG_MAX = 60;     // 结果页最多回放多少张（一包 10 张 × 连开也够用）
  /* 离线战报要「按稀有度分组列出新卡」，而离线一晚可能开出几千款新卡 ——
   * 每组只留前 NEWLOG_MAX 个下标给 UI，剩下的只计数（byRarityNew 是全量）。
   * 名额按档位独立，所以 UR 那 4 张绝不会因为前面 N 档刷满了就丢掉。 */
  const NEWLOG_MAX = 80;

  function makeResult() {
    return {
      packs: 0, cards: 0, newCount: 0, dupCount: 0,
      spent: 0, refunded: 0, coins: 0,
      byRarityNew: [0, 0, 0, 0, 0, 0],
      newByR: [[], [], [], [], [], []],
      bestNew: -1,
      sample: [],
      /* 【结果页要用】按抽出的原始顺序记下每一张（含重复），drawNew 与之一一对应。
       * sample 只存新卡、最多 24 张，所以「一包 5 张只显示 1 张」那个问题的根源就在这。 */
      draws: [],
      drawNew: [],
      slotGrew: false,
      legendGained: 0,
    };
  }

  const drawBuf = new Uint32Array(16);

  /* 【首包彩蛋】新存档的第一包，第 5 张固定为《影之刃零》。
   * 按名字反查下标而不是写死 —— 卡池一旦重建（tools/build-pool-split.cjs）下标就变了。
   * 只在 state.stats.packs === 0（从没开过包）时生效，一次即止；找不到就是普通抽。 */
  const PHANTOM_NAME = '影之刃零';
  let phantomIdx = -2;          // -2 = 还没查过，-1 = 池子里没有
  function phantomIndex() {
    if (phantomIdx !== -2) return phantomIdx;
    phantomIdx = -1;
    for (let i = 0, n = POOL.count(); i < n; i++) {
      if (POOL.nameAt(i) === PHANTOM_NAME) { phantomIdx = i; break; }
    }
    return phantomIdx;
  }

  /* 把指定下标塞进这一包的第 slot 位；若前面已经抽到同一张，就与末位交换，
   * 否则同一包里会出现两张一模一样的卡（会多算一次重复退款）。 */
  function forceSlot(buf, got, slot, idx) {
    if (idx < 0 || got <= 0 || slot < 0 || slot >= got) return;
    for (let j = 0; j < got; j++) {
      if (j !== slot && buf[j] === idx) { buf[j] = buf[slot]; buf[slot] = idx; return; }
    }
    buf[slot] = idx;
  }

  /* 必得包：一次选出 5 张尚未收集的不同游戏；不足 5 张时返回 0，不扣币也不消耗库存。 */
  function drawNewOnly(cand, rnd, out) {
    const available = [];
    for (let r = 0; r < 6; r++) {
      const arr = cand.byR[r];
      for (let j = 0; j < arr.length; j++) if (!BMAPI.has(owned, arr[j])) available.push(arr[j]);
    }
    if (available.length < 5) return 0;
    for (let k = 0; k < 5; k++) {
      const j = k + Math.floor(rnd() * (available.length - k));
      const tmp = available[k];
      available[k] = available[j];
      available[j] = tmp;
      out[k] = available[k];
    }
    return 5;
  }

  function openBatch(pack, times, opts) {
    const o = opts || {};
    const budgetMs = o.budgetMs || 0;
    const t0 = budgetMs ? Date.now() : 0;
    const res = makeResult();
    const cand = PK.candidates(pack);
    if (!cand.total || PK.remaining(pack) <= 0) {
      // 候选池已全收：此时新卡率 p=0，开包净支出为 0，继续循环会永远不停
      res.coins = state.coins;
      res.exhausted = true;
      return res;
    }
    /* 议价折扣走 priceOf；退款率走 refundOf（两者都读 state.talents）。
     * 必须同源：退款率超过 100% 会出现「重复退得比买的多」→ 无限币。 */
    const price = PK.priceOf(pack);
    const refund = PK.refundOf(pack);
    const rnd = Math.random;
    const bmHas = BMAPI.has, bmSet = BMAPI.set;
    let k = 0;
    const want = (times === undefined || times === null) ? 0x7fffffff : (times | 0);
    const free = o.free === true;

    while (k < want && (free || state.coins >= price)) {
      if (budgetMs && (k & 255) === 0 && Date.now() - t0 > budgetMs) break;
      let got = 0;
      if (pack.newOnly) {
        got = drawNewOnly(cand, rnd, drawBuf);
        if (got < pack.cards) { res.exhausted = true; break; }
      }
      k++;
      if (!free) {
        state.coins -= price;
        res.spent += price;
      }
      if (!pack.newOnly) got = PK.drawPack(pack, cand, rnd, drawBuf);
      /* 新存档的第一包：第 5 张（下标 4）固定《影之刃零》；包不足 5 张就放最后一张。
       * 带保底的包（中文/稀有/名人）不参与，否则替换掉末位会破坏保底承诺。 */
      if (state.stats.packs === 0 && k === 1 && got > 0 && !pack.newOnly && pack.guarantee == null) {
        forceSlot(drawBuf, got, Math.min(4, got - 1), phantomIndex());
      }
      res.packs++; res.cards += got;
      for (let j = 0; j < got; j++) {
        const i = drawBuf[j];
        const r = POOL.rarityAt(i);
        /* 鉴赏家经验：新卡与重复卡同权（用户定），每张都给。
         * 这是唯一能在热路径 O(1) 记 XP 的地方 —— 位图只记新卡，重复次数无法事后反推。 */
        xp += xpWeightOf(r);
        const fresh = !bmHas(owned, i);
        if (res.draws.length < DRAW_LOG_MAX) { res.draws.push(i); res.drawNew.push(fresh); }
        if (!fresh) {
          state.coins += refund; res.refunded += refund; res.dupCount++;
        } else {
          bmSet(owned, i); ownedCount++;
          rarityCnt[r]++;
          res.byRarityNew[r]++;
          res.newCount++;
          if (r > res.bestNew) res.bestNew = r;
          if (r > bestRarity) bestRarity = r;
          if (res.sample.length < PREVIEW_MAX) res.sample.push(i);
          if (res.newByR[r].length < NEWLOG_MAX) res.newByR[r].push(i);
          onNewCard(i);
        }
      }
      if (growSlotsIfNeeded()) res.slotGrew = true;
      if (o.maxNew && res.newCount >= o.maxNew) break;
    }
    // 里程碑名人包
    res.legendGained = grantLegend();
    if (ownedCount >= POOL.count()) res.complete = true;
    res.count = res.packs;
    res.coins = state.coins;
    state.stats.packs += res.packs;
    state.stats.cards += res.cards;
    state.stats.dup += res.dupCount;
    if (bestRarity > (state.stats.best || 0)) state.stats.best = bestRarity;
    if (res.packs) state.bought[pack.id] = (state.bought[pack.id] || 0) + res.packs;
    if (res.packs) touch();
    /* XP 达到新等级时，把对应礼盒排入待领取列表。 */
    if (giftLv < T().levelFromXp(xp)) grantLevelGifts(res);
    /* 升级礼盒先排入待领取列表；不自动开包，也不扣币。 */
    res.coins = state.coins;
    return res;
  }

  /* 把 [giftLv+1, 当前等级] 的礼盒累加到待领取列表，giftLv 推进后读档不会重发。 */
  function grantLevelGifts(parent) {
    const T0 = T();
    const nowLv = T0.levelFromXp(xp);
    if (nowLv <= giftLv) return;
    const groups = {};
    const unlocked = PK.packsFor(ownedCount).filter((p) => p.unlocked && !p.notForSale && p.id !== 'legend');
    for (let lv = giftLv + 1; lv <= nowLv; lv++) {
      const g = T0.giftAt(lv);
      if (g) for (const it of g) groups[it.id] = (groups[it.id] || 0) + it.n;
      const randomN = T0.randomGiftCountAt(lv);
      for (let n = 0; n < randomN && unlocked.length; n++) {
        const picked = unlocked[Math.floor(Math.random() * unlocked.length)];
        groups[picked.id] = (groups[picked.id] || 0) + 1;
      }
    }
    const prevLv = giftLv;
    giftLv = nowLv;
    state.giftLv = giftLv;
    parent.giftLevels = (parent.giftLevels || 0) + (nowLv - prevLv);
    const pointsLv = Math.max(0, nowLv - (state.talentRewardLv || 1));
    if (pointsLv) {
      const earned = pointsLv * 2;
      state.talentPoints = (state.talentPoints || 0) + earned;
      state.talentRewardLv = nowLv;
      parent.talentPointsGained = (parent.talentPointsGained || 0) + earned;
      touch();
    }
    let total = 0;
    for (const id in groups) {
      if (!PK.PACKS[id]) continue;
      const n = groups[id];
      state.pendingGifts[id] = (state.pendingGifts[id] || 0) + n;
      total += n;
    }
    if (total) {
      parent.giftPacks = (parent.giftPacks || 0) + total;
      touch();
    }
  }

  function inventoryCount(id) {
    return Math.max(0, Math.floor((state.packInventory && state.packInventory[id]) || 0));
  }

  function packInventory() {
    return Object.assign({}, state.packInventory || {});
  }

  function pendingGiftCounts() {
    return Object.assign({}, state.pendingGifts || {});
  }

  function claimLevelGifts() {
    const claimed = pendingGiftCounts();
    let any = false;
    for (const id in claimed) {
      const n = Math.max(0, Math.floor(claimed[id] || 0));
      if (!n || !PK.PACKS[id]) continue;
      state.packInventory[id] = inventoryCount(id) + n;
      any = true;
    }
    state.pendingGifts = {};
    if (any) touch();
    return claimed;
  }

  function openStockPack(pack) {
    if (!pack || inventoryCount(pack.id) <= 0) return null;
    const r = openBatch(pack, 1, { free: true });
    if (r.packs > 0) {
      const left = inventoryCount(pack.id) - 1;
      if (left > 0) state.packInventory[pack.id] = left;
      else delete state.packInventory[pack.id];
      touch();
    }
    return r;
  }

  /* 一次买到币不够为止（有上限防死循环） */
  function openUntilBroke(pack, maxPacks) {
    return openBatch(pack, maxPacks || 2000000);
  }

  function grantLegend() {
    let n = 0;
    for (const m of LEGEND_GRANTS) {
      if (ownedCount >= m && state.legendClaimed.indexOf(m) < 0) {
        state.legendClaimed.push(m); n++;
      }
    }
    if (n) {
      state.packInventory.legend = inventoryCount('legend') + n;
      touch();
    }
    return n;
  }

  function collectionMilestones(scope) {
    const key = String(scope || 'all');
    let currentCount = 0, totalCount = 0;
    let rarity = null, rarityName = null, typeIndex = null, typeName = null, typePackId = null;
    if (key === 'all') {
      currentCount = ownedCount;
      totalCount = POOL ? POOL.count() : 0;
    } else {
      const rarityMatch = /^rarity:(\d+)$/.exec(key);
      const typeMatch = /^type:(\d+)$/.exec(key);
      if (rarityMatch) {
        const tier = Number(rarityMatch[1]);
        const counts = POOL && POOL.rarityCount ? POOL.rarityCount() : null;
        if (tier < 0 || tier >= POOL.RARITY.length || !counts) return [];
        rarity = tier;
        rarityName = POOL.RARITY[tier];
        currentCount = rarityCnt[tier] || 0;
        totalCount = counts[tier] || 0;
      } else if (typeMatch) {
        const index = Number(typeMatch[1]);
        const meta = window.__TYPE_PACKS__ && window.__TYPE_PACKS__.meta;
        const stats = PK && PK.ownedStats ? PK.ownedStats() : null;
        if (!meta || index < 0 || index >= meta.length || !stats) return [];
        typeIndex = index;
        typeName = meta[index].name;
        typePackId = meta[index].id;
        currentCount = stats.tag[index] || 0;
        totalCount = meta[index].tot || 0;
      } else return [];
    }

    const claimed = state.milestoneClaimed || [];
    return COLLECTION_MILESTONES.map((base, index) => {
      let id, rewards = {};
      if (key === 'all') {
        id = base.id;
        rewards = Object.assign({}, base.rewards);
      } else if (rarity !== null) {
        id = 'rarity:' + rarity + ':' + base.percent;
        for (const packId in base.rewards) rewards[packId] = Math.ceil(base.rewards[packId] / 2);
      } else {
        id = 'type:' + typeIndex + ':' + base.percent;
        if (base.percent === 100) {
          rewards.newcard = 5;
          rewards.super = 5;
        } else {
          rewards[typePackId] = [5, 10, 10, 10, 15, 15][index];
        }
      }
      const packMilestonePoints = MISC_MILESTONES.packs.talentPoints[index] || 0;
      const talentPoints = packMilestonePoints * (key === 'all' ? 10 : 3);
      const thresholdCount = Math.ceil(totalCount * base.percent / 100);
      return {
        id,
        scope: key,
        rarity,
        rarityName,
        typeIndex,
        typeName,
        percent: base.percent,
        rewards,
        talentPoints,
        currentCount,
        totalCount,
        thresholdCount,
        currentPercent: totalCount ? currentCount / totalCount * 100 : 0,
        unlocked: totalCount > 0 && currentCount >= thresholdCount,
        claimed: claimed.indexOf(id) >= 0,
      };
    });
  }

  function claimCollectionMilestone(id) {
    const key = String(id);
    let m = collectionMilestones('all').find((x) => x.id === key);
    if (!m) {
      const rarityMatch = /^rarity:(\d+):(\d+)$/.exec(key);
      const typeMatch = /^type:(\d+):(\d+)$/.exec(key);
      if (rarityMatch) {
        const tier = Number(rarityMatch[1]);
        m = collectionMilestones('rarity:' + tier).find((x) => x.id === key && x.percent === Number(rarityMatch[2]));
      } else if (typeMatch) {
        const index = Number(typeMatch[1]);
        m = collectionMilestones('type:' + index).find((x) => x.id === key && x.percent === Number(typeMatch[2]));
      }
    }
    if (!m) return { ok: false, reason: 'missing' };
    if ((state.milestoneClaimed || []).indexOf(m.id) >= 0) return { ok: false, reason: 'claimed' };
    if (!m.unlocked) return { ok: false, reason: 'locked' };
    for (const packId in m.rewards) {
      const n = m.rewards[packId];
      if (!PK.PACKS[packId] || n <= 0) continue;
      state.packInventory[packId] = inventoryCount(packId) + n;
    }
    state.talentPoints = (state.talentPoints || 0) + (m.talentPoints || 0);
    state.milestoneClaimed = state.milestoneClaimed || [];
    state.milestoneClaimed.push(m.id);
    touch();
    return { ok: true, rewards: Object.assign({}, m.rewards), talentPoints: m.talentPoints || 0 };
  }

  function specialMilestones() {
    const claimed = state.milestoneClaimed || [];
    const out = [];
    SPECIAL_MILESTONES.forEach((base) => {
      const titleSet = !!base.titleMatcher;
      const namedSet = Array.isArray(base.gameNames);
      const appidSet = Array.isArray(base.appids);
      const dynamicSet = titleSet || namedSet;
      const namesReady = appidSet || dynamicSet ? !!(POOL && POOL.namesReady()) : true;
      const pattern = base.titleMatcher === 'weekday' ? WEEKDAY_TITLE_RE : MONTH_TITLE_RE;
      const games = titleSet
        ? (collectSpecialTitleGames(base.titleMatcher, pattern) || [])
        : namedSet
          ? (collectSpecialNamedGames(base.id, base.gameNames) || [])
          : appidSet
            ? base.appids.map((appid) => {
              const index = POOL.idxOfAppid(appid);
              return {
                index,
                appid,
                name: index >= 0 && POOL.namesReady()
                  ? (POOL.nameAt(index) || '游戏 ' + appid)
                  : index >= 0 ? '名称加载中（' + appid + '）' : '卡池中缺失的游戏（' + appid + '）',
                available: index >= 0,
                owned: index >= 0 && hasOwned(index),
              };
            })
          : base.games.map((game) => {
            const index = POOL.idxOfAppid(game.appid);
            return Object.assign({}, game, {
              index,
              available: index >= 0,
              owned: index >= 0 && hasOwned(index),
            });
          });
      const available = titleSet
        ? namesReady && games.length > 0
        : namedSet
          ? namesReady && games.length === base.gameNames.length && games.every((game) => game.available)
          : games.every((game) => game.available);
      const currentCount = games.reduce((count, game) => count + (game.owned ? 1 : 0), 0);
      const totalCount = games.length;
      const baseId = 'special:' + base.id;

      if (!dynamicSet) {
        out.push({
          id: baseId,
          trackId: base.id,
          title: base.title,
          description: base.description || ('收齐「' + base.collection + '」里的所有游戏。'),
          category: base.category || 'live',
          difficulty: base.difficulty || null,
          games,
          currentCount,
          totalCount,
          targetCount: totalCount,
          label: '全收',
          namesReady,
          talentPoints: base.talentPoints,
          rewardPacks: base.rewardPacks || 0,
          prodBonus: base.prodBonus || 0,
          available,
          unlocked: available && totalCount > 0 && currentCount === totalCount,
          claimed: claimed.indexOf(baseId) >= 0,
        });
        return;
      }

      /* 旧版星期/月名整组领取过的玩家，视为三个阶段都已领取，避免重复发放鉴赏点。 */
      const legacyClaimed = titleSet && claimed.indexOf(baseId) >= 0;
      const stages = [{ percent: 20, points: 1 }, { percent: 50, points: 2 }, { percent: 100, points: 5 }];
      for (const stage of stages) {
        const id = baseId + ':' + stage.percent;
        const targetCount = Math.ceil(totalCount * stage.percent / 100);
        out.push({
          id,
          trackId: base.id,
          title: base.title,
          description: base.description,
          games,
          currentCount,
          totalCount,
          targetCount,
          stagePercent: stage.percent,
          label: stage.percent + '%',
          namesReady,
          talentPoints: stage.points,
          available,
          unlocked: available && currentCount >= targetCount,
          claimed: legacyClaimed || claimed.indexOf(id) >= 0,
        });
      }
    });
    return out;
  }

  function claimSpecialMilestone(id) {
    const key = String(id);
    const m = specialMilestones().find((x) => x.id === key);
    if (!m) return { ok: false, reason: 'missing' };
    if (m.claimed) return { ok: false, reason: 'claimed' };
    if (!m.unlocked) return { ok: false, reason: 'locked' };
    if (m.rewardPacks > 0) {
      state.packInventory.standard = inventoryCount('standard') + m.rewardPacks;
      specialProdCount += m.prodBonus || 0;
    }
    if (m.talentPoints > 0) state.talentPoints = (state.talentPoints || 0) + m.talentPoints;
    state.milestoneClaimed = state.milestoneClaimed || [];
    state.milestoneClaimed.push(m.id);
    touch();
    return {
      ok: true,
      talentPoints: m.talentPoints || 0,
      rewardPacks: m.rewardPacks || 0,
      prodBonus: m.prodBonus || 0,
    };
  }

  function countClaimedSpecialProdBonuses(claimedIds) {
    const claimed = new Set(claimedIds || []);
    return DESIGNED_SPECIAL_MILESTONES.reduce((count, milestone) =>
      count + (claimed.has('special:' + milestone.id) ? (milestone.prodBonus || 0) : 0), 0);
  }

  function miscMilestones(track) {
    const key = String(track || '');
    const def = MISC_MILESTONES[key];
    if (!def) return [];
    const currentCount = key === 'packs' ? (state.stats.packs || 0) : (state.stats.dup || 0);
    const claimed = state.milestoneClaimed || [];
    return def.thresholds.map((threshold, index) => {
      const id = 'misc:' + key + ':' + threshold;
      return {
        id,
        track: key,
        trackName: def.name,
        thresholdCount: threshold,
        currentCount,
        totalCount: threshold,
        label: threshold >= 1000000 ? (threshold / 1000000) + 'M'
          : threshold >= 1000 ? (threshold / 1000) + 'k' : String(threshold),
        talentPoints: def.talentPoints[index],
        unlocked: currentCount >= threshold,
        claimed: claimed.indexOf(id) >= 0,
      };
    });
  }

  function claimMiscMilestone(id) {
    const key = String(id);
    const match = /^misc:(packs|duplicates):(\d+)$/.exec(key);
    if (!match) return { ok: false, reason: 'missing' };
    const m = miscMilestones(match[1]).find((x) => x.id === key);
    if (!m) return { ok: false, reason: 'missing' };
    if (m.claimed) return { ok: false, reason: 'claimed' };
    if (!m.unlocked) return { ok: false, reason: 'locked' };
    state.talentPoints = (state.talentPoints || 0) + m.talentPoints;
    state.milestoneClaimed = state.milestoneClaimed || [];
    state.milestoneClaimed.push(m.id);
    touch();
    return { ok: true, talentPoints: m.talentPoints };
  }

  /* ---------- 展示位手动补漏 ---------- */
  function optimizeSlots() {
    const n = Math.max(slotsFor(ownedCount), placed.length);
    const N = POOL.count();
    const price = POOL.cols().price;
    const hp = [], hi = [];
    let cnt = 0;
    for (let i = 0; i < N; i++) {
      if (!BMAPI.has(owned, i)) continue;
      const p = price[i];
      if (cnt < n) {
        hp.push(p); hi.push(i); cnt++;
        if (cnt === n) buildHeap(hp, hi);
      } else if (p > hp[0]) { hp[0] = p; hi[0] = i; siftDown(hp, hi, 0, cnt); }
    }
    const best = [];
    let m = cnt;
    for (let k = 0; k < cnt; k++) {
      best.push(hi[0]);
      m--;
      if (m > 0) { hp[0] = hp[m]; hi[0] = hi[m]; siftDown(hp, hi, 0, m); }
    }
    best.sort((a, b) => price[b] - price[a]);
    const curSum = slotSum;
    let newSum = 0;
    for (const i of best) newSum += price[i];
    if (newSum > curSum) {
      placed = best.map((i) => i);
      placedPrice = best.map((i) => price[i]);
      slotSum = newSum;
      while (placed.length < slotCount) { placed.push(null); placedPrice.push(-1); }
      if (placed.length > slotCount) { placed.length = slotCount; placedPrice.length = slotCount; }
      state.placed = placed;
      touch();
      return true;
    }
    return false;
  }

  /* ---------- 离线结算 ---------- */
  /* 在线滴答：页面开着时产能按秒实时进账。
   *
   * 【必须同时推进 state.last】否则「领 取 收 益」会把这段在线时间再按离线发一遍。
   *   实测口径：state.last 只在 settleOffline / settleOfflineAuto 里推进，
   *   而 tick() 只加币不推进 —— 开着页面玩 2 小时再点领取，那 2 小时会双发。
   *
   * 【dt > 60 不处理】标签页被浏览器后台节流时 setInterval 降到约 1 次/分钟，
   *   dt 会到 60 以上。这时既不发币、也不推进 last，把这段时长留给
   *   settleOfflineAuto 当离线处理（这样「挂后台 8 小时」仍然算离线收益）。
   */
  function creditOnline(dtSec, now) {
    if (!(dtSec > 0)) return 0;
    const gain = coinsPerSec() * dtSec;
    state.coins += gain;
    state.last = now || Date.now();
    touch();
    return gain;
  }

  /* 在线自动开包：与离线共用所选包与手速冷却；每次冷却开启一包。 */
  function autoOpenOnline(dtSec) {
    if (!(dtSec > 0) || !autoUnlocked() || !autoEnabled()) return null;
    const packId = state.autoPack;
    let pack = packId && PK.PACKS[packId] && !PK.PACKS[packId].notForSale
      ? PK.PACKS[packId] : null;
    if (!pack) return null;
    if (PK.remaining(pack) <= 0) {
      const std = PK.PACKS.standard;
      if (!std || PK.remaining(std) <= 0) return null;
      pack = std;
    }
    onlineAutoElapsed = Math.min(autoCdSec(), onlineAutoElapsed + dtSec);
    if (onlineAutoElapsed < autoCdSec() || state.coins < PK.priceOf(pack)) return null;
    let result = openBatch(pack, 1);
    if (result.exhausted && result.packs === 0 && pack.id !== 'standard') {
      const std = PK.PACKS.standard;
      if (std && PK.remaining(std) > 0) {
        pack = std;
        result = openBatch(pack, 1);
      }
    }
    if (result.packs > 0) {
      onlineAutoElapsed = Math.max(0, onlineAutoElapsed - autoCdSec());
      return { pack, result };
    }
    return null;
  }

  /* 纯收益部分：O(1)，瞬时完成。 */
  function settleOffline(now) {
    const t = now || Date.now();
    const dt = Math.max(0, (t - state.last) / 1000);
    const cap = offlineCapSec();
    const capped = Math.min(dt, cap);
    const gain = coinsPerSec() * capped;
    state.coins += gain;
    state.last = t;
    touch();
    return { dt, capped, gain, overflow: Math.max(0, dt - cap), cap, coinsPerSec: coinsPerSec() };
  }

  /* 带自动开包的离线结算：按小时分段，每段「产能进账 → 开包到币不足」。   * 分帧执行，budgetMs 内跑多少算多少，余下的 setTimeout 续跑。
   * 返回 Promise<summary>；进度通过 onProgress({hoursLeft, newCount, packs}) 上报。
   *
   * 为什么按小时而不是一次性：产能随展示位增长，一次性算会低估后期收益。
   * 为什么还要分帧：末期一天能开几十万包、上百万抽，同步跑会卡住主线程。 */
  /* 每小时包数上限由手速天赋决定（180s→20 包，15s→240 包）；
   * 50000 改为绝对护栏，只在存档被篡改到 CD≤0 时兜底，正常流程摸不到。 */
  const OFFLINE_PACKS_PER_HOUR = 50000;

  function settleOfflineAuto(now, opts) {
    onlineAutoElapsed = 0; // 离线时段由本次结算处理，避免在线冷却重复计时
    const o = opts || {};
    const budgetMs = o.budgetMs || 10;
    const packId = o.packId !== undefined ? o.packId : state.autoPack;
    /* 自动开包没解锁就当没选包：离线只进币，卡留给玩家自己开。
     * 不在这里把 packId 清空 —— 玩家解锁前选过什么，解锁后直接沿用。 */
    const unlocked = autoUnlocked();
    const enabled = unlocked && autoEnabled();
    let pack = enabled && packId && PK.PACKS[packId] && !PK.PACKS[packId].notForSale
      ? PK.PACKS[packId] : null;
    let packFallback = false;
    /* 兜底（不是自动选包）：玩家手选了一个候选池已抽干的定向包 —— 比如精选包把 SR 以上收完后，
     * 池里只剩已收集的卡，每包净支出 0、币一分不花，离线收益会整段白攒。
     * 此时回落到标准包继续收，并把 fallback 标出来给 UI 提示「换个包吧」。 */
    if (pack && PK.remaining(pack) <= 0) {
      const std = PK.PACKS.standard;
      if (std && PK.remaining(std) > 0) { pack = std; packFallback = true; }
    }

    const t = now || Date.now();
    const dt = Math.max(0, (t - state.last) / 1000);
    const cap = offlineCapSec();
    const capped = Math.min(dt, cap);
    if (capped <= 0 || !pack) {
      const r = settleOffline(t);
      return Promise.resolve({
        dt, capped: r.capped, gain: r.gain, overflow: r.overflow, cap: r.cap,
        packs: 0, newCount: 0, cards: 0, byRarityNew: [0, 0, 0, 0, 0, 0],
        newByR: [[], [], [], [], [], []], bestNew: -1,
        sample: [], auto: false, locked: !unlocked && packId, paused: unlocked && !autoEnabled(),
      });
    }

    const summary = {
      dt, capped, cap, overflow: Math.max(0, dt - cap),
      gain: 0, packs: 0, cards: 0, newCount: 0, dupCount: 0,
      byRarityNew: [0, 0, 0, 0, 0, 0], bestNew: -1,
      newByR: [[], [], [], [], [], []],
      sample: [], auto: true, packId: pack.id, packFallback, paused: false,
      slotGrew: false, legendGained: 0,
    };
    const hours = Math.ceil(capped / 3600);
    let h = 0;
    let pendingHour = false;   // true = 当前时段的币还没开完
    let hourPacks = 0;         // 当前时段已开包数
    let hourPackLimit = 0;     // 按当前时段实际秒数与手速冷却折算

    return new Promise((resolve) => {
      function frame() {
        const t0 = Date.now();
        for (;;) {
          if (!autoEnabled()) {
            const remainingSec = Math.max(0, capped - h * 3600);
            if (remainingSec > 0) {
              const gain = coinsPerSec() * remainingSec;
              state.coins += gain;
              summary.gain += gain;
            }
            summary.paused = true;
            summary.auto = false;
            state.last = t;
            touch();
            resolve(summary);
            return;
          }
          if (!pendingHour) {
            if (h >= hours) {
              state.last = t;
              touch();
              resolve(summary);
              return;
            }
            const span = Math.min(3600, capped - h * 3600);
            h++;
            const gain = coinsPerSec() * span;
            state.coins += gain;
            summary.gain += gain;
            pendingHour = true;
            hourPacks = 0;
            hourPackLimit = Math.min(OFFLINE_PACKS_PER_HOUR, Math.floor(span / autoCdSec()));
          }
          // 把这一小时的币开完（产能也随展示位提升而变，所以每小时都取最新产能）
          if (PK.remaining(pack) <= 0) {
            // 中途抽干：先回落标准包，别让剩下的币白攒
            if (!packFallback && PK.PACKS.standard && PK.remaining(PK.PACKS.standard) > 0) {
              pack = PK.PACKS.standard; packFallback = true;
              summary.packFallback = true; summary.packId = pack.id;
              continue;
            }
            pendingHour = false; summary.exhausted = true; continue;
          }
          const packPrice = PK.priceOf(pack);
          const perHourCap = hourPackLimit;
          if (state.coins >= packPrice && hourPacks < perHourCap) {
            /* 每小时封顶：手速天赋决定 CD=180→15s，对应 20→240 包/小时。
             * 50000 是防篡改护栏。退款率满级 100% 时池子抽干后净支出=0，
             * 没有 CD 护栏会空转到 400 万包；CD 让离线节奏回到设计稿口径。
             * hourPacks 按小时累计：openBatch 会被 budgetMs 截断，只传上限无效。 */
            const r = openBatch(pack, perHourCap - hourPacks, { budgetMs: 8 });
            hourPacks += r.packs;
            summary.packs += r.packs;
            summary.cards += r.cards;
            summary.newCount += r.newCount;
            summary.dupCount += r.dupCount;
            summary.bestNew = Math.max(summary.bestNew, r.bestNew);
            for (let x = 0; x < 6; x++) summary.byRarityNew[x] += r.byRarityNew[x];
            for (let x = 0; x < 6; x++) {
              const dst = summary.newByR[x], src = r.newByR[x];
              for (let y = 0; y < src.length && dst.length < NEWLOG_MAX; y++) dst.push(src[y]);
            }
            if (summary.sample.length < PREVIEW_MAX) {
              for (const s of r.sample) { if (summary.sample.length >= PREVIEW_MAX) break; summary.sample.push(s); }
            }
            if (r.slotGrew) summary.slotGrew = true;
            summary.legendGained += r.legendGained;
            summary.giftLevels = (summary.giftLevels || 0) + (r.giftLevels || 0);
            summary.giftPacks = (summary.giftPacks || 0) + (r.giftPacks || 0);
            summary.giftNew = (summary.giftNew || 0) + (r.giftNew || 0);
            if (r.packs === 0) pendingHour = false;   // 币不够一包了
          } else {
            pendingHour = false;
          }
          if (Date.now() - t0 > budgetMs) {
            if (o.onProgress) o.onProgress({ hoursLeft: hours - h, hours, summary });
            setTimeout(frame, 0);
            return;
          }
        }
      }
      frame();
    });
  }

  /* ---------- 开局 ---------- */
  /* 开局不白送卡。新手资源就是 freshState 里的 90 币 —— 正好 3 包标准包（30 币/5 张），
   * 由玩家自己开，也就是「3 个新手包，一包五张卡」= 15 款。
   *
   * 【为什么删掉原来的送卡】以前这里送 5 张 R 档卡预填展示位，于是开局图鉴就有 5 款，
   * 玩家再拿 90 币开掉 3 包，总数变成 20 款，和设计不符（用户 2026-12-08 报的「开局就有 20 张」）。
   *
   * 【删了会不会没产能】不会。onNewCard 在 `placed.length < slotCount` 时自动往空位里塞，
   * 所以第一包开出的头 5 张就会占满 5 格展示位，产能从第一包起就有了。
   *
   * 【为什么保留函数名】boot 的新档分支（state==='none'）与 reset() 都在调它。
   * 现在它只负责把新档标脏，否则首次 5 秒内刷新会再生成一次新档（重置刚花的币）。 */
  function seedStarters() {
    if (ownedCount > 0) return false;
    touch();
    return true;
  }

  /* ---------- 固定游戏交换码 ---------- */
  const EXCHANGE_DAILY_LIMIT = 10;
  function localDayKey() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') +
      '-' + String(d.getDate()).padStart(2, '0');
  }
  function exchangeFee(count) {
    const raw = 100 * Math.pow(1.5, Math.max(0, Math.floor(count || 0)));
    if (!Number.isFinite(raw)) return Number.MAX_SAFE_INTEGER;
    return Math.min(Number.MAX_SAFE_INTEGER, Math.round(raw * 100) / 100);
  }
  function exchangeDisplayFee() { return exchangeFee(state.exchangeDisplayCount); }
  function exchangeImportFee() { return exchangeFee(state.exchangeImportCount); }
  function hasRevealedExchange(i) {
    if (i < 0 || i >= POOL.count()) return false;
    return (state.exchangeRevealed || []).indexOf(POOL.appidAt(i)) >= 0;
  }
  function revealExchangeCode(i) {
    if (i < 0 || i >= POOL.count() || !BMAPI.has(owned, i))
      return { ok: false, reason: 'unowned' };
    if (hasRevealedExchange(i)) return { ok: true, already: true, fee: 0 };
    const fee = exchangeDisplayFee();
    if (state.coins < fee) return { ok: false, reason: 'funds', fee, coins: state.coins };
    state.coins = Math.round((state.coins - fee) * 100) / 100;
    state.exchangeDisplayCount++;
    state.exchangeRevealed.push(POOL.appidAt(i));
    touch();
    return { ok: true, fee, coins: state.coins };
  }
  function exchangeStatus() {
    const today = localDayKey();
    if (state.exchangeDate !== today) {
      state.exchangeDate = today;
      state.exchangeAttempts = 0;
      touch();
    }
    const used = Math.max(0, Math.floor(state.exchangeAttempts || 0));
    return {
      used,
      remaining: Math.max(0, EXCHANGE_DAILY_LIMIT - used),
      limit: EXCHANGE_DAILY_LIMIT,
      fee: exchangeImportFee(),
    };
  }
  function redeemExchangeCode(code) {
    let status = exchangeStatus();
    if (status.remaining <= 0) return { ok: false, reason: 'limit', remaining: 0 };
    state.exchangeAttempts = status.used + 1;
    touch();
    status = exchangeStatus();
    const i = POOL.idxFromExchangeCode(code);
    if (i < 0) return { ok: false, reason: 'invalid', remaining: status.remaining };
    if (BMAPI.has(owned, i)) return { ok: false, reason: 'owned', index: i, remaining: status.remaining };
    const fee = exchangeImportFee();
    if (state.coins < fee) return { ok: false, reason: 'funds', index: i, fee, remaining: status.remaining };

    state.coins = Math.round((state.coins - fee) * 100) / 100;
    state.exchangeImportCount++;
    const r = POOL.rarityAt(i);
    BMAPI.set(owned, i);
    ownedCount++;
    rarityCnt[r]++;
    if (r > bestRarity) bestRarity = r;
    if (r > (state.stats.best || 0)) state.stats.best = r;
    state.stats.cards++;
    xp += xpWeightOf(r);
    onNewCard(i);
    growSlotsIfNeeded();
    grantLegend();
    if (giftLv < T().levelFromXp(xp)) grantLevelGifts({});
    touch();
    return { ok: true, index: i, fee, remaining: status.remaining };
  }

  /* ---------- 快照 / 恢复（存档格式由 save.js 管） ---------- */
  function snapshot() {
    state.placed = placed;
    state.recent = recent.slice(-RECENT_MAX);
    state.stats.best = bestRarity;
    return {
      v: SAVE_VERSION,
      poolCount: state.poolCount,
      appidHash: state.appidHash,
      coins: Math.round(state.coins * 100) / 100,
      exchangeDate: state.exchangeDate || '',
      exchangeAttempts: Math.max(0, Math.floor(state.exchangeAttempts || 0)),
      exchangeDisplayCount: Math.max(0, Math.floor(state.exchangeDisplayCount || 0)),
      exchangeImportCount: Math.max(0, Math.floor(state.exchangeImportCount || 0)),
      exchangeRevealed: (state.exchangeRevealed || []).slice(),
      talentPoints: Math.max(0, Math.floor(state.talentPoints || 0)),
      last: state.last,
      owned: owned,                    // Uint8Array，save.js 转 base64
      placed: placed.slice(),
      recent: recent.slice(),
      stats: Object.assign({}, state.stats),
      bought: Object.assign({}, state.bought),
      packInventory: Object.assign({}, state.packInventory),
      pendingGifts: Object.assign({}, state.pendingGifts),
      giftSystemVersion: 1,
      seenPacks: state.seenPacks.slice(),
      autoPack: state.autoPack,
      autoEnabled: state.autoEnabled !== false,
      legendLeft: state.legendLeft,
      legendClaimed: state.legendClaimed.slice(),
      milestoneClaimed: (state.milestoneClaimed || []).slice(),
      xp: Math.round(xp),
      giftLv,
      talentRewardLv: Math.max(1, Math.floor(state.talentRewardLv || 1)),
      talentMilestoneBackfillVersion: Math.max(0, Math.floor(state.talentMilestoneBackfillVersion || 0)),
      talents: T().normalizeTalents(state.talents),
    };
  }

  /* 恢复：位图直接替换，然后重建所有派生量（稀有度计数、展示位总和、最近列表） */
  function restore(snap) {
    if (!snap) return false;
    if (snap.poolCount !== POOL.count() || snap.appidHash !== POOL.appidHash()) {
      throw new Error('存档与当前卡池不匹配（' + snap.poolCount + '/' + snap.appidHash +
        ' vs ' + POOL.count() + '/' + POOL.appidHash() + '），需迁移或放弃。不静默覆盖。');
    }
    owned = BMAPI.copy(snap.owned);
    ownedCount = BMAPI.count(owned);
    // 重建稀有度计数（6 次扫位图太贵，用 each 一次）
    rarityCnt = [0, 0, 0, 0, 0, 0];
    bestRarity = 0;
    const rarity = POOL.rarityArr();
    BMAPI.each(owned, (i) => { rarityCnt[rarity[i]]++; });
    for (let t = 5; t >= 0; t--) if (rarityCnt[t] > 0) { bestRarity = t; break; }

    state.coins = snap.coins || 0;
    state.exchangeDate = typeof snap.exchangeDate === 'string' ? snap.exchangeDate : '';
    state.exchangeAttempts = Math.max(0, Math.floor(snap.exchangeAttempts || 0));
    state.exchangeDisplayCount = Math.max(0, Math.floor(snap.exchangeDisplayCount || 0));
    state.exchangeImportCount = Math.max(0, Math.floor(snap.exchangeImportCount || 0));
    state.exchangeRevealed = Array.isArray(snap.exchangeRevealed) ? snap.exchangeRevealed.slice() : [];
    state.talentPoints = Math.max(0, Math.floor(snap.talentPoints || 0));
    state.last = snap.last || Date.now();
    state.poolCount = snap.poolCount;
    state.appidHash = snap.appidHash;
    state.stats = Object.assign({ packs: 0, cards: 0, dup: 0, best: 0, openedAt: Date.now() }, snap.stats || {});
    state.bought = snap.bought || {};
    /* bought 是历史开包统计，旧档没有库存字段，不能把它误认成未开启的库存包。 */
    state.packInventory = Object.assign({}, snap.packInventory || {});
    /* 老版本里程碑名人包只记在 legendLeft，转成真正可开的库存。 */
    const legacyLegend = Math.max(0, Math.floor(snap.legendLeft || 0));
    if (legacyLegend) state.packInventory.legend = inventoryCount('legend') + legacyLegend;
    state.pendingGifts = Object.assign({}, snap.pendingGifts || {});
    state.giftSystemVersion = 1;
    state.seenPacks = snap.seenPacks || ['standard'];
    state.autoPack = snap.autoPack !== undefined ? snap.autoPack : 'standard';
    state.autoEnabled = snap.autoEnabled !== false; // 老存档沿用旧版默认开启状态
    state.legendLeft = 0;
    state.legendClaimed = snap.legendClaimed || [];
    state.milestoneClaimed = (snap.milestoneClaimed || []).map(String);
    state.talentMilestoneBackfillVersion = Math.max(0, Math.floor(snap.talentMilestoneBackfillVersion || 0));
    if (state.talentMilestoneBackfillVersion < 1) {
      const alreadyClaimed = new Set(state.milestoneClaimed);
      let retroPoints = 0;
      for (const milestone of DESIGNED_SPECIAL_MILESTONES) {
        if (milestone.talentPoints > 0 && alreadyClaimed.has('special:' + milestone.id)) {
          retroPoints += milestone.talentPoints;
        }
      }
      if (retroPoints) {
        state.talentPoints += retroPoints;
        touch();
      }
      state.talentMilestoneBackfillVersion = 1;
    }
    if (state.talentMilestoneBackfillVersion < 2) {
      let retroCollectionPoints = 0;
      const stageIndex = new Map(COLLECTION_MILESTONES.map((m, index) => [String(m.percent), index]));
      for (const id of state.milestoneClaimed) {
        let match = /^(\d+)$/.exec(id);
        let multiplier = 10;
        if (!match) {
          match = /^(?:rarity|type):\d+:(\d+)$/.exec(id);
          multiplier = 3;
        }
        if (!match) continue;
        const index = stageIndex.get(match[1]);
        if (index !== undefined) retroCollectionPoints += (MISC_MILESTONES.packs.talentPoints[index] || 0) * multiplier;
      }
      if (retroCollectionPoints) {
        state.talentPoints += retroCollectionPoints;
        touch();
      }
      state.talentMilestoneBackfillVersion = 2;
    }
    specialProdCount = countClaimedSpecialProdBonuses(state.milestoneClaimed);
    state.talents = T().normalizeTalents(snap.talents);
    /* 旧档没有 xp 字段：按当前稀有度计数补算一次新卡 XP（重复卡无从追溯，只能从 0 起）。
     * 不静默塞一个高等级 —— 那会让礼盒在第一次读档时连锁发放几十包，玩家莫名其妙。 */
    xp = snap.xp || 0;
    giftLv = Math.max(1, snap.giftLv || 1);
    // XP 落后于 giftLv 时（异常档）不倒退，按 giftLv 对应的门槛保底，避免礼盒重发
    if (T().levelFromXp(xp) < giftLv) xp = Math.max(xp, T().xpThreshold(giftLv));
    const currentLevel = T().levelFromXp(xp);
    const pointsAwardedThrough = Math.max(1, Math.min(currentLevel, Math.floor(snap.talentRewardLv || 1)));
    if (currentLevel > pointsAwardedThrough) {
      state.talentPoints += (currentLevel - pointsAwardedThrough) * 2;
      touch();
    }
    state.talentRewardLv = currentLevel;

    slotCount = slotsFor(ownedCount);
    nextSlotThreshold = nextSlotAt(ownedCount);
    placed = (snap.placed || []).slice();
    placedPrice = [];
    slotSum = 0;
    for (const i of placed) {
      if (i == null) { placedPrice.push(-1); continue; }
      const p = POOL.priceAt(i);
      placedPrice.push(p); slotSum += p;
    }
    while (placed.length < slotCount) { placed.push(null); placedPrice.push(-1); }
    recent = (snap.recent || []).slice(-RECENT_MAX);

    // 存档里可能缺位（旧版本），补齐
    fillEmptySlots();
    /* 旧档的展示位是按「顶掉最便宜的一格」攒出来的，顺序是乱的；读档后统一排序一次，
     * 免得老玩家进来看到的还是乱序（新档从第一包起就已经有序，这里不会改动）。 */
    normalizeSlots();
    PK.clearCandidateCache();      // collected 计数基于旧 owned，必须重建
    return true;
  }

  /* 清档 */
  function reset() {
    PK.clearCandidateCache();       // 否则上一局的 collected 会让 remaining() 提前判满
    owned = BMAPI.create(POOL.count());
    ownedCount = 0; rarityCnt = [0, 0, 0, 0, 0, 0]; bestRarity = 0;
    placed = []; placedPrice = []; slotSum = 0;
    slotCount = SEED_SLOTS; nextSlotThreshold = SLOT_MILESTONES[0];
    recent = [];
    specialProdCount = 0;
    xp = 0; giftLv = 1;
    state = freshState();
    seedStarters();
    return state;
  }

  /* ---------- 天赋购买 ---------- */
  /* 返回 {ok, reason, cost, lv}；reason 直接对应 UI 提示：
   *   'max' 已满 / 'level' 鉴赏家等级不够 / 'prereq' 前置不足 / 'points' 鉴赏点不足 */
  function talentInfo(id) {
    const t = state && state.talents;
    const b = T().byId(id);
    if (!b || !t) return null;
    const lv = T().lvOf(t, b);
    const maxed = lv >= b.levels;
    const cost = maxed ? 0 : b.costs[lv];
    const gate = maxed ? 0 : b.gate[lv];
    const myLv = T().levelFromXp(xp);
    const pre = maxed ? null : T().prereq(b, t);
    let reason = null;
    if (maxed) reason = 'max';
    else if (pre) reason = 'prereq';
    else if (myLv < gate) reason = 'level';
    else if (state.talentPoints < cost) reason = 'points';
    return {
      id, name: b.name, desc: b.desc, kind: b.kind,
      lv, max: b.levels, cost, gate, myLv, reason,
      prereq: pre?.name ?? null, prereqId: pre?.id ?? null,
      prereqNeed: pre?.need ?? 0, prereqLevel: pre?.level ?? 0,
      assumed: T().ASSUMED_PRICE.indexOf(id) >= 0,
    };
  }

  function buyTalent(id) {
    const info = talentInfo(id);
    if (!info) return { ok: false, reason: 'unknown' };
    if (info.reason) return { ok: false, reason: info.reason, info };
    state.talentPoints -= info.cost;
    const b = T().byId(id);
    if (b.kind === 'bargain') {
      state.talents.bargain[b.packId] = info.lv + 1;
      // 折扣改变包价，候选池与包展示需重算
      PK.clearCandidateCache();
    } else {
      state.talents[id] = info.lv + 1;
      if (b.kind === 'eye' || b.kind === 'group') PK.clearCandidateCache();
      if (b.kind === 'display') {
        slotCount = slotsFor(ownedCount);                   // 立即扩容，不必等里程碑
        while (placed.length < slotCount) { placed.push(null); placedPrice.push(-1); }
        fillEmptySlots();
        nextSlotThreshold = nextSlotAt(ownedCount);
      }
    }
    touch();
    renderTalentHook();
    return { ok: true, lv: info.lv + 1, cost: info.cost, info: talentInfo(id) };
  }

  let talentHook = null;
  function onTalentChange(fn) { talentHook = fn; }
  function renderTalentHook() { if (talentHook) talentHook(); }

  /* ---------- 查询 ---------- */
  function hasOwned(i) { return BMAPI.has(owned, i); }
  function rarityBreakdown() {
    const out = {};
    const R = POOL.RARITY;
    for (let t = 0; t < 6; t++) out[R[t]] = rarityCnt[t];
    return out;
  }
  function debug() {
    return {
      ownedCount, coins: state.coins, talentPoints: state.talentPoints || 0, slotCount, placedCount: placed.filter((x) => x != null).length,
      slotSum, coinsPerSec: coinsPerSec(), bestRarity, rarityCnt: rarityCnt.slice(),
      nextSlotAt: nextSlotThreshold, offlineCapH: offlineCapHours(),
    };
  }

  window.SC = window.SC || {};
  window.SC.eco = {
    SAVE_KEY, SAVE_VERSION, SLOT_MILESTONES, OFFLINE_BASE_H, OFFLINE_MAX_H, OFFLINE_MILESTONES, LEGEND_GRANTS,
    AUTO_UNLOCK_LEVEL, autoUnlocked, autoEnabled, autoOpenCountdown, setAutoEnabled, COLLECTION_MILESTONES,
    setOutputDiv, outputDiv,
    attach, reset, seedStarters,
    slotsFor, nextSlotAt, offlineCapSec, offlineCapHours, levelInfo,
    coinsPerSec, coinsPerDay, secondsPerPack, slotCards, slotSum: () => slotSum,
    prodMul, specialProdBonus: () => specialProdCount, autoCdSec, autoPacksPerHour,
    placeCard, removeSlot, slotPriceAt,
    openBatch, openStockPack, openUntilBroke, optimizeSlots, growSlotsIfNeeded,
    inventoryCount, packInventory, pendingGiftCounts, claimLevelGifts,
    exchangeStatus, redeemExchangeCode, exchangeDisplayFee, exchangeImportFee,
    hasRevealedExchange, revealExchangeCode,
    collectionMilestones, claimCollectionMilestone,
    specialMilestones, claimSpecialMilestone, miscMilestones, claimMiscMilestone,
    settleOffline, settleOfflineAuto, creditOnline, autoOpenOnline,
    talentInfo, buyTalent, onTalentChange,
    snapshot, restore, hasOwned, ownedBm: () => owned, ownedCount: () => ownedCount,
    xpNow: () => xp, giftLvNow: () => giftLv,
    rarityBreakdown, recentList: () => recent.slice(), bestRarity: () => bestRarity,
    state: () => state, placedList: () => placed.slice(),
    drawBuf: () => drawBuf, debug,
  };
})();
