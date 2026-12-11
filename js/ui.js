/* 主界面：4 tab（开包 / 图鉴 / 展示位 / 设置），布局照 Steam 手机版。
 *
 * 【启动顺序】卡池 meta+core → attach 经济 → 读档 → 首屏渲染 → 离线结算（分帧）→ 名字/封面后台补
 *   先渲染再结算，避免结算把首屏拖白。
 * 【图鉴】增量加载（首屏 60 格，滚到底再 +60）而不是完整虚拟滚动：
 *   一屏 20 格 × canvas 绘制 ≈ 2ms，60 格 6ms，增量足够；完整虚拟滚动留到真机实测卡再上。
 *   名字搜索要走全量 20 万次 substring，只做防抖 + 截断 200 条。
 */
(function () {
  'use strict';

  const P = window.SC.pool, PK = window.SC.packs, ECO = window.SC.eco,
    SAVE = window.SC.save, DISC = window.SC.disc, BM = window.SC.bm;

  const RNAME = ['?', 'N', 'R', 'SR', 'SSR', 'UR'];
  const CLS = ['Q', 'N', 'R', 'SR', 'SSR', 'UR'];

  const $ = (id) => document.getElementById(id);
  const content = $('content');

  const st = {
    packId: 'standard',
    mode: 'all',
    rar: -1,
    q: '',
    sort: 'index',       // 图鉴排序：index=上架顺序（默认，appid 升序）price/new/rarity
    colList: null,       // 筛选后的下标数组
    busy: false,
  };

  function toast(msg, ms) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.remove('on'), ms || 2200);
  }

  function playGameSound(kind) {
    const sound = window.SC && window.SC.unbind && window.SC.unbind.sound;
    if (sound) sound(kind);
  }

  function fmt(n) {
    if (n >= 100000) return (n / 10000).toFixed(1) + ' 万';
    return Math.round(n).toLocaleString('en-US');
  }
  function coinsStr(n) {
    const v = Math.round(n);
    return v.toLocaleString('en-US');
  }
  /* 钱包金额照 Steam 惯例：千分位 + 两位小数（90.00）。
   * 只给钱包用；coinsStr 还兼着「已收 N 张」的整数场景，不能合并。
   * 【命名】不能叫 moneyStr —— 本文件后半段已有 moneyStr(fen)，那是「分→¥元」的卡价
   *   格式化，函数声明提升会把它盖掉，钱包就会把 90 币渲染成 ¥0.90（实测踩过）。 */
  function walletStr(n) {
    return n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  /* ---------- 存档 codec（Chromium 原生 gzip） ---------- */
  function browserCodec() {
    if (typeof CompressionStream !== 'function' || typeof DecompressionStream !== 'function') return null;
    const conv = (stream) => new Response(stream).arrayBuffer().then((a) => new Uint8Array(a));
    return {
      gzip: (u8) => conv(new Blob([u8]).stream().pipeThrough(new CompressionStream('gzip'))),
      gunzip: (u8) => conv(new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'))),
    };
  }

  /* ---------- 导航行（图鉴 / 钱包 / 鉴赏家等级） ---------- */
  /* 按「上屏字符串」比较而不是按数值阈值：两位小数下只要分位变了就必然重画，
   * 分位没变就一次 DOM 都不写（0.047 币/秒时约 5Hz，不是每帧）。 */
  let lastCoinsStr = '';
  let talentNoticeSignature = null;
  let hasClaimableTalentMilestone = false;
  function refreshTalentMilestoneNotice(state) {
    const stats = state.stats || {};
    const claimedCount = (state.milestoneClaimed || []).length;
    const typeMeta = window.__TYPE_PACKS__ && window.__TYPE_PACKS__.meta || [];
    const namesReady = P.namesReady ? P.namesReady() : true;
    const signature = [
      ECO.ownedCount(), stats.packs || 0, stats.dup || 0, claimedCount,
      namesReady ? 1 : 0, typeMeta.length,
    ].join(':');
    if (signature === talentNoticeSignature) return;
    talentNoticeSignature = signature;

    const hasAvailablePointReward = (items) => items.some((item) =>
      item.unlocked && !item.claimed && item.talentPoints > 0);
    const collectionScopes = ['all'];
    for (let i = 0; i < P.RARITY.length; i++) collectionScopes.push('rarity:' + i);
    for (let i = 0; i < typeMeta.length; i++) collectionScopes.push('type:' + i);
    hasClaimableTalentMilestone = collectionScopes.some((scope) =>
      hasAvailablePointReward(ECO.collectionMilestones(scope)));
    if (!hasClaimableTalentMilestone) {
      hasClaimableTalentMilestone = hasAvailablePointReward(ECO.specialMilestones());
    }
    if (!hasClaimableTalentMilestone) {
      hasClaimableTalentMilestone = ['packs', 'duplicates'].some((track) =>
        hasAvailablePointReward(ECO.miscMilestones(track)));
    }
  }
  function renderTop() {
    const state = ECO.state();
    refreshTalentMilestoneNotice(state);
    const c = state.coins;
    const cs = walletStr(c);
    if (cs !== lastCoinsStr) {
      $('coins').textContent = cs;
      lastCoinsStr = cs;
    }
    const talentPoints = Math.max(0, Math.floor(state.talentPoints || 0));
    $('talentPointsTop').textContent = fmt(talentPoints);
    const showTalentDot = talentPoints > 0 || hasClaimableTalentMilestone;
    $('talentPointDot').hidden = !showTalentDot;
    $('tabbar').querySelector('[data-tab="curator"]').setAttribute('aria-label',
      showTalentDot ? (talentPoints > 0 ? '鉴赏家，有未使用的鉴赏点' : '鉴赏家，有可领取的鉴赏点奖励') : '鉴赏家');
    $('cps').textContent = '+' + ECO.coinsPerSec().toFixed(3) + ' 币/秒';
    const owned = ECO.ownedCount(), N = P.count();
    const pct = owned / N * 100;
    $('ownedPct').textContent = (pct < 0.1 ? pct.toFixed(3) : pct.toFixed(1)) + '%';
    $('ownedCnt').textContent = '已收 ' + coinsStr(owned) + ' 款';
    const lv = ECO.levelInfo();
    $('lvNow').textContent = 'Lv ' + lv.lv;
    $('lvNow').style.color = lv.color;
    $('lvFill').style.width = (lv.inLv * 100).toFixed(1) + '%';
    renderAutoControl();
  }

  let lastAutoCountdown = null;
  function renderAutoControl() {
    const unlocked = ECO.autoUnlocked();
    const enabled = ECO.autoEnabled();
    const toggle = $('autoToggle');
    toggle.disabled = !unlocked;
    toggle.setAttribute('aria-checked', String(unlocked && enabled));
    $('autoToggleText').textContent = !unlocked ? '未解锁' : enabled ? '开启' : '停止';
    $('autoState').textContent = !unlocked ? '鉴赏等级 20 解锁自动开包'
      : enabled ? '在线与离线自动开包已开启' : '在线与离线自动开包已停止';
    const seconds = ECO.autoOpenCountdown();
    const label = seconds == null ? '在线倒计时 —'
      : seconds > 0 ? '在线倒计时 ' + Math.floor(seconds / 60).toString().padStart(2, '0') + ':' + (seconds % 60).toString().padStart(2, '0')
      : '在线倒计时 00:00 · 等待开启';
    if (label !== lastAutoCountdown) {
      $('autoCountdown').textContent = label;
      lastAutoCountdown = label;
    }
  }

  /* ---------- 拖拽滚动：界面里每个能滚的地方，鼠标按住就能拖 ----------
   * 为什么只管鼠标/笔（pointerType !== 'touch'）：触摸的原生滚动带惯性、回弹与
   *   滚动链，自己接管只会更差；桌面浏览器里鼠标本来就没有「滑动」这回事，
   *   隐藏滚动条后（scrollbar-width:none）就彻底没法滚了 —— 这才是要补的缺口。
   * 四个必须处理的坑：
   *   1) pointerdown 不能立刻 setPointerCapture：捕获后事件目标变成容器，
   *      卡片的 click 就再也点不中。→ 超过 5px 阈值才 capture。
   *   2) scroll-snap 会让 scrollLeft 赋值被不断吸回对齐点，拖动变「一格一格跳」。
   *      → 拖动期间临时 scrollSnapType:none，松手恢复（顺带得到松手自动对齐）。
   *   3) 竖排容器（.content）里套了横排容器（#packs / #filters），冒泡会双滚。
   *      → pointerdown 时用 closest('[data-dragx]') 把内层横排容器让出去。
   *   4) 横向容器上竖向滚轮事件完全没反应。→ 有横向溢出时把 deltaY 折算给 scrollLeft。
   */
  const DRAG_TH = 5;
  function bindDragScroll(el, axis) {
    if (!el || el.__dragScroll) return;
    el.__dragScroll = true;
    const horiz = axis === 'x';
    el.dataset[horiz ? 'dragx' : 'dragy'] = '1';
    let pid = null, sx = 0, sy = 0, ox = 0, oy = 0, moved = false, snapPrev = '';

    const canH = () => el.scrollWidth - el.clientWidth > 2;
    const canV = () => el.scrollHeight - el.clientHeight > 2;

    el.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch' || e.button !== 0) return;
      // 手势属于更内层的横排容器时，自己不接管
      const inner = e.target.closest && e.target.closest('[data-dragx]');
      if (inner && inner !== el) return;
      pid = e.pointerId;
      sx = e.clientX; sy = e.clientY;
      ox = el.scrollLeft; oy = el.scrollTop;
      moved = false;
    });

    el.addEventListener('pointermove', (e) => {
      if (pid === null || e.pointerId !== pid) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (!moved) {
        if (Math.abs(dx) < DRAG_TH && Math.abs(dy) < DRAG_TH) return;
        const ok = horiz ? canH() : (canV() || canH());
        if (!ok) { pid = null; return; }        // 没得滚就别抢点击
        moved = true;
        try { el.setPointerCapture(pid); } catch (_) { /* 老浏览器忽略 */ }
        snapPrev = el.style.scrollSnapType;
        el.style.scrollSnapType = 'none';
        document.body.classList.add('dragging');
      }
      if (horiz) {
        el.scrollLeft = ox - dx;
      } else {
        el.scrollTop = oy - dy;
        if (canH()) el.scrollLeft = ox - dx;
      }
    });

    function end(e) {
      if (pid === null || (e && e.pointerId !== pid)) return;
      const wasMoved = moved;
      pid = null; moved = false;
      el.style.scrollSnapType = snapPrev;
      document.body.classList.remove('dragging');
      if (wasMoved) el.__dragAt = Date.now();
    }
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('lostpointercapture', end);

    /* 拖完那一下浏览器仍会补发 click（卡片会被误选），捕获阶段吃掉它 */
    el.addEventListener('click', (e) => {
      if (el.__dragAt && Date.now() - el.__dragAt < 300) {
        el.__dragAt = 0;
        e.stopPropagation();
        e.preventDefault();
      }
    }, true);

    if (horiz) {
      el.addEventListener('wheel', (e) => {
        if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;   // 触控板横向手势交给原生
        if (!canH()) return;
        e.preventDefault();
        const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1;
        el.scrollLeft += e.deltaY * k;
      }, { passive: false });
    }
  }

  function enableDragScroll() {
    bindDragScroll($('packs'), 'x');
    bindDragScroll($('filters'), 'x');
    bindDragScroll(content, 'y');                 // 主内容区（内含 #packs，已互相让开）
    bindDragScroll($('rvgrid'), 'y');             // 图鉴筛选弹层
    bindDragScroll($('rpGroups'), 'y');           // 战报分组
    bindDragScroll($('dwrap'), 'y');              // 详情页
    bindDragScroll(document.querySelector('#dpick .dpk'), 'y');  // 替换卡弹层
  }

  /* ---------- 折扣与活动（卡包横滑） ---------- */
  const PACK_HUE = {
    standard: 205, bulk: 198, bulk20: 184, legend: 46, newcard: 133, super: 287,
    cn: 353, cjk: 22, r: 268, sr: 45, rare: 330,
  };
  const PACK_LABEL = {
    standard: '', bulk: '', bulk20: '', cjk: '中文名', r: 'R+', sr: 'SR+', rare: 'SSR+',
  };
  /* 商店与自动开包共用顺序。未单列的奖励包跟在名人包后；
   * 动态类型包保留注册时的相对顺序，统一排在最后。 */
  const PACK_ORDER = {
    standard: 0, bulk: 1, bulk20: 2, legend: 3, newcard: 4, super: 5,
    rare: 6, sr: 7, r: 8, cn: 9, cjk: 10,
  };
  function sortPackList(list, inventory) {
    const originalOrder = new Map(list.map((p, i) => [p.id, i]));
    return list.sort((a, b) => {
      if (inventory) {
        const stockA = (inventory[a.id] || 0) > 0 ? 0 : 1;
        const stockB = (inventory[b.id] || 0) > 0 ? 0 : 1;
        if (stockA !== stockB) return stockA - stockB;
      }
      const rankA = PACK_ORDER[a.id] === undefined ? 100 : PACK_ORDER[a.id];
      const rankB = PACK_ORDER[b.id] === undefined ? 100 : PACK_ORDER[b.id];
      return rankA - rankB || originalOrder.get(a.id) - originalOrder.get(b.id);
    });
  }
  /* 类型包：副标题显示分组；色相按分组给，8 组横滑时一眼能分辨。 */
  const TYPE_HUE = {
    '建设经营': 120, '策略': 200, '动作': 350, '角色扮演': 272,
    '卡牌解谜叙事': 40, '题材世界': 300, '驾驶体育音乐': 178, '社交介质': 18,
  };
  {
    const t = window.__TYPE_PACKS__;
    if (t && t.meta) for (const m of t.meta) {
      PACK_LABEL[m.id] = m.group;
      PACK_HUE[m.id] = TYPE_HUE[m.group] === undefined ? 205 : TYPE_HUE[m.group];
    }
  }

  /* 包价统一走 PK.priceOf（议价天赋）；退款率由 refundOf 管，UI 只显示实付价。
   * 原来的 p.price 直接读必须全部换掉，否则买了议价后 UI 仍显示原价。 */
  const packPrice = (p) => PK.priceOf(p);
  function priceStr(p) {
    const v = packPrice(p);
    return Number.isInteger(v) ? String(v) : v.toFixed(1);
  }
  function unitStr(p) { return (Math.round(packPrice(p) / p.cards * 100) / 100).toString(); }
  /* 一句话说明「这个包只出什么」。
   * 类型包必须写出来：它单价 12 币是标准包（6 币）的两倍，如果卡片上只看到贵一倍，
   * 玩家会以为是坑；贵的那部分买的就是「只出这一类」。 */
  function packNote(p) {
    return p.type === 'tag' ? '仅含' + p.name + '类游戏' : (PACK_LABEL[p.id] || '全池');
  }
  function cntStr(n) { return n >= 10000 ? (n / 10000).toFixed(1) + '万' : n.toLocaleString('en-US'); }

  /* autoPack 下拉的构建版本（ownedCount）。类型包会随收藏解锁，列表要跟着重建，见 renderSet。 */
  let autoPackVer = -1;

  /* 卡池大小缓存：candidates() 首次要为 20 万条建一次筛后数组，
   * 不能放进每帧渲染路径；同一种包的池固定，缓存一次就够。 */
  const poolSizeCache = {};
  function poolSizeOf(p) {
    if (poolSizeCache[p.id] === undefined) {
      /* candidates() 返回的是 {byR, counts, ...} 而不是数组，张数要按档累加 */
      poolSizeCache[p.id] = PK.candidates(p).counts.reduce((a, b) => a + b, 0);
    }
    return poolSizeCache[p.id];
  }

  /* 商店横排的重建键：开放集合 + 价格 + 当前选中。
   * openOnce 每开一包都会调 renderPacks（否则新解锁的类型包要等下次 renderAll 才出现），
   * 但绝大多数时候没有新包解锁，重建 40+ 张卡（每张都是一次 96×132 canvas 绘制）纯属浪费，
   * 所以先比键，键没变就只更新分页器。 */
  let packsKey = '';

  function renderPacks() {
    const box = $('packs');
    const owned = ECO.ownedCount();
    /* 只列「现在就能买」的包：没到解锁门槛的直接不出现 —— 灰着一张卡挂在商店里，
     * 玩家会以为「攒够币就能买」，实际是先要收够卡数，语义是两码事。
     * 名人包（legend）是里程碑免费发的，本来就不在商店列表。
     * 「币不够」不在此列：买不起的包照常显示，只让 CTA 变暗。 */
    const inventory = ECO.packInventory();
    const list = PK.packsFor(owned).filter((p) => p.id !== 'legend' && (p.unlocked || (inventory[p.id] || 0) > 0));
    if ((inventory.legend || 0) > 0) list.push(PK.PACKS.legend);
    for (const id of ['newcard', 'super']) if ((inventory[id] || 0) > 0) list.push(PK.PACKS[id]);
    sortPackList(list, inventory);
    /* 存档里可能停在一个此刻不可见且没有库存的包，回落到标准包。 */
    if (!list.some((p) => p.id === st.packId)) st.packId = 'standard';
    const key = st.packId + '|' + list.map((p) => p.id + ':' + packPrice(p) + ':' + (inventory[p.id] || 0)).join(',');
    if (key === packsKey) { updatePager(); return; }
    packsKey = key;
    box.innerHTML = '';
    for (const p of list) {
      const count = inventory[p.id] || 0;
      const el = document.createElement('div');
      el.className = 'hcard' + (p.id === st.packId ? ' on' : '') + (count === 0 ? ' no-stock' : '');
      el.innerHTML =
        '<div class="art"><canvas></canvas><span class="cnt">×' + count + '</span></div>' +
        '<div class="meta">' +
        '<div class="nm">' + p.name + '</div>' +
        '<div class="sub">' + (p.notForSale ? '里程碑奖励 · ' : priceStr(p) + ' 币 · ') + '内含 ' + p.cards + ' 款游戏</div>' +
        '</div>';
      el.addEventListener('click', () => {
        st.packId = p.id;
        renderPacks(); renderHero();
      });
      box.appendChild(el);

      const cv = el.querySelector('canvas');
      paintPackStack(cv, p.id, 96, 132);
    }
    updatePager();
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  const caseClosed = new Image();
  const caseOpen = new Image();
  const casePaints = new WeakMap();
  function refreshCaseArt() {
    if (!appReady) return;
    packsKey = '';
    renderPacks();
    renderHero();
    for (const icon of $('gcList').querySelectorAll('canvas[data-pack-id]')) {
      paintPackStack(icon, icon.dataset.packId, 58, 48);
    }
    window.SC.unbind?.refreshCase();
  }
  caseClosed.onload = refreshCaseArt;
  caseOpen.onload = () => window.SC.unbind?.refreshCase();
  caseClosed.src = 'img/pack/jewel-case-closed.webp';
  caseOpen.src = 'img/pack/jewel-case-open.webp';

  const printedCases = new Map();
  let openingCase = null;
  let blankCaseLid = null;

  function caseCanvas(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  function caseWithoutEmblem() {
    if (blankCaseLid) return blankCaseLid;
    const canvas = caseCanvas(440, 500);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(caseClosed, 0, 0, 440, 500);
    // Replace the disc emblem inside the insert with the surrounding painted tones.
    const x0 = 130, y0 = 243, width = 194, height = 101;
    const patch = ctx.getImageData(x0, y0, width, height);
    const source = new Uint8ClampedArray(patch.data);
    for (let y = 1; y < height - 1; y++) {
      const v = y / (height - 1);
      for (let x = 1; x < width - 1; x++) {
        const u = x / (width - 1);
        const radius = Math.hypot((x + x0 - 227) / 94, (y + y0 - 293) / 48);
        const weight = Math.max(0, Math.min(1, (1 - radius) / .15));
        if (!weight) continue;
        const i = (y * width + x) * 4;
        for (let channel = 0; channel < 3; channel++) {
          const left = source[(y * width) * 4 + channel];
          const right = source[(y * width + width - 1) * 4 + channel];
          const top = source[x * 4 + channel];
          const bottom = source[((height - 1) * width + x) * 4 + channel];
          const paint = (left * (1 - u) + right * u + top * (1 - v) + bottom * v) / 2;
          patch.data[i + channel] = source[i + channel] * (1 - weight) + paint * weight;
        }
      }
    }
    ctx.putImageData(patch, x0, y0);
    blankCaseLid = canvas;
    return canvas;
  }

  function printedCase(id, hue, forOpening) {
    if (forOpening && openingCase?.id === id) return openingCase.canvas;
    if (!forOpening && printedCases.has(id)) return printedCases.get(id);
    const canvas = caseCanvas(440, 500);
    const ctx = canvas.getContext('2d');
    ctx.filter = 'hue-rotate(' + (hue - 205) + 'deg)';
    ctx.drawImage(caseWithoutEmblem(), 0, 0);
    ctx.filter = 'none';

    const print = caseCanvas(256, 256);
    DISC.drawTypeSilhouette(print.getContext('2d'), id, 103, 129, 130, 146);

    // These four corners are the paper insert in the closed-case illustration.
    // Project each scanline with the wider edge nearest the viewer.
    const far = { left: 77, right: 371, y: 219 };
    const near = { left: 26, right: 412, y: 374 };
    const ratio = (far.right - far.left) / (near.right - near.left);
    const depth = (v) => v * ratio / (1 + (ratio - 1) * v);
    ctx.globalAlpha = .88;
    for (let y = 0; y < print.height; y++) {
      const p = depth(y / print.height);
      const q = depth((y + 1) / print.height);
      const left = far.left + (near.left - far.left) * p;
      const right = far.right + (near.right - far.right) * p;
      ctx.drawImage(print, 0, y, print.width, 1,
        left, far.y + (near.y - far.y) * p, right - left, (near.y - far.y) * (q - p));
    }
    // Keep small shop thumbnails and only one full-resolution animation cover.
    if (forOpening) {
      openingCase = { id, canvas };
      return canvas;
    }
    const thumbnail = caseCanvas(220, 250);
    thumbnail.getContext('2d').drawImage(canvas, 0, 0, 220, 250);
    printedCases.set(id, thumbnail);
    return thumbnail;
  }

  // The artwork supplies both lid poses. Canvas only places the sprites and moves the tear strip.
  function hasVisibleCaseBody(artwork) {
    if (!artwork || typeof artwork.getContext !== 'function') return false;
    try {
      const ctx = artwork.getContext('2d');
      const center = ctx.getImageData(artwork.width >> 1, artwork.height >> 1, 1, 1).data;
      return center[3] > 32;
    } catch (_) {
      return false;
    }
  }

  function paintPackStack(cv, id, width, height, motion) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const pixelWidth = Math.round(width * dpr), pixelHeight = Math.round(height * dpr);
    if (cv.width !== pixelWidth || cv.height !== pixelHeight) {
      cv.width = pixelWidth;
      cv.height = pixelHeight;
    }
    cv.style.width = width + 'px';
    cv.style.height = height + 'px';
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (motion) casePaints.set(cv, [id, width, height, motion]);
    if (!caseClosed.complete || !caseClosed.naturalWidth) return;

    const typeBadge = DISC.typeBadgeInfo(id);
    const hue = PACK_HUE[id] ?? 205;
    const boxCount = id === 'bulk20' ? 9 : id === 'bulk' ? 6 : 3;
    const extraBoxes = boxCount - 3; // The base illustration already contains three.
    const spineHeight = 14;
    const extraHeight = extraBoxes * spineHeight;
    const stageScale = width / 280;
    const zoom = boxCount === 9 ? .74 : boxCount === 6 ? .87 : 1;
    const scale = motion ? stageScale * zoom : Math.min(width / 240, height / (174 + extraHeight));
    const centerY = motion ? 100 * stageScale + 55 * (stageScale - scale)
      : height / 2 - (86 + extraHeight / 2) * scale;
    const open = caseOpen.naturalWidth ? motion?.open || 0 : 0;
    const pull = motion?.pull || 0;
    const snap = motion?.snap || 0;
    const shake = Math.sin(snap * Math.PI * 3) * (1 - snap) * 4;

    ctx.save();
    ctx.translate(width / 2, centerY);
    ctx.scale(scale, scale);
    ctx.translate(-140 + shake, 0);
    ctx.filter = hue === 205 ? 'none' : 'hue-rotate(' + (hue - 205) + 'deg)';

    const left = 27, top = -97, spriteWidth = 226, spriteHeight = 257;
    function drawExtraSpines(sprite) {
      const pixelWidth = sprite.naturalWidth || sprite.width;
      const pixelHeight = sprite.naturalHeight || sprite.height;
      // The lowest case provides a complete spine with its top seam and latch.
      const fromY = Math.round(pixelHeight * .915);
      for (let i = 0; i < extraBoxes; i++) {
        ctx.drawImage(sprite, 0, fromY, pixelWidth, pixelHeight - fromY,
          left, top + spriteHeight + i * spineHeight - 1, spriteWidth, spineHeight + 1);
      }
    }

    const hingeY = 14;
    const flip = Math.min(1, Math.max(0, (open - .08) / .24));
    if (open > 0) {
      // Base and tray stay in place while the illustrated lid unfolds from the hinge.
      ctx.save();
      ctx.beginPath(); ctx.rect(0, hingeY, 280, 200 + extraHeight); ctx.clip();
      drawExtraSpines(caseOpen);
      ctx.drawImage(caseOpen, left, top, spriteWidth, spriteHeight);
      ctx.restore();

      ctx.save();
      ctx.translate(0, hingeY);
      ctx.scale(1, Math.max(.01, open));
      ctx.translate(0, -hingeY);
      ctx.beginPath(); ctx.rect(0, top, 280, hingeY - top); ctx.clip();
      ctx.drawImage(caseOpen, left, top, spriteWidth, spriteHeight);
      ctx.restore();
    }
    if (flip < 1) {
      ctx.globalAlpha = 1 - flip;
      let sprite = caseClosed;
      if (typeBadge?.solid || DISC.hasPackSilhouette?.(id)) {
        let artwork = null;
        try { artwork = printedCase(id, hue, Boolean(motion)); } catch (_) {}
        if (hasVisibleCaseBody(artwork)) {
          sprite = artwork;
          ctx.filter = 'none';
        }
      }
      drawExtraSpines(sprite);
      ctx.drawImage(sprite, left, top, spriteWidth, spriteHeight);
      ctx.globalAlpha = 1;
    }
    ctx.filter = 'none';

    if (snap < 1) {
      const drift = snap * 66, lift = pull * 32, split = 76 - lift;
      function strip(points, start, end) {
        ctx.beginPath();
        points.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
        ctx.closePath();
        const ink = ctx.createLinearGradient(178, 0, 218, 0);
        ink.addColorStop(0, start);
        ink.addColorStop(1, end);
        ctx.fillStyle = ink;
        ctx.fill();
      }
      ctx.globalAlpha = 1 - snap;
      strip([[174,12-lift-drift],[200,12-lift-drift],[210+drift,split-drift],[180+drift,split-drift]],
        '#3d546c', '#26374b');
      strip([[180-drift*.4,split+drift],[210-drift*.4,split+drift],[218-drift,158+extraHeight+drift],[187-drift,158+extraHeight+drift]],
        '#314960', '#202e3e');
      roundRect(ctx, 173 + drift, 7 - lift - drift, 22, 12, 3);
      ctx.fillStyle = 'hsl(' + hue + ',59%,72%)';
      ctx.fill();
    }
    ctx.restore();

    if (motion) return;
    if (typeBadge) {
      if (!typeBadge.solid) {
        const size = Math.max(18, Math.min(24, width * .25));
        DISC.drawTypeBadge(ctx, width - size * .62, size * .64, size, typeBadge);
      }
      cv.title = typeBadge.name + ' 类型包';
      cv.setAttribute('aria-label', cv.title);
    } else {
      cv.removeAttribute('title');
      cv.removeAttribute('aria-label');
    }
  }
  Object.assign(window.SC.ui = window.SC.ui || {}, {
    paintPackStack,
    refreshPackStack(cv) {
      const args = casePaints.get(cv);
      if (args) paintPackStack(cv, ...args);
    },
  });

  function updatePager() {
    const box = $('packs');
    requestAnimationFrame(() => {
      const max = box.scrollWidth - box.clientWidth;
      const p = max > 0 ? box.scrollLeft / max : 0;
      const track = box.parentNode.querySelector('.pager .track b');
      if (track) { track.style.left = (p * 66) + '%'; }
    });
  }

  /* ---------- 精选和推荐（大卡包） ---------- */
  function curPack() { return PK.PACKS[st.packId] || PK.PACKS.standard; }

  function renderHero() {
    const p = curPack();
    $('heroName').textContent = p.name;
    const stock = ECO.inventoryCount(p.id);
    $('heroSub').textContent = stock > 0
      ? '库存 ' + stock + ' 包 · 内含 ' + p.cards + ' 款游戏'
      : priceStr(p) + ' 币 · ' + p.cards + ' 张 · 每张新卡 ' + unitStr(p) + ' 币';
    $('heroNote').textContent = packNote(p) + (stock > 0 ? ' · 库存包可免费开启' : ' · ' + cntStr(poolSizeOf(p)) + '款');
    const coins = ECO.state().coins;
    const price = packPrice(p);
    const afford = stock > 0 || coins >= price;
    /* 有库存包时优先免费开包，否则按币价购买。 */
    $('cta').className = 'hero-cta' + (afford ? '' : ' spent');
    $('cta').textContent = stock > 0 ? '开启库存包 · 剩 ' + stock + ' 包'
      : afford ? '开启一包' : '还差 ' + Math.ceil(price - coins) + ' 币';
    paintPackStack($('heroPack'), p.id, 96, 138);
  }

  function renderRecent() {
    const box = $('recent');
    const list = ECO.recentList();
    box.innerHTML = '';
    if (!list.length) {
      box.innerHTML = '<div class="empty" style="grid-column:1/-1"><b>还没有卡</b>点上方「开启一包」抽第一张</div>';
      return;
    }
    const tail = list.slice(-6).reverse();
    for (const i of tail) box.appendChild(makeGCard(i));
    queueRefreshCovers();
  }

  /* ---------- 封面可见性调度（图鉴 / 最近获得） ----------
   * 图鉴只渲染视口那几行（见下方「窗口化」），一格挂一张解码位图就够；
   * 但仍只给「视口 ±300px」那十几格取图，滚出去就撤掉 src
   * （canvas 大光盘一直垫在底下，撤图后自然回到原样）。
   * 判定不用 IntersectionObserver：实测本机 headless 里运行时新建的 IO 回调不刷新、
   * 结果不可断言；而图鉴窗口里节点本来就少，直接量 rect 更准也更便宜。 */
  const ART_H = 100;          // 图区高度（makeGCard 的 canvas 就是按这个画的）
  const GAP = 8;              // .virt-items 的 grid gap
  const COVER_PAD = 300;
  const liveCovers = new Set();
  let coverRaf = 0;
  let coverTimer = 0;

  function dropCover(el) {
    const img = el.querySelector('.cov');
    el.classList.remove('hasCover');
    if (img) img.removeAttribute('src');
  }

  function markCover(el, seen) {
    const img = el.querySelector('.cov');
    if (!img) return;
    if (!el.classList.contains('hasCover') && !img.getAttribute('src')) {
      requestCover(img, +el.dataset.i, (ok) => { if (ok && el.isConnected) el.classList.add('hasCover'); });
    }
    liveCovers.add(el);
    seen.add(el);
  }

  function refreshGridCovers() {
    const seen = new Set();
    const ct = content.getBoundingClientRect();
    const items = $('virtInner').querySelector('.virt-items');
    /* 图鉴：窗口里只有十几格，逐格量 rect 比按行索引算更稳——行高真的变了也不会错位 */
    if (items && items.children.length) {
      for (const el of items.children) {
        const r = el.getBoundingClientRect();
        if (r.width && r.bottom > ct.top - COVER_PAD && r.top < ct.bottom + COVER_PAD) markCover(el, seen);
      }
    }
    /* 最近获得：只有 6 张，直接量 */
    const recent = $('recent');
    for (const el of recent.children) {
      if (!el.offsetParent) continue;          // 换到别的 tab 时 .page 是 display:none，别给它取图
      const r = el.getBoundingClientRect();
      if (r.bottom > ct.top - COVER_PAD && r.top < ct.bottom + COVER_PAD) markCover(el, seen);
    }
    for (const el of liveCovers) {
      if (seen.has(el) && el.isConnected) continue;
      dropCover(el);
      liveCovers.delete(el);
    }
  }

  function flushCovers() {
    if (coverRaf) { cancelAnimationFrame(coverRaf); coverRaf = 0; }
    if (coverTimer) { clearTimeout(coverTimer); coverTimer = 0; }
    refreshGridCovers();
  }

  function queueRefreshCovers() {
    if (coverRaf || coverTimer) return;
    coverRaf = requestAnimationFrame(flushCovers);
    coverTimer = setTimeout(flushCovers, 150);   // 同 queueWindow：rAF 不回调时的兜底
  }

  function makeGCard(i, opts) {
    const rar = P.rarityAt(i);
    const el = document.createElement('div');
    el.className = 'gcard';
    el.dataset.i = i;
    if (opts && opts.owned === false) el.style.opacity = '.34';
    const art = document.createElement('div');
    art.className = 'art';
    const cv = document.createElement('canvas');
    /* 同步先把图区高度写死：paintArt 在 rAF 里才跑，若不预置，卡片一挂上 DOM
     * 量到的是 canvas 默认 150px，窗口行高就会算错（窗口化按行高定位，差 1px 就错行）。 */
    cv.style.height = ART_H + 'px';
    art.appendChild(cv);
    const cov = document.createElement('img');
    cov.className = 'cov';
    cov.alt = '';
    cov.decoding = 'async';
    art.appendChild(cov);
    el.appendChild(art);
    const badge = document.createElement('span');
    badge.className = 'star s-' + CLS[rar];
    badge.textContent = RNAME[rar];
    el.appendChild(badge);
    if (st.sort === 'new') {
      const y = P.yearAt(i);
      if (y) {
        const yt = document.createElement('span');
        yt.className = 'yr';
        yt.textContent = y;
        el.appendChild(yt);
      }
    }
    const bar = document.createElement('div');
    bar.className = 'bar';
    const nm = document.createElement('span');
    nm.className = 'rv';
    const n = DISC.nameOf(i);
    nm.textContent = n;
    bar.appendChild(nm);
    const sz = document.createElement('span');
    sz.className = 'sz s-' + CLS[rar];
    const pr = P.priceAt(i);
    sz.textContent = pr > 0 ? '¥' + (pr / 100).toFixed(0) : '免费';
    bar.appendChild(sz);
    el.appendChild(bar);
    el.addEventListener('click', () => openDetail(i));
    requestAnimationFrame(() => {
      const w = art.clientWidth || 179;
      DISC.paintArt(cv, i, w, 100, 34, true, w / 2, 50);
    });
    return el;
  }

  /* ---------- 开包动作 ---------- */
  /* 玩家手动点击一次只开一包；批量离线结算和在线自动开包由各自逻辑处理。 */
  function openOnce() {
    if (st.busy) return;
    const p = curPack();
    const stock = ECO.inventoryCount(p.id);
    if (!stock && ECO.state().coins < packPrice(p)) {
      const need = Math.ceil(packPrice(p) - ECO.state().coins);
      const mins = Math.ceil(need / Math.max(ECO.coinsPerSec(), 1e-9) / 60);
      toast('还差 ' + need + ' 币，约 ' + (mins < 1 ? '不到 1' : mins) + ' 分钟后够');
      return;
    }
    const r = stock ? ECO.openStockPack(p) : ECO.openBatch(p, 1);
    if (!r || r.exhausted) {
      toast(p.newOnly ? '必得包需要至少 5 款未收集游戏，库存已保留' : '这个包已经抽干了，换一个包');
      return;
    }
    /* renderPacks 不能漏：类型包是按「已收该类 10 款」动态开放的，
     * 只刷 top/recent/hero 的话，新解锁的包要等下一次 renderAll（读档/离线结算）才出现。 */
    renderTop(); renderRecent(); renderHero(); renderPacks();
    /* openBatch 已经把币、收藏、重复返还全部落库；这里只是回放，动画不碰事务。
       手动 / 在线自动开包走解捆演出，离线战报仍旧走 #reveal。 */
    if (window.SC.unbind && window.SC.unbind.play) {
      SC.unbind.play(p, r);
    } else {
      showResult(p, r);          // unbind.js 未加载时的兜底
    }
    invalidateCollect();
    const notices = [];
    if (r.giftPacks) notices.push('鉴赏家升级，礼盒 ' + r.giftPacks + ' 包待领取');
    if (r.talentPointsGained) notices.push('获得鉴赏点 ×' + fmt(r.talentPointsGained));
    if (r.legendGained) notices.push('收藏里程碑：名人包 ×' + r.legendGained + ' 已放入库存');
    if (r.newCount === 0) notices.push('全是重复卡，返还 ' + Math.round(r.refunded) + ' 币');
    if (notices.length) toast(notices.join(' · '), 3200);
  }

  /* 大卡：单张包（稀有 / 名人）沿用原来的主视觉 */
  function paintBigCard(i) {
    const rar = P.rarityAt(i);
    const art = $('rvart');
    art.innerHTML = '';
    const cv = document.createElement('canvas');
    art.appendChild(cv);
    const star = $('rvstar');
    star.className = 'rvstar ' + CLS[rar];
    star.textContent = RNAME[rar];
    $('rvname').textContent = DISC.nameOf(i);
    const pr = P.priceAt(i);
    const bits = [];
    if (pr > 0) bits.push('¥' + (pr / 100).toFixed(0));
    if (P.isToll(i)) bits.push('天价升档');
    if (P.yearAt(i)) bits.push(P.yearAt(i) + ' 年');
    $('rvsub').textContent = bits.join(' · ');
    DISC.paintSoloDisc(cv, i, 132, true);
    /* 单张大卡也复用同一个详情浮层，与其它卡位行为一致 */
    art.dataset.card = i;
    art.style.cursor = 'pointer';
    art.onclick = () => openDetail(i);
  }

  /* 网格里的一张：小光盘 + 名字 + 档位/价格 + 新/重复角标；点开进详情。
   * fresh 传 null = 不画角标（离线战报里全是新卡，满屏「新」字反而吵）。
   * R 是光盘半径 —— paintSoloDisc 会按 R*2+8 定画布，所以战报那种密排的格子要传小一点。 */
  function makeResultCard(i, fresh, R) {
    const rar = P.rarityAt(i);
    const el = document.createElement('div');
    el.className = 'rvc';
    el.dataset.card = String(i);

    const cv = document.createElement('canvas');
    el.appendChild(cv);

    if (fresh !== null) {
      const bd = document.createElement('div');
      bd.className = 'badge ' + (fresh ? 'new' : 'dup');
      bd.textContent = fresh ? '新' : '重复';
      el.appendChild(bd);
    }

    const nm = document.createElement('div');
    nm.className = 'n';
    nm.textContent = DISC.nameOf(i);
    el.appendChild(nm);

    const q = document.createElement('div');
    q.className = 'q ' + CLS[rar];
    const pr = P.priceAt(i);
    q.textContent = RNAME[rar] + (pr > 0 ? ' ¥' + (pr / 100).toFixed(0) : '');
    el.appendChild(q);

    el.addEventListener('click', () => openDetail(i));
    DISC.paintSoloDisc(cv, i, R || 30, false);
    return el;
  }

  function refreshResultNames() {
    const cards = document.querySelectorAll('.rvc[data-card]');
    for (const card of cards) {
      const name = P.nameAt(Number(card.dataset.card));
      if (name == null) continue;
      const label = card.querySelector('.n');
      if (label) label.textContent = name;
    }
    if (window.SC.unbind && window.SC.unbind.refreshNames) window.SC.unbind.refreshNames();
  }

  /* 开包结果页：一包几张就显示几张。
   * 以前只把 `r.sample` 里最稀有的那张放大 —— sample 只存「新卡」且上限 24，
   * 所以开 5 张只看到 1 张（用户 2026-12-08 报的）。
   * 现在按 r.draws 铺网格：含重复卡、保持抽出的原始顺序，第一包第 5 张的彩蛋也能看见。 */
  function showResult(p, r) {
    const list = r.draws || [];
    if (!list.length) return;
    const grid = $('rvgrid');
    const art = $('rvart');
    const single = list.length === 1;

    $('rvhead').textContent = p.name + ' · ' + list.length + ' 张' +
      (r.newCount ? ' · 新 ' + r.newCount : '') +
      (r.dupCount ? ' · 重复 ' + r.dupCount : '');

    $('rvstar').style.display = single ? '' : 'none';
    $('rvname').style.display = single ? '' : 'none';
    $('rvsub').style.display = single ? '' : 'none';

    if (single) {
      grid.classList.remove('show');
      grid.innerHTML = '';
      art.style.display = '';
      paintBigCard(list[0]);
    } else {
      art.style.display = 'none';
      art.innerHTML = '';
      grid.innerHTML = '';
      grid.classList.add('show');
      for (let j = 0; j < list.length; j++) {
        grid.appendChild(makeResultCard(list[j], !!(r.drawNew && r.drawNew[j])));
      }
      grid.scrollTop = 0;
    }

    $('reveal').classList.add('show');
  }

  $('rvclose').addEventListener('click', () => $('reveal').classList.remove('show'));
  $('reveal').addEventListener('click', (e) => { if (e.target.id === 'reveal') $('reveal').classList.remove('show'); });

  /* ---------- 离线战报 ----------
   * 自动开包是引擎里的批量循环（一次可能开几千包），过程里没有单包事件可挂动画，
   * 所以只能在整段结算结束后一次性汇报。结构：
   *   总额（币 / 包 / 新款）→ 六档分组（>20 款默认折叠，展开时才画）→ 收下
   */
  const REPORT_FOLD_AT = 20;

  /* 战报里的包数 / 重复数动辄几百万、上千万，千分位长得没法读 —— 过万折成「万」。
   * 币不动：那是玩家真正关心的收益，宁可长一点也要精确到个位。 */
  function bigNum(n) {
    if (n < 10000) return fmt(n);
    const w = n / 10000;
    if (w >= 100) return fmt(Math.round(w)) + ' 万';
    return w.toFixed(1).replace(/\.0$/, '') + ' 万';
  }

  function showReport(s) {
    const p = PK.PACKS[s.packId];
    const durationLabel = s.capped < 60
      ? Math.round(s.capped) + ' 秒'
      : s.capped < 3600
        ? (s.capped / 60).toFixed(1) + ' 分钟'
        : (s.capped / 3600).toFixed(1) + ' 小时';
    const meta = ['离线 ' + durationLabel];
    if (s.giftLevels) meta.push('鉴赏家升级 ×' + s.giftLevels + ' · 礼盒 ' + (s.giftPacks || 0) + ' 包待领取');
    if (s.talentPointsGained) meta.push('升级获得鉴赏点 ×' + fmt(s.talentPointsGained));
    if (s.legendGained) meta.push('收藏里程碑：名人包 ×' + s.legendGained + ' 已放入库存');
    if (s.locked) meta.push('鉴赏等级 20 后，在天赋树点亮「自动开包」');
    else if (s.paused) meta.push('自动开包已停止，仅结算离线收益');
    else if (s.packs === 0 && s.gain > 0) meta.push('金币不足以开启一包');
    else if (s.packs === 0 && s.gain <= 0) meta.push('本次没有离线收益');
    if (p && s.packs > 0) meta.push('自动使用 ' + p.name);
    if (s.packFallback) meta.push('原包已抽干 · 回落标准包');
    if (s.overflow > 0) meta.push('超出封顶 ' + (s.overflow / 3600).toFixed(1) + ' 小时');
    $('rpMeta').textContent = meta.join(' · ');

    const cells = [
      ['+' + fmt(Math.round(s.gain)), '币'],
      [bigNum(s.packs), '包'],
      [bigNum(s.newCount), '新款'],
    ];
    let html = '';
    for (const c of cells) html += '<span><b>' + c[0] + '</b>' + c[1] + '</span>';
    if (s.dupCount) {
      const rebateLv = ECO.state().talents.rebate || 0;
      html += '<s>重复 ' + bigNum(s.dupCount) + '张 · 返还 ' + Math.round(50 + 2 * rebateLv) + '%</s>';
    }
    $('rpStats').innerHTML = html;

    const box = $('rpGroups');
    box.innerHTML = '';
    let groups = 0;
    for (let r = 5; r >= 0; r--) {
      const cnt = s.byRarityNew[r] || 0;
      if (!cnt) continue;
      groups++;
      const list = (s.newByR && s.newByR[r]) || [];
      const open = cnt <= REPORT_FOLD_AT;

      const wrap = document.createElement('div');
      wrap.className = 'rpg' + (open ? ' open' : '');

      const head = document.createElement('button');
      head.className = 'rph';
      head.innerHTML = '<span class="q ' + CLS[r] + '">' + RNAME[r] + '</span>' +
        '<span class="c">' + fmt(cnt) + ' 款</span>' +
        '<span class="a">' + (open ? '收起' : '展开') + '<i>▸</i></span>';
      wrap.appendChild(head);

      const body = document.createElement('div');
      body.className = 'rpb';
      const grid = document.createElement('div');
      grid.className = 'rpgrid';
      body.appendChild(grid);
      wrap.appendChild(body);

      /* 懒渲染：折叠的组一张 canvas 都不建，点开才画。
       * 末期一晚上能开几千款新卡，六组全预渲染会卡在光盘绘制上。 */
      let filled = false;
      const fill = () => {
        if (filled) return;
        filled = true;
        for (const i of list) grid.appendChild(makeResultCard(i, null, 22));
        if (list.length < cnt) {
          const tail = document.createElement('div');
          tail.className = 'rptail';
          tail.textContent = '另有 ' + fmt(cnt - list.length) + ' 款未列出，去图鉴查看';
          grid.appendChild(tail);
        }
      };
      if (open) fill();

      head.addEventListener('click', () => {
        const nowOpen = !wrap.classList.contains('open');
        wrap.classList.toggle('open', nowOpen);
        head.querySelector('.a').firstChild.nodeValue = nowOpen ? '收起' : '展开';
        if (nowOpen) fill();
      });

      box.appendChild(wrap);
    }

    if (!groups) {
      const d = document.createElement('div');
      d.className = 'rpnone';
      d.textContent = s.packs > 0 ? '这一段时间没有开出新款。'
        : s.locked ? '自动开包尚未开放；离线收益已结算到钱包。'
        : s.paused ? '自动开包已停止；离线收益已结算到钱包。'
        : s.gain > 0 ? '本次只结算了金币，没有开包。' : '本次没有离线收益。';
      box.appendChild(d);
    }

    $('report').classList.add('show');
    box.scrollTop = 0;
  }

  $('rpclose').addEventListener('click', () => $('report').classList.remove('show'));

  $('cta').addEventListener('click', openOnce);
  $('hero').addEventListener('click', (e) => { if (e.target.id === 'cta') return; openOnce(); });
  $('packs').addEventListener('scroll', updatePager, { passive: true });
  $('recentAll').addEventListener('click', () => switchTab('col'));

  /* ---------- 图鉴 ---------- */
  const FILTERS = [
    { k: 'all', t: '全部' }, { k: 'unowned', t: '未收集' }, { k: 'owned', t: '已收集' },
  ];

  /* 【排序】默认「上架顺序」= 卡池下标升序（appid 升序），和加固前逐字节一致。
   * 排序做在 buildList（列表构建层）而不是渲染层：colList 是图鉴唯一顺序来源，
   *   窗口化渲染（第 r 行 → colList[r*2 + c]）严格按这个顺序取下标；
   *   若在渲染层另排一次，滚到深处就会跳序。 */
  const SORTS = [
    { k: 'index', t: '上架顺序' },
    { k: 'price', t: '价格高→低' },
    { k: 'new', t: '最新上架' },
    { k: 'rarity', t: '稀有度优先' },
  ];
  const SORT_KEY = 'sc.ui.sort';   // 独立于存档：换排序不该让存档变脏

  function loadSortPref() {
    try {
      const v = localStorage.getItem(SORT_KEY);
      if (v && SORTS.some((s) => s.k === v)) st.sort = v;
    } catch (e) { /* 隐私模式无 localStorage，保持默认 */ }
  }

  function renderSort() {
    const sel = $('sortSel');
    if (!sel) return;
    sel.innerHTML = '';
    for (const s of SORTS) {
      const o = document.createElement('option');
      o.value = s.k;
      o.textContent = s.t;
      sel.appendChild(o);
    }
    sel.value = st.sort;
    /* 用 onchange 而不是 addEventListener：renderSort 若被再次调用也不会叠加监听 */
    sel.onchange = () => {
      st.sort = sel.value;
      try { localStorage.setItem(SORT_KEY, st.sort); } catch (e) { /* 忽略 */ }
      invalidateCollect();
    };
  }

  function renderFilters() {
    const box = $('filters');
    box.innerHTML = '';
    for (const f of FILTERS) {
      const b = document.createElement('button');
      b.className = 'chip' + (st.mode === f.k ? ' on' : '');
      b.textContent = f.t;
      b.addEventListener('click', () => { st.mode = f.k; renderFilters(); invalidateCollect(); });
      box.appendChild(b);
    }
  }

  function renderRarBar() {
    const box = $('rarbar');
    box.innerHTML = '';
    const rb = ECO.rarityBreakdown();
    const total = P.rarityCount();
    for (let t = 0; t < 6; t++) {
      const d = document.createElement('div');
      d.className = 'rar' + (st.rar === t ? ' on' : '');
      d.innerHTML = '<b>' + RNAME[t] + '</b><s>' + fmt(rb[RNAME[t]] || 0) + '/' + fmt(total[t]) + '</s>';
      d.addEventListener('click', () => { st.rar = st.rar === t ? -1 : t; renderRarBar(); invalidateCollect(); });
      box.appendChild(d);
    }
  }

  const SEARCH_CAP = 200;

  /* 【排序为什么在收集齐全之后】以前搜索命中到 200 条就 break。若那时再排序，
   * 「价格高→低」只在这 200 个「按 appid 排的前 200 个命中」里排，不是全局最贵。
   * 所以非默认排序时先收全命中再排、最后截 200；默认「上架顺序」仍保留提前 break
   * （顺序=appid 升序，前 200 个命中就是正确的前 200 条），搜索开销不变。
   * 无搜索时 list 可能到 20 万条 —— 直接读 cols 列数组做比较，不套取数函数。 */
  function sortList(a) {
    if (a.length < 2 || st.sort === 'index') return;
    const cols = P.cols();
    const price = cols.price, rar = P.rarityArr();
    /* 每条比较都带 x-y 兜底，保证同值稳定（不然同价卡每次刷新换位置）。 */
    if (st.sort === 'price') { a.sort((x, y) => price[y] - price[x] || x - y); return; }
    if (st.sort === 'rarity') { a.sort((x, y) => rar[y] - rar[x] || price[y] - price[x] || x - y); return; }
    if (st.sort === 'new') {
      /* 【未来日期必须排除】卡池实测有 16,401 条 rel 在当前时间之后
       * （2026 未发售 4,148 / 2027 11,862 / 2030 年后 60 余条，含 7 条 2099-12-31 脏数据）。
       * 直接按 rel 降序，榜单头部会被「即将推出」和脏日期占满，看不到真正刚上架的卡。
       * 所以只认「已经发售」的日期，未发售与无日期一律归 0 沉底（内部仍按 appid 序）。
       * key 预计算一次（20 万）而不是在比较器里判断，省掉 ~680 万次分支。 */
      const rel = cols.rel, N = P.count(), now = Date.now() / 1000;
      const key = new Uint32Array(N);
      for (let i = 0; i < N; i++) {
        const r = rel[i];
        key[i] = (r >= 631152000 && r <= now) ? r : 0;
      }
      a.sort((x, y) => key[y] - key[x] || x - y);
    }
  }

  function buildList() {
    const N = P.count();
    const rarity = P.rarityArr();
    const bm = ECO.ownedBm();
    const out = [];
    const q = st.q.trim().toLowerCase();
    const earlyExit = q && st.sort === 'index';
    for (let i = 0; i < N; i++) {
      if (st.rar >= 0 && rarity[i] !== st.rar) continue;
      const has = BM.has(bm, i);
      if (st.mode === 'owned' && !has) continue;
      if (st.mode === 'unowned' && has) continue;
      if (q) {
        const nm = P.nameAt(i);
        if (!nm || nm.toLowerCase().indexOf(q) < 0) continue;
      }
      out.push(i);
      if (earlyExit && out.length >= SEARCH_CAP) break;
    }
    sortList(out);
    if (q && out.length > SEARCH_CAP) out.length = SEARCH_CAP;
    return out;
  }

  function invalidateCollect() {
    st.colList = null;
    /* 换筛选/换排序后列表内容整体换掉，停在原滚动位置只会看到「第 N 屏」的中段。
     * 一律回到顶部；content 才是滚动容器（.virt 只是 position:relative）。
     * 先归零再渲染：窗口是按 scrollTop 反算行号的，顺序反了会先算到旧位置那一窗。 */
    content.scrollTop = 0;
    renderCollect(true);
  }

  /* ---------- 图鉴渲染：窗口化（只画视口那几行） ----------
   * 旧实现是「累积渲染」：滚到底再 append 60 张，节点只增不减。它的问题不是慢，
   * 而是**起点固定**——滚动条直接拖到列表深处时，已渲染节点还停在第 0 行，
   * 视口里一片空白，而且越拖越追不上（滚一次只加 60 张）。
   * 现在改成窗口：只渲染「视口 ± WIN_BUF 行」，窗口跟着 scrollTop 平移，
   * 拖到哪就画哪；节点数恒定十几格，几万个节点堆在 DOM 里的问题也一并消失。
   * 不重建的条件是「可见区仍落在窗口内、且上下各留 1 行余量」：
   * 慢滚每 6 行才重建一次，快拖只在停下的那一帧重建落在视口的那一窗。 */
  const COL_N = 2;        // 图鉴固定 2 列
  const WIN_BUF = 6;      // 视口上下各多渲染 6 行
  let pitch = ART_H + GAP;  // 行高（卡高 + gap）；首次实测会校正
  let winStart = -1;      // 当前窗口起始行
  let winRows = 0;        // 当前窗口行数
  let gridRaf = 0;
  let gridTimer = 0;

  /* #virt 相对 #content 内容顶端的偏移（上面还有排序条 / 稀有度条，不能直接拿 scrollTop 当行号） */
  function virtTopInContent() {
    const v = $('virt');
    if (!v) return 0;
    return v.getBoundingClientRect().top - content.getBoundingClientRect().top + content.scrollTop;
  }

  /* 行高实测：卡片挂上 DOM 就能量（canvas 高度在 makeGCard 里已同步写死，不必等 rAF） */
  function measurePitch(items) {
    const first = items.children[0];
    if (!first) return false;
    const h = first.getBoundingClientRect().height;
    if (h < 40) return false;
    const next = h + GAP;
    if (Math.abs(next - pitch) < 0.5) return false;
    pitch = next;
    return true;
  }

  /* 逐行平移窗口：只删边缘一行、补上新露出的一行，节点数和顺序都不变。
   * 为什么不让 renderWindow 每次整窗重建：手机上一次重建 20 多格要做 20 多次
   * createElement + canvas 绘制，滚起来会掉帧；逐行搬只动 2~4 个节点。
   * 三种情况直接放弃（返回 false，交给整窗重建）：
   *   偏移超过 8 行（快拖 / 跳转，逐行搬没有意义）、窗口已贴到列表末尾
   *   （末行可能只有 1 张，删补会串行）。 */
  function slideWindow(items, list, targetStart, totalRows, bm) {
    const delta = targetStart - winStart;
    if (!delta) return true;
    if (Math.abs(delta) > 8) return false;
    if (winStart + winRows > totalRows - 1) return false;
    const mk = (r) => {
      const a = r * COL_N, b = Math.min(list.length, a + COL_N);
      const out = [];
      for (let k = a; k < b; k++) out.push(makeGCard(list[k], { owned: !!BM.has(bm, list[k]) }));
      return out;
    };
    if (delta > 0) {
      for (let d = 0; d < delta; d++) {
        for (let c = 0; c < COL_N; c++) { const f = items.firstChild; if (f) f.remove(); }
        winStart++;
        for (const el of mk(winStart + winRows - 1)) items.appendChild(el);
      }
    } else {
      for (let d = 0; d < -delta; d++) {
        for (let c = 0; c < COL_N; c++) { const l = items.lastChild; if (l) l.remove(); }
        winStart--;
        const first = items.firstChild;
        for (const el of mk(winStart)) items.insertBefore(el, first);
      }
    }
    return true;
  }

  function renderWindow(force) {
    const list = st.colList;
    if (!list || !list.length) return;
    const box = $('virtInner');
    const items = box.querySelector('.virt-items');
    if (!items) return;
    const totalRows = Math.ceil(list.length / COL_N);
    const H = totalRows * pitch;
    if (box._h !== H) { box.style.height = H + 'px'; box._h = H; }
    const vh = content.clientHeight || 700;
    const top = content.scrollTop - virtTopInContent();
    const v0 = Math.max(0, Math.min(totalRows - 1, Math.floor(top / pitch)));
    const v1 = Math.max(v0, Math.min(totalRows - 1, Math.ceil((top + vh) / pitch) - 1));
    const bm = ECO.ownedBm();
    /* 只要窗口还盖住可见区，就把窗口逐行平移到理想位置（每次只动边缘一行）；
     * 盖不住了（快拖 / 跳转 / 到底）才整窗重建。早先的条件是「可见区落在窗口内
     * 且上下各留 1 行」，实测太紧：滚 1~2 行就出界，于是每次都整窗重建，等于没做窗口化。 */
    if (!force && winStart >= 0 && v0 >= winStart && v1 <= winStart + winRows - 1) {
      const ns = Math.max(0, v0 - WIN_BUF);
      const nr = Math.min(totalRows - ns, v1 - ns + 1 + WIN_BUF);
      if (nr === winRows && slideWindow(items, list, ns, totalRows, bm)) {
        items.style.transform = 'translateY(' + (winStart * pitch) + 'px)';
        queueRefreshCovers();
        return;
      }
    }
    const start = Math.max(0, v0 - WIN_BUF);
    const rows = Math.min(totalRows - start, v1 - start + 1 + WIN_BUF);
    if (!force && start === winStart && rows === winRows) return;
    winStart = start;
    winRows = rows;
    items.style.transform = 'translateY(' + (start * pitch) + 'px)';
    items.innerHTML = '';
    const end = Math.min(list.length, (start + rows) * COL_N);
    for (let k = start * COL_N; k < end; k++) {
      items.appendChild(makeGCard(list[k], { owned: !!BM.has(bm, list[k]) }));
    }
    /* 行高和假设不符：按实测值重来一次（只会发生一次，第二次测量必然相等） */
    if (measurePitch(items)) { renderWindow(true); return; }
    queueRefreshCovers();
  }

  function flushWindow() {
    if (gridRaf) { cancelAnimationFrame(gridRaf); gridRaf = 0; }
    if (gridTimer) { clearTimeout(gridTimer); gridTimer = 0; }
    renderWindow(false);
  }

  /* 滚动后跟窗口：优先 rAF（一帧只跑一次），但补一条 120ms 定时器兜底。
   * 原因是 rAF 在没有合成帧时根本不回调（本机 headless 实测：拖完滚动条 1.4s
   * 窗口还停在第 0 行，视口全空）；真实环境里后台标签、低功耗模式也会这样。
   * 有兜底之后，最坏情况是慢 120ms，不会出现「拖到深处一直白屏」。 */
  function queueWindow() {
    if (gridRaf || gridTimer) return;
    gridRaf = requestAnimationFrame(flushWindow);
    gridTimer = setTimeout(flushWindow, 120);
  }

  function renderCollect(reset) {
    if (st.colList === null || reset === true) st.colList = buildList();
    const list = st.colList;
    const box = $('virtInner');
    if (!list.length) {
      box.style.height = '0px';
      box._h = 0;
      box.innerHTML = '<div class="empty"><b>没有匹配的卡</b>换个筛选或清空搜索</div>';
      winStart = -1; winRows = 0;
      liveCovers.clear();
      return;
    }
    if (reset === true || !box.querySelector('.virt-items')) {
      box.innerHTML = '';
      const items = document.createElement('div');
      items.className = 'virt-items';
      box.appendChild(items);
      winStart = -1; winRows = 0;
      /* 整窗重建：旧节点全没了，挂图登记一并清空（refreshGridCovers 也会按 isConnected 回收） */
      liveCovers.clear();
    }
    /* 不传 force：winStart 已被置 -1，renderWindow 自己就会重建一窗 */
    renderWindow(false);
  }

  content.addEventListener('scroll', () => {
    if ($('pg-col').classList.contains('on')) queueWindow();
    queueRefreshCovers();
  }, { passive: true });

  /* 窗口尺寸变化：行高不变（图区固定 100），但可见行数变了，得重算窗口 */
  window.addEventListener('resize', () => {
    if (!$('pg-col').classList.contains('on')) return;
    pitch = ART_H + GAP;
    winStart = -1; winRows = 0;
    if (st.colList) { renderCollect(true); }
  });

  let qTimer = null;
  $('q').addEventListener('input', (e) => {
    const v = e.target.value;
    clearTimeout(qTimer);
    qTimer = setTimeout(() => {
      st.q = v;
      if (!$('pg-col').classList.contains('on')) switchTab('col');
      invalidateCollect();
    }, 220);
  });

  /* ---------- 展示位 ---------- */
  /* 图区：有封面就铺真图 + 右下小光盘当稀有度徽章；没封面/加载失败退回程序绘制的大光盘。
   * 404 记进 localStorage（上限 800 条、7 天自愈），下次先画光盘，不再重复发请求。
   * 只记「确定要不到」的：图片段还没就绪时 coverUrlAt 返回 null，那种情况不记，
   * 否则会把「只有 hash 目录封面」的卡（影之刃零这类）误判成没图。 */
  const MISS_KEY = 'sc_cover_miss';
  const MISS_TTL = 7 * 864e5;
  let coverMiss = null;
  function missSet() {
    if (coverMiss) return coverMiss;
    coverMiss = new Map();                 // appid -> 记录时间戳
    try {
      const o = JSON.parse(window.localStorage.getItem(MISS_KEY) || '{}');
      const now = Date.now();
      if (o && typeof o === 'object') {
        for (const k in o) if (now - (+o[k] || 0) < MISS_TTL) coverMiss.set(+k, +o[k] || now);
      }
    } catch (e) { /* 坏数据当空表，下次会重建 */ }
    return coverMiss;
  }
  function markCoverMiss(appid) {
    const s = missSet();
    s.set(appid, Date.now());
    try {
      const o = {};
      let arr = Array.from(s.entries()).sort((a, b) => a[1] - b[1]);
      if (arr.length > 800) arr = arr.slice(arr.length - 800);
      for (const [k, t] of arr) o[k] = t;
      window.localStorage.setItem(MISS_KEY, JSON.stringify(o));
    } catch (e) { /* 配额/隐私模式：忽略，只是会多请求几次 */ }
  }

  /* 封面请求（展示位 + 图鉴共用）：成功 onDone(true)；
   * 拿不到（无记录且老格式 404）→ 记黑名单后 onDone(false)。
   * 第一次失败先当网络抖动重试一次（换 cache-buster），别一次抖动就把卡永久降级。 */
  function requestCover(img, i, onDone) {
    const url = P.coverUrlAt(i);
    if (!url) {
      /* 图片段是 boot 后 1200ms 才加载的：这时候不能当「没图」处理，
       * 挂到 onImg 上等它就绪再试（带次数上限，防 coverUrlAt 一直返回 null 时自旋）。 */
      const w = +(img.dataset.w || 0);
      if (w < 6) {
        img.dataset.w = w + 1;
        P.onImg(() => {
          if (!img.isConnected || img.getAttribute('src')) return;
          requestCover(img, i, onDone);
        });
        return;
      }
      onDone(false);
      return;
    }
    const appid = P.appidAt(i);
    if (missSet().has(appid)) { onDone(false); return; }
    let tries = 0;
    img.onload = () => onDone(true);
    img.onerror = () => {
      if (tries++ === 0) {
        setTimeout(() => {
          if (img.isConnected) img.src = url + (url.indexOf('?') < 0 ? '?' : '&') + 'retry=1';
        }, 420);
        return;
      }
      markCoverMiss(appid);
      onDone(false);
    };
    img.src = url;
  }

  function paintSlotArt(el, i) {
    const img = el.querySelector('.cov');
    const mini = el.querySelector('.minidisc');
    const drawBig = () => {
      if (img.parentNode) img.remove();
      mini.className = 'bigart';
      requestAnimationFrame(() => {
        const w = mini.parentNode.clientWidth || 179;
        DISC.paintArt(mini, i, w, 96, 34, true, w / 2, 48);
      });
    };
    /* null = 图片段还没到（不许猜老格式），等 P.onImg 重渲染 */
    if (!P.coverUrlAt(i)) { drawBig(); return; }
    /* 小盘先画好；图片加载成功后才由 CSS 把 .hasCover 打开 */
    mini.className = 'minidisc';
    requestAnimationFrame(() => DISC.paintSoloDisc(mini, i, 15, false));
    requestCover(img, i, (ok) => {
      if (ok) el.classList.add('hasCover');
      else { el.classList.remove('hasCover'); drawBig(); }
    });
  }

  /* 图片段是后台加载的（boot 后 1200ms），到了要给已渲染的格子补图 */
  P.onImg(() => { if ($('pg-slot').classList.contains('on')) renderSlots(); });

  function renderSlots() {
    const box = $('slots');
    box.innerHTML = '';
    const placed = ECO.placedList();
    const slots = ECO.slotsFor(ECO.ownedCount());
    $('slotCap').textContent = (ECO.slotSum() / 100).toFixed(0) + ' 元 · ' + ECO.coinsPerSec().toFixed(3) + ' 币/秒';
    for (let k = 0; k < Math.max(slots, placed.length); k++) {
      const i = placed[k];
      if (i == null) {
        const d = document.createElement('div');
        d.className = 'slot empty';
        d.textContent = '空位 · 等待上架';
        box.appendChild(d);
        continue;
      }
      const rar = P.rarityAt(i);
      const el = document.createElement('div');
      el.className = 'slot';
      el.innerHTML = '<div class="art"><img class="cov" alt="" decoding="async">' +
        '<canvas class="minidisc"></canvas><span class="slot-live" aria-label="试玩中"><i aria-hidden="true"></i><b>试玩</b></span></div>' +
        '<span class="star s-' + CLS[rar] + '">' + RNAME[rar] + '</span>' +
        '<div class="bar"><div class="nm"></div><div class="p"></div></div>';
      el.querySelector('.nm').textContent = DISC.nameOf(i);
      el.querySelector('.p').textContent = '¥' + (P.priceAt(i) / 100).toFixed(0) + ' · ' +
        (P.priceAt(i) / 100 / 5000).toFixed(3) + ' 币/秒';
      el.addEventListener('click', () => openDetail(i));
      box.appendChild(el);
      paintSlotArt(el, i);
    }
  }

  /* ---------- 设置 ---------- */
  /* ---------- 运行环境自检（存档能不能跨刷新，全看这一段） ----------
   * （实测见过 52347 / 58114 / 59210 / 64566 / 53xxx…），端口一变就是另一个仓：
   * 旧档还在，但读不到了 —— 表现就是「刷新永远从新档（90 币 / 5 张）开始」。
   * 这里在存档同一个 key 空间里记一个启动计数：刷新后这个数字没变大，就是换了仓。
   * 只写一个小整数，不参与存档内容，也不影响 reset。 */
  const BOOT_KEY = 'sc_dev_boot';
  let bootNo = 0, storeOk = true, storeErr = '';
  function probeStore() {
    try {
      const n = parseInt(window.localStorage.getItem(BOOT_KEY) || '0', 10) || 0;
      bootNo = n + 1;
      window.localStorage.setItem(BOOT_KEY, String(bootNo));
    } catch (e) {
      storeOk = false; storeErr = e.message || String(e);
    }
  }

  function renderSet() {
    const sel = $('autoPack');
    /* 包列表是动态的（类型包按「已收该类 10 款」解锁），所以不能只建一次 options：
     * 原来是 `if (!sel.options.length)`，新解锁的包要重启才出现。
     * 现在按 ownedCount 版本重建；change 监听只绑一次，避免每次重建叠一层。
     * 顺便只列「已开放」的包 —— 下拉里的包必须是玩家此刻真能买的。 */
    if (!sel.dataset.bound) {
      sel.dataset.bound = '1';
      sel.addEventListener('change', () => {
        ECO.state().autoPack = sel.value;
        SAVE.markDirty();
        toast('自动开包改用：' + sel.options[sel.selectedIndex].text);
      });
    }
    if (autoPackVer !== ECO.ownedCount()) {
      autoPackVer = ECO.ownedCount();
      const list = PK.packsFor(ECO.ownedCount()).filter((p) => p.unlocked && p.id !== 'legend');
      sortPackList(list);
      sel.innerHTML = '';
      for (const p of list) {
        const o = document.createElement('option');
        o.value = p.id;
        o.textContent = p.name + '（' + unitStr(p) + ' 币/张）';
        sel.appendChild(o);
      }
    }
    /* 存档里停的包若已不可用（口径变了/换档），回落标准包并写回，别让离线结算用一个买不到的包 */
    let ap = ECO.state().autoPack || 'standard';
    if (!sel.querySelector('option[value="' + ap + '"]')) {
      ap = 'standard';
      ECO.state().autoPack = ap;
    }
    sel.value = ap;
    /* 自动开包由天赋树解锁；等级 20 开放购买。 */
    const autoOn = ECO.autoUnlocked();
    sel.disabled = !autoOn;
    $('autoPackTip').textContent = autoOn
      ? '在线与离线共用此包；定向包抽干后会回落标准包。'
      : '鉴赏等级 20 后，在天赋树点亮「自动开包」。';
    $('capInfo').textContent = ECO.offlineCapHours() + ' 小时（收集越多越久，24 小时封顶）';
    const lr = SAVE.lastResult();
    /* 【不能只看 lr.at】load() 失败（source:'none'）时也会写 at，于是从没存过的档
     * 会显示成「上次保存 · 0.0 KB」。要按 ok 分流，小档也别用 KB 硬凑成 0.0。 */
    if (lr && lr.ok === true) {
      const kb = lr.bytes >= 1024 ? (lr.bytes / 1024).toFixed(1) + ' KB' : lr.bytes + ' B';
      $('saveInfo').textContent = '上次保存 ' + new Date(lr.at).toLocaleTimeString('zh-CN') + ' · ' + kb;
    } else if (lr && lr.ok === false && lr.bytes === 0) {
      $('saveInfo').textContent = '还没有存档，改动后自动保存';
    } else {
      $('saveInfo').textContent = '改动后自动保存';
    }
    $('verInfo').textContent = '卡池 ' + P.count().toLocaleString('en-US') + ' 款 · 存档 v' +
      ECO.SAVE_VERSION + ' · ' + P.appidHash();
    const originTxt = (location.origin && location.origin !== 'null')
      ? location.origin
      : location.protocol.replace(':', '') + '://（无 origin）';
    $('envInfo').textContent = storeOk
      ? originTxt + ' · 第 ' + bootNo + ' 次启动' + (bootNo === 1 ? '（刷新后仍是 1，说明地址换了、档在另一个仓）' : '')
      : originTxt + ' · 存储不可写：' + storeErr;
  }

  $('saveNow').addEventListener('click', () => {
    SAVE.saveNow({ mirror: true }).then((ok) => {
      $('saveInfo').textContent = ok ? '已保存 ' + new Date().toLocaleTimeString('zh-CN') : '保存失败';
      toast(ok ? '已保存' : '保存失败：存储空间不足或被拒');
    });
  });

  $('autoToggle').addEventListener('click', () => {
    if (!ECO.autoUnlocked()) { toast('鉴赏等级 20 后可启停自动开包'); return; }
    const enabled = ECO.setAutoEnabled(!ECO.autoEnabled());
    renderAutoControl();
    toast(enabled ? '在线与离线自动开包已开启' : '在线与离线自动开包已停止');
  });
  $('settleNow').addEventListener('click', () => {
    settle(true);
  });

  $('resetBtn').addEventListener('click', () => {
    if (!confirm('清空全部收集进度？不可撤销。')) return;
    ECO.reset();
    SAVE.saveNow({ mirror: true });
    SAVE.markDirty();
    toast('已重置');
    renderAll(true);
  });

  /* ---------- 离线结算 ----------
   * 有开包结果或本次结算有内容时都显示居中战报；没有任何离线进度的后台启动不打扰玩家。
   */
  let settleJobs = 0;
  function settle(manual) {
    settleJobs++;
    return ECO.settleOfflineAuto(Date.now(), { packId: ECO.state().autoPack, budgetMs: 8 }).then((s) => {
      renderAll(true);
      if (s.giftLevels) playGameSound('levelup');
      if (s.packs > 0 || manual || s.newCount > 0 || s.gain > 0) {
        showReport(s);
      }
      if (s.newCount > 0) invalidateCollect();
      return s;
    }).finally(() => { settleJobs = Math.max(0, settleJobs - 1); });
  }

  /* ---------- tab 切换 ---------- */
  function renderExchange() {
    const s = ECO.exchangeStatus();
    $('exchangeUsage').textContent = '今日已输入 ' + s.used + ' / ' + s.limit + ' 次 · 还可输入 ' + s.remaining + ' 次 · 下次导入 ' + walletStr(s.fee) + ' 币';
    $('exchangeRedeem').disabled = s.remaining <= 0;
  }

  function switchTab(name) {
    const pages = { open: 'pg-open', col: 'pg-col', slot: 'pg-slot', exchange: 'pg-exchange', set: 'pg-set' };
    for (const k in pages) $('pg-' + (k === 'open' ? 'open' : k)).classList.toggle('on', k === name);
    for (const b of $('tabbar').children) b.classList.toggle('on', b.dataset.tab === name);
    content.scrollTop = 0;
    if (name === 'col') { renderRarBar(); renderCollect(true); }
    if (name === 'slot') renderSlots();
    if (name === 'exchange') renderExchange();
    if (name === 'set') renderSet();
    /* 换页后可见区域全变了：图鉴 / 最近获得的封面层要重算（隐藏页的格子会被顺手撤图） */
    queueRefreshCovers();
  }

  $('tabbar').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.tab === 'curator') {
      if ($('curator').classList.contains('show')) closeCurator();
      else openCurator();
      return;
    }
    if ($('curator').classList.contains('show')) closeCurator();
    switchTab(b.dataset.tab);
  });
  $('navOwned').addEventListener('click', () => switchTab('col'));
  $('navWallet').addEventListener('click', () => switchTab('slot'));
  $('navLevel').addEventListener('click', () => openCurator());

  /* ---------- 鉴赏家档案 + 天赋树 ---------- */
  const T = window.SC.talents;
  let curatorTab = 'talent';
  let tabBeforeCurator = null;
  let milestoneSelectedId = null;
  let milestoneScope = 'all';
  let milestoneGroup = 'all';
  let milestoneRarity = 0;
  let milestoneType = 0;
  let milestoneSection = 'collection';
  let specialSelectedId = null;
  let specialGroupFilter = 'all';
  let specialExpandedTracks = Object.create(null);
  let miscTrack = 'packs';
  let miscSelectedId = null;

  function curatorHead() {
    const lv = ECO.levelInfo();
    $('cuBadge').textContent = 'Lv' + lv.lv;
    $('cuBadge').style.borderColor = lv.color;
    $('cuLv').textContent = lv.title + ' · Lv ' + lv.lv;
    $('cuTitle').textContent = lv.title;
    $('cuTitle').style.color = lv.color;
    $('cuExp').textContent = fmt(lv.xp) + ' / ' + fmt(lv.next) + ' XP · 还需 ' + fmt(lv.need);
    $('cuBar').style.width = (lv.inLv * 100).toFixed(1) + '%';
    $('cuMul').textContent = '等级 +' + ((lv.mul - 1) * 100).toFixed(0) + '% · 特殊成就 +' +
      ECO.specialProdBonus() + '% · 已收 ' + coinsStr(ECO.ownedCount()) + ' 款';
    updateGiftButton();
  }

  function renderTalents() {
    const state = ECO.state();
    const spent = T.list().reduce((sum, branch) =>
      sum + branch.costs.slice(0, T.lvOf(state.talents, branch)).reduce((a, b) => a + b, 0), 0);
    $('cuSum').textContent = '已投入 ' + coinsStr(spent) + ' 鉴赏点';
    window.SC.starmap.open({
      notify: toast,
      afterPurchase() {
        renderTop();
        renderPacks();
        renderHero();
        if ($('pg-slot').classList.contains('on')) renderSlots();
      },
    });
  }

  function renderCollectionMilestones(box) {
    const typeMeta = window.__TYPE_PACKS__ && window.__TYPE_PACKS__.meta || [];
    if (milestoneGroup === 'type' && !typeMeta.length) milestoneGroup = 'all';
    milestoneScope = milestoneGroup === 'all' ? 'all'
      : milestoneGroup === 'rarity' ? 'rarity:' + milestoneRarity
      : 'type:' + milestoneType;

    const groupBar = document.createElement('div');
    groupBar.className = 'ms-groups';
    for (const item of [
      { id: 'all', label: '全图鉴' },
      { id: 'rarity', label: '稀有度' },
      { id: 'type', label: '游戏类型' },
    ]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ms-group' + (item.id === milestoneGroup ? ' on' : '');
      button.dataset.msGroup = item.id;
      button.textContent = item.label;
      groupBar.appendChild(button);
    }
    box.appendChild(groupBar);

    let scopeInfo = { title: '全图鉴' };
    let scopeOptions = [];
    if (milestoneGroup === 'rarity') {
      scopeOptions = P.RARITY.map((name, index) => ({
        id: 'rarity:' + index,
        label: name === '?' ? '？' : name,
        title: name === '?' ? '未知档' : name + '档',
      }));
      scopeInfo = scopeOptions[milestoneRarity] || scopeOptions[0] || scopeInfo;
    } else if (milestoneGroup === 'type') {
      scopeOptions = typeMeta.map((item, index) => ({
        id: 'type:' + index,
        label: item.name,
        title: item.name + '类型',
      }));
      scopeInfo = scopeOptions[milestoneType] || scopeInfo;
    }
    if (scopeOptions.length) {
      const selector = document.createElement('div');
      selector.className = 'ms-scopes';
      for (const scope of scopeOptions) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'ms-scope' + (scope.id === milestoneScope ? ' on' : '');
        button.dataset.msScope = scope.id;
        button.textContent = scope.label;
        button.title = scope.title;
        button.setAttribute('aria-label', scope.title + '里程碑');
        selector.appendChild(button);
      }
      box.appendChild(selector);
    }

    const milestones = ECO.collectionMilestones(milestoneScope);
    const currentCount = milestones.length ? milestones[0].currentCount : 0;
    const totalCount = milestones.length ? milestones[0].totalCount : 0;
    const pct = totalCount ? currentCount / totalCount * 100 : 0;

    const summary = document.createElement('div');
    summary.className = 'ms-summary';
    const summaryHead = document.createElement('div');
    summaryHead.className = 'ms-summary-head';
    const summaryTitle = document.createElement('b');
    summaryTitle.textContent = scopeInfo.title + '收集率';
    const summaryPct = document.createElement('strong');
    summaryPct.textContent = pct.toFixed(pct < 1 ? 3 : 2) + '%';
    summaryHead.appendChild(summaryTitle);
    summaryHead.appendChild(summaryPct);
    const summaryCount = document.createElement('div');
    summaryCount.className = 'ms-summary-count';
    summaryCount.textContent = fmt(currentCount) + ' / ' + fmt(totalCount) + ' 款游戏';
    const summaryTip = document.createElement('small');
    summaryTip.textContent = milestoneGroup === 'type'
      ? '点选进度线查看奖励并领取。每档另得鉴赏点，为累计开包对应档位点数的 3 倍；100%奖励为必得包×5 + 超得包×5。'
      : milestoneGroup === 'rarity'
        ? '此稀有度独立计算收集率；每档鉴赏点为累计开包对应档位点数的 3 倍，包奖励为全图鉴对应档的一半，向上取整。'
        : '点选进度线查看奖励并领取。每档鉴赏点为累计开包对应档位点数的 10 倍。必得包需至少有 5 款未收集游戏才能开启。';
    summary.appendChild(summaryHead);
    summary.appendChild(summaryCount);
    summary.appendChild(summaryTip);
    box.appendChild(summary);

    let claimedTotal = 0;
    for (const m of milestones) if (m.claimed) claimedTotal++;
    if (!milestones.length) {
      $('cuSum').textContent = '暂无里程碑';
      return;
    }

    const thresholds = milestones.map((m) => m.percent);
    let stage = 0;
    if (pct >= thresholds[thresholds.length - 1]) stage = milestones.length;
    else if (pct > 0) {
      let i = 0;
      while (i < thresholds.length && pct >= thresholds[i]) i++;
      if (i === 0) stage = pct / thresholds[0];
      else stage = i + (pct - thresholds[i - 1]) / (thresholds[i] - thresholds[i - 1]);
    }

    const route = document.createElement('div');
    route.className = 'ms-route';
    const line = document.createElement('div');
    line.className = 'ms-route-line';
    const fill = document.createElement('i');
    const routeProgress = milestones.length > 1 ? (stage - 1) / (milestones.length - 1) * 100 : (stage >= 1 ? 100 : 0);
    fill.style.width = Math.max(0, Math.min(100, routeProgress)).toFixed(2) + '%';
    line.appendChild(fill);
    route.appendChild(line);

    const nodes = document.createElement('div');
    nodes.className = 'ms-nodes';
    let selected = milestones.find((m) => m.id === milestoneSelectedId);
    if (!selected) selected = milestones.find((m) => m.unlocked && !m.claimed) ||
      milestones.find((m) => !m.claimed) || milestones[milestones.length - 1];
    milestoneSelectedId = selected.id;

    for (const m of milestones) {
      const node = document.createElement('button');
      node.type = 'button';
      node.className = 'ms-node' + (m.claimed ? ' claimed' : m.unlocked ? ' ready' : '') +
        (selected && m.id === selected.id ? ' selected' : '');
      node.dataset.milestoneSelect = m.id;
      node.dataset.milestoneKind = 'collection';
      const rewardParts = Object.keys(m.rewards).map((id) => {
        const pack = PK.PACKS[id];
        return (pack ? pack.name : id) + ' ×' + m.rewards[id];
      });
      if (m.talentPoints) rewardParts.push('鉴赏点 ×' + m.talentPoints);
      const rewardLabel = rewardParts.join(' + ');
      node.title = scopeInfo.title + ' ' + m.percent + '% · ' + rewardLabel;
      node.setAttribute('aria-label', scopeInfo.title + ' ' + m.percent + '% 里程碑，' + rewardLabel +
        (m.claimed ? '，已领取' : m.unlocked ? '，可领取' : '，未达成'));

      const dot = document.createElement('i');
      dot.className = 'ms-dot';
      dot.textContent = m.claimed ? '✓' : m.unlocked ? '!' : '';
      const label = document.createElement('b');
      label.textContent = m.percent + '%';
      node.appendChild(dot);
      node.appendChild(label);
      nodes.appendChild(node);
    }
    route.appendChild(nodes);
    box.appendChild(route);

    const threshold = selected.thresholdCount;
    const detail = document.createElement('section');
    detail.className = 'ms-detail' + (selected.claimed ? ' claimed' : selected.unlocked ? ' ready' : '');
    const head = document.createElement('div');
    head.className = 'ms-detail-head';
    const title = document.createElement('b');
    title.textContent = scopeInfo.title + '达成 ' + selected.percent + '%';
    const status = document.createElement('span');
    status.className = 'ms-status';
    status.textContent = selected.claimed ? '已领取' : selected.unlocked ? '可领取' : '未达成';
    head.appendChild(title);
    head.appendChild(status);

    const progress = document.createElement('div');
    progress.className = 'ms-detail-progress';
    progress.textContent = selected.unlocked
      ? '已收 ' + fmt(currentCount) + ' / ' + fmt(threshold) + ' 款'
      : '已收 ' + fmt(currentCount) + ' / ' + fmt(threshold) + ' 款 · 还差 ' + fmt(threshold - currentCount) + ' 款';

    const reward = document.createElement('div');
    reward.className = 'ms-reward';
    const detailRewards = Object.keys(selected.rewards).map((id) => {
      const pack = PK.PACKS[id];
      return (pack ? pack.name : id) + ' ×' + selected.rewards[id];
    });
    if (selected.talentPoints) detailRewards.push('鉴赏点 ×' + selected.talentPoints);
    reward.textContent = '奖励：' + detailRewards.join(' + ');

    const button = document.createElement('button');
    button.className = 'ms-claim';
    button.dataset.milestone = selected.id;
    button.dataset.milestoneKind = 'collection';
    button.disabled = !selected.unlocked || selected.claimed;
    button.textContent = selected.claimed ? '已领取' : selected.unlocked ? '领取奖励' : '尚未达成';

    detail.appendChild(head);
    detail.appendChild(progress);
    detail.appendChild(reward);
    detail.appendChild(button);
    box.appendChild(detail);
    $('cuSum').textContent = '已领取 ' + claimedTotal + ' / ' + milestones.length + ' 项';
  }

  function appendMilestoneLine(box, milestones, currentCount, selectedId, kind, label, allowFallback) {
    const limits = milestones.map((m) => m.thresholdCount);
    let stage = 0;
    if (limits.length && currentCount >= limits[limits.length - 1]) stage = milestones.length;
    else if (currentCount > 0) {
      let i = 0;
      while (i < limits.length && currentCount >= limits[i]) i++;
      if (i === 0) stage = limits[0] ? currentCount / limits[0] : 0;
      else stage = i + (currentCount - limits[i - 1]) / (limits[i] - limits[i - 1]);
    }

    const route = document.createElement('div');
    route.className = 'ms-route';
    const line = document.createElement('div');
    line.className = 'ms-route-line';
    const n = Math.max(1, milestones.length);
    line.style.left = (50 / n) + '%';
    line.style.right = (50 / n) + '%';
    const fill = document.createElement('i');
    const routeProgress = n > 1 ? (stage - 1) / (n - 1) * 100 : (stage >= 1 ? 100 : 0);
    fill.style.width = Math.max(0, Math.min(100, routeProgress)).toFixed(2) + '%';
    line.appendChild(fill);
    route.appendChild(line);

    const nodes = document.createElement('div');
    nodes.className = 'ms-nodes';
    const wide = n > 12;
    if (wide) {
      route.classList.add('ms-route-wide');
      const nodeWidth = 42;
      nodes.style.width = (n * nodeWidth) + 'px';
      nodes.style.gridTemplateColumns = 'repeat(' + n + ',' + nodeWidth + 'px)';
      line.style.left = (nodeWidth / 2) + 'px';
      line.style.right = 'auto';
      line.style.width = ((n - 1) * nodeWidth) + 'px';
    } else {
      nodes.style.gridTemplateColumns = 'repeat(' + n + ',minmax(0,1fr))';
    }
    let selected = milestones.find((m) => m.id === selectedId);
    if (!selected && allowFallback !== false) selected = milestones.find((m) => m.unlocked && !m.claimed) ||
      milestones.find((m) => !m.claimed) || milestones[milestones.length - 1];

    let selectedNode = null;
    for (let i = 0; i < milestones.length; i++) {
      const m = milestones[i];
      const node = document.createElement('button');
      node.type = 'button';
      node.className = 'ms-node' + (m.claimed ? ' claimed' : m.unlocked ? ' ready' : '') +
        (selected && m.id === selected.id ? ' selected' : '');
      node.dataset.milestoneSelect = m.id;
      node.dataset.milestoneKind = kind;
      if (kind === 'special') node.dataset.milestoneTrack = m.trackId || m.id;
      const rewardParts = [];
      if (m.talentPoints) rewardParts.push('鉴赏点 ×' + m.talentPoints);
      if (m.rewardPacks) rewardParts.push('标准包 ×' + m.rewardPacks);
      if (m.prodBonus) rewardParts.push('产能 +' + m.prodBonus + '%');
      for (const id of Object.keys(m.rewards || {})) {
        const pack = PK.PACKS[id];
        rewardParts.push((pack ? pack.name : id) + ' ×' + m.rewards[id]);
      }
      const rewardLabel = rewardParts.join(' + ');
      node.title = (m.title || label || '') + ' · ' + rewardLabel;
      const dot = document.createElement('i');
      dot.className = 'ms-dot';
      dot.textContent = m.claimed ? '✓' : m.unlocked ? '!' : '';
      const text = document.createElement('b');
      text.textContent = m.label || (m.percent != null ? m.percent + '%' : String(i + 1));
      node.appendChild(dot);
      node.appendChild(text);
      nodes.appendChild(node);
      if (selected && m.id === selected.id) selectedNode = node;
    }
    route.appendChild(nodes);
    box.appendChild(route);
    if (wide && selectedNode) {
      route.scrollLeft = Math.max(0, selectedNode.offsetLeft + selectedNode.offsetWidth / 2 - route.clientWidth / 2);
    }
    return selected;
  }

  function renderSpecialMilestones(box) {
    const allMilestones = ECO.specialMilestones();
    const milestones = allMilestones.filter((m) => specialGroupFilter === 'all' ||
      (specialGroupFilter === 'live' ? !/^MS-[eECX]-/.test(m.trackId || '')
        : specialGroupFilter === 'MS-E' ? /^MS-[eE]-/.test(m.trackId || '')
          : (m.trackId || '').indexOf(specialGroupFilter + '-') === 0));
    const unlockedCount = milestones.filter((m) => m.unlocked).length;
    const summary = document.createElement('div');
    summary.className = 'ms-summary';
    const head = document.createElement('div');
    head.className = 'ms-summary-head';
    const title = document.createElement('b');
    title.textContent = '特殊成就';
    const count = document.createElement('strong');
    count.textContent = unlockedCount + ' / ' + milestones.length;
    head.appendChild(title);
    head.appendChild(count);
    const tip = document.createElement('small');
    tip.textContent = '展开成就可查看收集清单；已收集的游戏会标记 ✓。';
    summary.appendChild(head);
    summary.appendChild(tip);
    box.appendChild(summary);

    const filters = document.createElement('div');
    filters.className = 'ms-groups';
    for (const item of [
      { id: 'all', label: '全部' }, { id: 'live', label: '线上已有' },
      { id: 'MS-C', label: '厂商' }, { id: 'MS-E', label: '系列' }, { id: 'MS-X', label: '跨主题' },
    ]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ms-group' + (specialGroupFilter === item.id ? ' on' : '');
      button.dataset.specialGroup = item.id;
      button.textContent = item.label;
      filters.appendChild(button);
    }
    box.appendChild(filters);

    if (!milestones.length) { $('cuSum').textContent = '暂无特殊成就'; return; }

    let selected = milestones.find((m) => m.id === specialSelectedId) ||
      milestones.find((m) => m.unlocked && !m.claimed) ||
      milestones.find((m) => !m.claimed) || milestones[milestones.length - 1];
    specialSelectedId = selected.id;

    const trackMap = Object.create(null);
    const trackOrder = [];
    for (const milestone of milestones) {
      const trackId = milestone.trackId || milestone.id;
      if (!trackMap[trackId]) { trackMap[trackId] = []; trackOrder.push(trackId); }
      trackMap[trackId].push(milestone);
    }

    for (const trackId of trackOrder) {
      const track = trackMap[trackId];
      const first = track[0];
      const section = document.createElement('section');
      section.className = 'ms-special-track';
      const expanded = !!specialExpandedTracks[trackId];

      const trackHead = document.createElement('div');
      trackHead.className = 'ms-special-track-head';
      const trackTitle = document.createElement('b');
      trackTitle.textContent = first.title;
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'ms-special-toggle';
      toggle.dataset.specialTrackToggle = trackId;
      toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
      toggle.textContent = expanded ? '收起 ▴' : '清单 ▾';
      const trackCount = document.createElement('span');
      trackCount.textContent = first.currentCount + ' / ' + first.totalCount + ' 款';
      trackHead.appendChild(trackTitle);
      trackHead.appendChild(toggle);
      trackHead.appendChild(trackCount);
      section.appendChild(trackHead);

      for (let i = 0; i < track.length; i++) track[i].thresholdCount = i + 1;
      const unlockedStages = track.filter((m) => m.unlocked).length;
      appendMilestoneLine(section, track, unlockedStages,
        track.some((m) => m.id === selected.id) ? selected.id : null, 'special', first.title, false);

      if (expanded) {
        const selectedInTrack = track.find((m) => m.id === specialSelectedId) ||
          track.find((m) => m.unlocked && !m.claimed) ||
          track.find((m) => !m.claimed) || track[track.length - 1];
        const detail = document.createElement('section');
        detail.className = 'ms-detail' + (selectedInTrack.claimed ? ' claimed' : selectedInTrack.unlocked ? ' ready' : '');
        const detailHead = document.createElement('div');
        detailHead.className = 'ms-detail-head';
        const detailName = document.createElement('b');
        detailName.textContent = selectedInTrack.title +
          (selectedInTrack.stagePercent != null ? ' · ' + selectedInTrack.stagePercent + '%' : '');
        const status = document.createElement('span');
        status.className = 'ms-status';
        status.textContent = selectedInTrack.namesReady === false ? '名称库加载中' :
          !selectedInTrack.available ? '游戏不在卡池' :
          selectedInTrack.claimed ? '已领取' : selectedInTrack.unlocked ? '可领取' : '未完成';
        detailHead.appendChild(detailName);
        detailHead.appendChild(status);
        detail.appendChild(detailHead);

        const progress = document.createElement('div');
        progress.className = 'ms-detail-progress';
        progress.textContent = selectedInTrack.description + ' · 已收集 ' +
          selectedInTrack.currentCount + ' / ' + selectedInTrack.totalCount +
          (selectedInTrack.stagePercent != null
            ? ' · 本档目标 ' + selectedInTrack.targetCount + ' 款（' + selectedInTrack.stagePercent + '%）'
            : '');
        detail.appendChild(progress);

        const games = document.createElement('div');
        games.className = 'ms-special-games';
        for (const game of selectedInTrack.games) {
          const row = document.createElement('div');
          row.className = 'ms-special-game' + (game.owned ? ' owned' : '');
          const mark = document.createElement('i');
          mark.textContent = game.owned ? '✓' : game.available ? '○' : '!';
          const gameName = document.createElement('span');
          gameName.textContent = game.name;
          row.appendChild(mark);
          row.appendChild(gameName);
          games.appendChild(row);
        }
        detail.appendChild(games);

        const reward = document.createElement('div');
        reward.className = 'ms-reward';
        const specialRewards = [];
        if (selectedInTrack.rewardPacks) specialRewards.push('标准包 ×' + selectedInTrack.rewardPacks);
        if (selectedInTrack.talentPoints) specialRewards.push('鉴赏点 ×' + selectedInTrack.talentPoints);
        if (selectedInTrack.prodBonus) specialRewards.push('产能 +' + selectedInTrack.prodBonus + '%');
        reward.textContent = '奖励：' + specialRewards.join(' · ');
        detail.appendChild(reward);

        const claim = document.createElement('button');
        claim.className = 'ms-claim';
        claim.dataset.milestone = selectedInTrack.id;
        claim.dataset.milestoneKind = 'special';
        claim.disabled = !selectedInTrack.unlocked || selectedInTrack.claimed;
        claim.textContent = selectedInTrack.claimed ? '已领取' :
          selectedInTrack.unlocked ? '领取奖励' : '尚未完成';
        detail.appendChild(claim);
        section.appendChild(detail);
      }
      box.appendChild(section);
    }

    $('cuSum').textContent = '已领取 ' + milestones.filter((m) => m.claimed).length + ' / ' + milestones.length + ' 项';
  }

  function renderMiscMilestones(box) {
    const trackBar = document.createElement('div');
    trackBar.className = 'ms-groups';
    for (const item of [
      { id: 'packs', label: '累计开包' },
      { id: 'duplicates', label: '重复卡' },
    ]) {
      const tab = document.createElement('button');
      tab.type = 'button';
      tab.className = 'ms-group' + (item.id === miscTrack ? ' on' : '');
      tab.dataset.msMiscTrack = item.id;
      tab.textContent = item.label;
      trackBar.appendChild(tab);
    }
    box.appendChild(trackBar);

    const milestones = ECO.miscMilestones(miscTrack);
    const currentCount = milestones.length ? milestones[0].currentCount : 0;
    const trackName = milestones.length ? milestones[0].trackName : '';
    const summary = document.createElement('div');
    summary.className = 'ms-summary';
    const head = document.createElement('div');
    head.className = 'ms-summary-head';
    const title = document.createElement('b');
    title.textContent = trackName;
    const count = document.createElement('strong');
    count.textContent = fmt(currentCount);
    head.appendChild(title);
    head.appendChild(count);
    const tip = document.createElement('small');
    tip.textContent = '每个档位可领取鉴赏点；每次天赋升级消耗 1 点。';
    summary.appendChild(head);
    summary.appendChild(tip);
    box.appendChild(summary);

    if (!milestones.length) { $('cuSum').textContent = '暂无杂项里程碑'; return; }
    let selected = appendMilestoneLine(box, milestones, currentCount, miscSelectedId, 'misc', trackName);
    miscSelectedId = selected.id;

    const detail = document.createElement('section');
    detail.className = 'ms-detail' + (selected.claimed ? ' claimed' : selected.unlocked ? ' ready' : '');
    const head2 = document.createElement('div');
    head2.className = 'ms-detail-head';
    const name = document.createElement('b');
    name.textContent = trackName + ' ' + fmt(selected.thresholdCount);
    const status = document.createElement('span');
    status.className = 'ms-status';
    status.textContent = selected.claimed ? '已领取' : selected.unlocked ? '可领取' : '未达成';
    head2.appendChild(name);
    head2.appendChild(status);
    detail.appendChild(head2);

    const progress = document.createElement('div');
    progress.className = 'ms-detail-progress';
    progress.textContent = '当前 ' + fmt(currentCount) + ' / ' + fmt(selected.thresholdCount) +
      ' · ' + (selected.unlocked ? '已达成' : '还差 ' + fmt(selected.thresholdCount - currentCount));
    detail.appendChild(progress);

    const reward = document.createElement('div');
    reward.className = 'ms-reward';
    reward.textContent = '奖励：鉴赏点 ×' + selected.talentPoints;
    detail.appendChild(reward);

    const claim = document.createElement('button');
    claim.className = 'ms-claim';
    claim.dataset.milestone = selected.id;
    claim.dataset.milestoneKind = 'misc';
    claim.disabled = !selected.unlocked || selected.claimed;
    claim.textContent = selected.claimed ? '已领取' : selected.unlocked ? '领取奖励' : '尚未达成';
    detail.appendChild(claim);
    box.appendChild(detail);
    $('cuSum').textContent = '已领取 ' + milestones.filter((m) => m.claimed).length + ' / ' + milestones.length + ' 项';
  }

  function renderMilestones() {
    const box = $('cuBody');
    box.innerHTML = '';
    const canClaim = (items) => items.some((item) => item.unlocked && !item.claimed);
    const typeMeta = window.__TYPE_PACKS__ && window.__TYPE_PACKS__.meta || [];
    const collectionScopes = ['all'];
    for (let i = 0; i < P.RARITY.length; i++) collectionScopes.push('rarity:' + i);
    for (let i = 0; i < typeMeta.length; i++) collectionScopes.push('type:' + i);
    const claimableSections = {
      collection: collectionScopes.some((scope) => canClaim(ECO.collectionMilestones(scope))),
      special: canClaim(ECO.specialMilestones()),
      misc: ['packs', 'duplicates'].some((track) => canClaim(ECO.miscMilestones(track))),
    };
    const sections = [
      { id: 'collection', label: '图鉴' },
      { id: 'special', label: '特殊' },
      { id: 'misc', label: '杂项' },
    ];
    const nav = document.createElement('div');
    nav.className = 'ms-sections';
    for (const section of sections) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ms-section' + (section.id === milestoneSection ? ' on' : '') +
        (claimableSections[section.id] ? ' claimable' : '');
      button.dataset.msSection = section.id;
      button.textContent = section.label;
      button.setAttribute('aria-label', section.label +
        (claimableSections[section.id] ? '，有可领取里程碑' : ''));
      nav.appendChild(button);
    }
    box.appendChild(nav);
    const panel = document.createElement('div');
    panel.className = 'ms-panel';
    box.appendChild(panel);
    if (milestoneSection === 'special') renderSpecialMilestones(panel);
    else if (milestoneSection === 'misc') renderMiscMilestones(panel);
    else renderCollectionMilestones(panel);
  }

  function renderAbout() {
    const box = $('cuBody');
    box.innerHTML = '';
    const lv = ECO.levelInfo();
    const sec = document.createElement('div');
    sec.className = 'tsec';
    let html = '<div class="thead"><b>成长路线</b><span>经验 = 每张抽到的卡按档位计</span></div>' +
      '<div style="font:400 11.5px/1.7 \'Segoe UI\',\'Microsoft YaHei\',sans-serif;color:#8fa6ba;padding:2px 0 8px">' +
      '每抽到一张卡（新卡或重复）都给经验，稀有度越高给得越多：<br>' +
      '？ 1 · N 2 · R 3 · SR 6 · SSR 12 · UR 30<br>' +
      '每级 +1% 币获取，当前 <b style="color:#beee11">+' + ((lv.mul - 1) * 100).toFixed(0) + '%</b>。' +
      '</div>';
    for (const t of T.TITLES) {
      const cur = lv.lv >= t[0] && lv.lv <= t[1];
      html += '<div style="display:flex;align-items:center;gap:8px;padding:5px 0;border-top:1px solid rgba(255,255,255,.04);' +
        (cur ? 'color:' + t[3] : 'color:#7f95aa') + ';font:600 11px/1 \'Segoe UI\',\'Microsoft YaHei\',sans-serif">' +
        '<span style="width:74px">Lv ' + t[0] + (t[1] < 1000 ? '–' + t[1] : '+') + '</span>' +
        '<span>' + t[2] + '</span>' + (cur ? '<span style="margin-left:auto">当前</span>' : '') + '</div>';
    }
    sec.innerHTML = html;
    box.appendChild(sec);
  }

  let lastGiftPromptKey = '';

  function giftEntries() {
    const pending = ECO.pendingGiftCounts();
    return Object.keys(pending).filter((id) => pending[id] > 0)
      .map((id) => ({ id, pack: PK.PACKS[id], count: Math.floor(pending[id]) }))
      .filter((x) => x.pack && x.count > 0)
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  function giftKey(entries) {
    return entries.map((x) => x.id + ':' + x.count).join('|');
  }

  function updateGiftButton() {
    const btn = $('cuGiftBtn');
    if (!btn) return;
    const total = giftEntries().reduce((sum, x) => sum + x.count, 0);
    btn.style.display = total ? '' : 'none';
    btn.textContent = total ? '领取礼盒 ×' + total : '领取礼盒';
  }

  function renderGiftClaim(entries) {
    const total = entries.reduce((sum, x) => sum + x.count, 0);
    $('gcDesc').textContent = '鉴赏家升级奖励已送达，领取后会存入库存。';
    $('gcTotal').textContent = '×' + total;
    $('gcClaim').textContent = '领取到库存 · ' + total + ' 包';
    const box = $('gcList');
    box.innerHTML = '';
    for (const item of entries) {
      const row = document.createElement('div');
      row.className = 'gc-row';
      const icon = document.createElement('canvas');
      icon.className = 'gc-icon';
      icon.dataset.packId = item.id;
      icon.setAttribute('aria-hidden', 'true');
      paintPackStack(icon, item.id, 58, 48);
      const info = document.createElement('div');
      info.className = 'gc-info';
      const name = document.createElement('b');
      name.textContent = item.pack.name + ' ×' + item.count;
      const sub = document.createElement('small');
      sub.textContent = '每包内含 ' + item.pack.cards + ' 款游戏';
      info.appendChild(name);
      info.appendChild(sub);
      row.appendChild(icon);
      row.appendChild(info);
      box.appendChild(row);
    }
  }

  function showGiftClaim() {
    const entries = giftEntries();
    if (!entries.length) return false;
    renderGiftClaim(entries);
    $('giftClaim').classList.add('show');
    return true;
  }

  function closeGiftClaim() {
    $('giftClaim').classList.remove('show');
    lastGiftPromptKey = giftKey(giftEntries());
  }

  function maybeShowGiftClaim() {
    const entries = giftEntries();
    if (!entries.length) { lastGiftPromptKey = ''; return; }
    const key = giftKey(entries);
    if (key === lastGiftPromptKey || $('giftClaim').classList.contains('show')) return;
    if ($('reveal').classList.contains('show') || $('report').classList.contains('show') ||
        $('detail').classList.contains('show') || $('curator').classList.contains('show') || settleJobs > 0 ||
        (window.SC.unbind && window.SC.unbind.busy && window.SC.unbind.busy())) return;
    lastGiftPromptKey = key;
    showGiftClaim();
  }

  function claimGiftInventory() {
    const claimed = ECO.claimLevelGifts();
    const total = Object.keys(claimed).reduce((sum, id) => sum + (claimed[id] || 0), 0);
    $('giftClaim').classList.remove('show');
    lastGiftPromptKey = '';
    if (!total) return;
    playGameSound('reward');
    SAVE.markDirty();
    renderAll(true);
    updateGiftButton();
    if ($('curator').classList.contains('show')) renderCurator();
    toast('已领取 ' + total + ' 个库存包，开包时会优先免费使用', 3000);
  }

  function renderCurator() {
    curatorHead();
    const isTalent = curatorTab === 'talent';
    $('cuBody').hidden = isTalent;
    if (isTalent) renderTalents();
    else {
      window.SC.starmap.close();
      if (curatorTab === 'about') renderAbout();
      else renderMilestones();
    }
  }
  function openCurator() {
    if (!$('curator').classList.contains('show')) {
      const active = Array.from($('tabbar').children).find((button) =>
        button.classList.contains('on') && button.dataset.tab !== 'curator');
      tabBeforeCurator = active ? active.dataset.tab : 'open';
    }
    $('curator').classList.add('show');
    for (const button of $('tabbar').children) button.classList.toggle('on', button.dataset.tab === 'curator');
    renderCurator();
  }
  function closeCurator() {
    window.SC.starmap.close();
    $('curator').classList.remove('show');
    const restoreTab = tabBeforeCurator || 'open';
    for (const button of $('tabbar').children) button.classList.toggle('on', button.dataset.tab === restoreTab);
    tabBeforeCurator = null;
  }
  $('cuGiftBtn').addEventListener('click', showGiftClaim);
  $('gcLater').addEventListener('click', closeGiftClaim);
  $('gcClaim').addEventListener('click', claimGiftInventory);
  $('giftClaim').addEventListener('click', (e) => {
    if (e.target.id === 'giftClaim' || e.target.classList.contains('gc-shade')) closeGiftClaim();
  });
  $('cuClose').addEventListener('click', closeCurator);
  $('curator').querySelector('.ctabs').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    curatorTab = b.dataset.ctab;
    for (const x of $('curator').querySelectorAll('.ctabs button')) x.classList.toggle('on', x === b);
    renderCurator();
  });
  $('cuBody').addEventListener('click', (e) => {
    const specialGroup = e.target.closest('[data-special-group]');
    if (specialGroup) {
      specialGroupFilter = specialGroup.dataset.specialGroup;
      specialSelectedId = null;
      renderMilestones();
      return;
    }
    const trackToggle = e.target.closest('[data-special-track-toggle]');
    if (trackToggle) {
      const trackId = trackToggle.dataset.specialTrackToggle;
      if (specialExpandedTracks[trackId]) {
        delete specialExpandedTracks[trackId];
      } else {
        specialExpandedTracks[trackId] = true;
        const track = ECO.specialMilestones().filter((m) => m.trackId === trackId);
        const next = track.find((m) => m.unlocked && !m.claimed) ||
          track.find((m) => !m.claimed) || track[track.length - 1];
        if (next) specialSelectedId = next.id;
      }
      renderMilestones();
      return;
    }
    const section = e.target.closest('[data-ms-section]');
    if (section) {
      milestoneSection = section.dataset.msSection;
      renderMilestones();
      return;
    }
    const miscTab = e.target.closest('[data-ms-misc-track]');
    if (miscTab) {
      miscTrack = miscTab.dataset.msMiscTrack;
      miscSelectedId = null;
      renderMilestones();
      return;
    }
    const group = e.target.closest('[data-ms-group]');
    if (group) {
      milestoneGroup = group.dataset.msGroup;
      milestoneSelectedId = null;
      renderMilestones();
      return;
    }
    const scope = e.target.closest('[data-ms-scope]');
    if (scope) {
      milestoneScope = scope.dataset.msScope;
      if (milestoneScope.indexOf('rarity:') === 0) milestoneRarity = Number(milestoneScope.split(':')[1]);
      else if (milestoneScope.indexOf('type:') === 0) milestoneType = Number(milestoneScope.split(':')[1]);
      milestoneSelectedId = null;
      renderMilestones();
      return;
    }
    const node = e.target.closest('[data-milestone-select]');
    if (node) {
      const kind = node.dataset.milestoneKind || 'collection';
      if (kind === 'special') {
        specialSelectedId = node.dataset.milestoneSelect;
        if (node.dataset.milestoneTrack) specialExpandedTracks[node.dataset.milestoneTrack] = true;
      } else if (kind === 'misc') miscSelectedId = node.dataset.milestoneSelect;
      else milestoneSelectedId = node.dataset.milestoneSelect;
      renderMilestones();
      return;
    }
    const button = e.target.closest('[data-milestone]');
    if (!button) return;
    const kind = button.dataset.milestoneKind || 'collection';
    const result = kind === 'special' ? ECO.claimSpecialMilestone(button.dataset.milestone)
      : kind === 'misc' ? ECO.claimMiscMilestone(button.dataset.milestone)
      : ECO.claimCollectionMilestone(button.dataset.milestone);
    if (!result.ok) { toast(result.reason === 'locked' ? '尚未达成这个里程碑' : '这个里程碑已经领取'); return; }
    playGameSound('reward');
    renderMilestones();
    renderPacks(); renderHero(); curatorHead(); renderTop();
    const rewardNotices = [];
    if (result.rewardPacks > 0) rewardNotices.push('标准包 ×' + result.rewardPacks);
    for (const id of Object.keys(result.rewards || {})) {
      const pack = PK.PACKS[id];
      rewardNotices.push((pack ? pack.name : id) + ' ×' + result.rewards[id]);
    }
    if (result.talentPoints) rewardNotices.push('鉴赏点 ×' + result.talentPoints);
    if (result.prodBonus) rewardNotices.push('产能 +' + result.prodBonus + '%');
    toast(rewardNotices.length ? rewardNotices.join('，') + ' 已领取' : '里程碑奖励已领取', 3000);
  });
  ECO.onTalentChange(() => { if ($('curator').classList.contains('show')) renderCurator(); });

  /* ---------- 卡片详情浮层 ----------
   * 入口三个：图鉴格 / 展示位格 / 最近获得格。未收集的卡也能点开（看数据，不能放入展示位）。
   * 主视觉：卡池只有 10.5% 有封面，所以无封面时用「大光盘」当主视觉，而不是留一块空灰。
   * 光盘走 DISC.paintSoloDisc，后续换贴图时这里不用改。
   */
  let detailIdx = -1;

  const tierCls = (r) => CLS[r].toLowerCase();

  function setHeroCover(i) {
    const hero = $('dhero'), cover = $('dcover');
    const url = P.hasImgAt(i) ? P.imgUrlAt(i) : null;
    if (!url) {
      hero.classList.add('noCover');
      cover.style.backgroundImage = '';
      return;
    }
    /* 先按「有封面」布局，同时探一下能不能真加载；失败再退回无封面布局 */
    hero.classList.remove('noCover');
    cover.style.backgroundImage = 'url("' + url + '")';
    const probe = new Image();
    probe.onerror = () => {
      if (detailIdx !== i) return;
      hero.classList.add('noCover');
      cover.style.backgroundImage = '';
    };
    probe.src = url;
  }

  function statCell(label, val, miss) {
    const d = document.createElement('div');
    d.className = 'dstat' + (miss ? ' miss' : '');
    const b = document.createElement('b');
    b.textContent = val;
    const s = document.createElement('s');
    s.textContent = label;
    d.appendChild(b); d.appendChild(s);
    $('dstats').appendChild(d);
    return d;
  }

  /* Steam 评测档位：颜色取自官方 store.css —— 正面 #66C0F4 / 褒贬不一 #B9A074 / 差评 #C85E2D。
     「好评如潮」与「特别好评」共用 positive class，同为蓝色，没有独立专属色。
     阈值 Valve 未公布，取社区实测（好评率 95/80/70/40/20 + 评价数 500/50 分界）。 */
  function reviewTier(ratio, count) {
    if (ratio == null || count < 10) return null;   // 不足 10 篇：Steam 不显示档位
    const p = ratio * 100;
    if (p >= 95 && count >= 500) return { name: '好评如潮', color: '#66c0f4' };
    if (p >= 80 && count >= 50)  return { name: '特别好评', color: '#66c0f4' };
    if (p >= 80)                 return { name: '好评',     color: '#66c0f4' };
    if (p >= 70)                 return { name: '多半好评', color: '#66c0f4' };
    if (p >= 40)                 return { name: '褒贬不一', color: '#b9a074' };
    if (p >= 20)                 return { name: '多半差评', color: '#c85e2d' };
    if (count >= 500)            return { name: '差评如潮', color: '#c85e2d' };
    if (count >= 50)             return { name: '特别差评', color: '#c85e2d' };
    return { name: '差评', color: '#c85e2d' };
  }

  function moneyStr(fen) {
    const y = fen / 100;
    return '¥' + (fen % 100 === 0 ? y.toFixed(0) : y.toFixed(2));
  }

  /* 角标单独抽出来：换展示位后只需重画这一行，不必整体重开详情（重开会重置滚动、
   * 也会重新触发封面加载探测，视觉上闪一下） */
  function paintBadges(i) {
    const rar = P.rarityAt(i);
    const owned = ECO.hasOwned(i);
    const bg = $('dbadges');
    bg.innerHTML = '';
    const badge = (t, cls) => {
      const s = document.createElement('span');
      s.className = 'dbadge' + (cls ? ' ' + cls : '');
      s.textContent = t;
      bg.appendChild(s);
    };
    badge(RNAME[rar], tierCls(rar));
    badge(owned ? '已收集' : '未收集', owned ? 'hi' : '');
    const at = ECO.placedList().indexOf(i);
    if (at >= 0) badge('展示位 ' + (at + 1), 'hi');
    if (P.isToll(i)) badge('天价升档');
    const fl = P.flagsAt(i);
    const pr = P.priceAt(i);
    /* 折扣徽章已移除：详情是「已入库」视角，折扣对已拥有的游戏无意义 */
    if (pr === 0) badge('免费');
    if (fl & 2) badge('有中文');
    if (fl & 1) badge('抢先体验');
  }

  /* 详情页「类型」行：数据来自 40 个类型包的位图（与商店同源，零新增数据）。
   * 排序按包体量升序 —— 小包更能说明这是什么游戏（沉浸潜行 3,144 > 动作 几万）。
   * 一个包都不在 = 构建期 top8 规则没命中（Steam 没给标签，或标签都不在前 8 位），
   * 显示「未归类」而不是留空，否则玩家会以为缺数据；这类款另有「其他」包可抽（见 docs/类型包-v2.md）。 */
  function paintTypes(i) {
    const box = $('dtypes');
    if (!box) return;
    /* 类型数据来自 pack_runtime.js。万一它没加载（旧缓存 / 直接引用单文件调试），
       整行隐藏，而不是把所有游戏都标成「未归类」——那是在说谎。 */
    if (!window.__TYPE_PACKS__ || !window.__TYPE_PACKS__.meta) { box.style.display = 'none'; return; }
    box.style.display = '';
    box.innerHTML = '';
    const lab = document.createElement('em');
    lab.textContent = '类型';
    box.appendChild(lab);
    const list = PK.typesOf(i);
    if (!list.length) {
      const s = document.createElement('span');
      s.className = 'dtype other';
      s.textContent = '未归类';
      box.appendChild(s);
      return;
    }
    for (const t of list) {
      const s = document.createElement('span');
      s.className = 'dtype';
      s.textContent = t.name;
      box.appendChild(s);
    }
  }

  function openDetail(i) {
    if (i == null || i < 0 || i >= P.count()) return;
    detailIdx = i;
    /* 结算抽屉(z-index 100)开着时，详情要抬到它上面；关掉详情再落回。
       所有卡位共用这一个判断，不必在每个点击处传参。 */
    const ub = document.getElementById('ub-root');
    $('detail').classList.toggle('over-ub', !!(ub && ub.classList.contains('on')));

    $('dname').textContent = DISC.nameOf(i);

    /* 副标题：年份（拥有者档位是 SteamSpy 粗估、口径不可靠，已从详情移除） */
    $('dsub').textContent = P.yearAt(i) ? (P.yearAt(i) + ' 年发行') : '';

    paintBadges(i);
    paintTypes(i);

    /* 数据 2×3 */
    const pr = P.priceAt(i);
    $('dstats').innerHTML = '';
    statCell('价格', pr === 0 ? '免费' : moneyStr(pr), false);
    const rr = P.reviewRatioAt(i);
    const nrev = P.reviewAt(i);
    const tier = reviewTier(rr, nrev);
    /* Steam 不显示裸好评率，显示档位名；颜色取官方 store.css 三色。
       有档位时小字带百分比（如「总体评测 · 96%」），不足 10 篇显示「评价不足」。 */
    const revCell = statCell('总体评测', tier ? tier.name : '评价不足', !tier);
    if (tier) {
      revCell.querySelector('b').style.color = tier.color;
      revCell.querySelector('s').textContent = '总体评测 · ' + Math.round(rr * 100) + '%';
    }
    const rel = P.relAt(i);
    if (rel > 0 && P.yearAt(i)) {
      const d = new Date(rel * 1000);
      const mm = ('0' + (d.getMonth() + 1)).slice(-2);
      const dd = ('0' + d.getDate()).slice(-2);
      statCell('发行日期', d.getFullYear() + '-' + mm + '-' + dd, false);
    }
    statCell('评价数', nrev > 0 ? nrev.toLocaleString('en-US') : '无', nrev <= 0);
    /* 拥有者行已移除：SteamSpy 分桶是粗估（发售 1 个月新游戏也被标「2 万+」），与真实评价数矛盾。
       格数为奇数时最后一格通栏，否则右下角会空一块 */
    const cells = $('dstats').children;
    if (cells.length % 2 === 1) cells[cells.length - 1].classList.add('wide');
    $('dappid').textContent = 'AppID ' + P.appidAt(i);
    const ownedForCode = ECO.hasOwned(i);
    const revealedCode = ECO.hasRevealedExchange(i);
    renderDetailExchange(i);

    setHeroCover(i);
    DISC.paintSoloDisc($('ddiscCv'), i, 88, true);
    $('dwrap').scrollTop = 0;
    refreshDetailBtn();
    $('detail').classList.add('show');
  }

  function closeDetail() {
    detailIdx = -1;
    $('detail').classList.remove('show');
    $('detail').classList.remove('over-ub');
    $('dpick').classList.remove('show');
  }

  /* 统一详情入口：所有能点卡的位置（图鉴/结果/战报/展示位/结算抽屉）都走这一个。
     unbind.js 的结算抽屉不能直接引用本 IIFE 内的 openDetail，从这里导出。 */
  (window.SC.ui = window.SC.ui || {}).openDetail = openDetail;

  function slotHintCps(pr) { return (pr / 100 / 5000).toFixed(3); }

  function refreshDetailBtn() {
    const i = detailIdx;
    if (i < 0) return;
    const btn = $('dactBtn'), hint = $('dhint');
    const owned = ECO.hasOwned(i);
    const placed = ECO.placedList();
    const slots = ECO.slotsFor(ECO.ownedCount());
    const at = placed.indexOf(i);
    const pr = P.priceAt(i);

    btn.disabled = false;
    if (!owned) {
      btn.textContent = '未收集 · 无法放入展示位';
      btn.className = 'dbtn';
      btn.disabled = true;
      hint.innerHTML = '开包抽到这张后才能放进展示位。';
      return;
    }
    if (at >= 0) {
      btn.textContent = '从展示位移出（第 ' + (at + 1) + ' 位）';
      btn.className = 'dbtn danger';
      hint.innerHTML = '移出后产能会减少 <b>' + slotHintCps(pr) + ' 币/秒</b>。' +
        '<br>新抽到的更贵卡仍会自动顶掉最便宜的那一格。';
      return;
    }
    const hasEmpty = placed.indexOf(null) >= 0 || placed.length < slots;
    if (hasEmpty) {
      btn.textContent = '放入展示位';
      btn.className = 'dbtn primary';
      hint.innerHTML = '放入后产能 <b>+' + slotHintCps(pr) + ' 币/秒</b>（' +
        moneyStr(pr) + ' ÷ 5000）。';
    } else {
      btn.textContent = '展示位已满 · 换一张';
      btn.className = 'dbtn primary';
      hint.innerHTML = '展示位 <b>' + slots + ' 格</b>都已被占，需要选一张移出。';
    }
  }

  /* 展示位满时：在浮层里直接选「移出哪一张」 */
  function openPicker() {
    const box = $('dpkList');
    box.innerHTML = '';
    const placed = ECO.placedList();
    const i = detailIdx;
    const myPr = P.priceAt(i);
    let allCheaper = true;   // 这张比每一格都便宜 → 换哪张都掉产能，得提前说
    placed.forEach((j) => { if (j != null && P.priceAt(j) < myPr) allCheaper = false; });
    $('dpkNote').innerHTML = allCheaper
      ? '<b style="color:#e5a0a0">这张不比展示位里任何一格贵</b>，换上去产能不会提升。' +
        '通常更划算的做法是等抽到更贵的卡——新卡比最便宜的一格贵时会自动顶替。'
      : '选一张移出，这张会放进去。展示位按卡价降序，放进去后会自动排到对应位置。移出的卡仍在你图鉴里，只是不再计产能。';
    placed.forEach((j, k) => {
      if (j == null) return;
      const row = document.createElement('div');
      row.className = 'dprow';

      const pa = document.createElement('div');
      pa.className = 'pa';
      const cv = document.createElement('canvas');
      pa.appendChild(cv);

      const pt = document.createElement('div');
      pt.className = 'pt';
      const b = document.createElement('b');
      b.textContent = DISC.nameOf(j);
      const s = document.createElement('s');
      const jp = P.priceAt(j);
      const dYuan = Math.round(myPr / 100) - Math.round(jp / 100);
      s.textContent = moneyStr(jp) + ' · ' + slotHintCps(jp) + ' 币/秒' +
        (dYuan === 0 ? ' · 换后产能不变' :
          ' · 换后产能 ' + (dYuan > 0 ? '+' : '') + (dYuan / 5000).toFixed(3));
      pt.appendChild(b); pt.appendChild(s);

      const go = document.createElement('button');
      go.className = 'go';
      go.textContent = '换掉这张';
      go.addEventListener('click', () => {
        const r = ECO.placeCard(i, k);
        $('dpick').classList.remove('show');
        if (r.ok) {
          afterSlotChange();
          playGameSound('place');
          toast('已换上：' + DISC.nameOf(i), 2000);
        } else {
          toast('换位失败：' + r.reason);
        }
      });

      row.appendChild(pa); row.appendChild(pt); row.appendChild(go);
      box.appendChild(row);
      requestAnimationFrame(() => DISC.paintArt(cv, j, 42, 42, 17, false));
    });
    $('dpick').classList.add('show');
  }

  /* 展示位变动后的统一收尾：产能变了，顶栏/展示位页/详情角标都要跟着刷 */
  function afterSlotChange() {
    SAVE.markDirty();
    renderTop();
    if ($('pg-slot').classList.contains('on')) renderSlots();
    if (detailIdx >= 0) {
      paintBadges(detailIdx);
      refreshDetailBtn();
    }
  }

  $('dactBtn').addEventListener('click', () => {
    const i = detailIdx;
    if (i < 0 || !ECO.hasOwned(i)) return;
    const placed = ECO.placedList();
    const at = placed.indexOf(i);
    if (at >= 0) {
      ECO.removeSlot(at);
      afterSlotChange();
      playGameSound('remove');
      toast('已移出展示位', 1800);
      return;
    }
    const r = ECO.placeCard(i);
    if (r.ok) {
      afterSlotChange();
      playGameSound('place');
      toast('已放入展示位第 ' + (r.slot + 1) + ' 位', 1800);
    } else if (r.reason === 'full') {
      openPicker();
    } else if (r.reason === 'already') {
      afterSlotChange();
      toast('这张已经在展示位里了');
    } else {
      toast('放不进去：' + r.reason);
    }
  });

  $('dcodeBtn').addEventListener('click', async () => {
    if (detailIdx < 0 || !ECO.hasOwned(detailIdx)) return;
    if (!ECO.hasRevealedExchange(detailIdx)) {
      const result = ECO.revealExchangeCode(detailIdx);
      if (!result.ok) {
        toast(result.reason === 'funds'
          ? '余额不足，显示交换码需要 ' + walletStr(result.fee) + ' 币'
          : '请先收录这款游戏');
        return;
      }
      renderDetailExchange(detailIdx);
      renderTop();
      toast('已花费 ' + walletStr(result.fee) + ' 币显示交换码');
      return;
    }
    const code = P.exchangeCodeAt(detailIdx);
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        const tmp = document.createElement('textarea');
        tmp.value = code; tmp.style.position = 'fixed'; tmp.style.opacity = '0';
        document.body.appendChild(tmp); tmp.select();
        const copied = document.execCommand('copy');
        tmp.remove();
        if (!copied) throw new Error('copy unavailable');
      }
      toast('交换码已复制：' + code);
    } catch (_) {
      toast('交换码：' + code + '（请长按复制）', 4500);
    }
  });

  $('exchangeInput').addEventListener('input', () => {
    $('exchangeInput').value = $('exchangeInput').value.replace(/\D/g, '').slice(0, 17);
    $('exchangeMessage').textContent = '';
  });
  $('exchangeRedeem').addEventListener('click', () => {
    const input = $('exchangeInput');
    const result = ECO.redeemExchangeCode(input.value);
    renderExchange();
    if (!result.ok) {
      const messages = {
        limit: '今天的 10 次输入机会已用完。',
        invalid: '交换码无效，请检查后再试。',
        owned: '这款游戏已经在你的图鉴里了。',
        funds: '余额不足，导入交换码需要 ' + walletStr(result.fee) + ' 币。',
      };
      $('exchangeMessage').textContent = messages[result.reason] || '兑换失败。';
      return;
    }
    const name = P.nameAt(result.index) || '新游戏';
    input.value = '';
    $('exchangeMessage').textContent = '兑换成功：' + name + '，已加入图鉴。';
    renderAll(true);
    switchTab('col');
    openDetail(result.index);
  });

  function renderDetailExchange(i) {
    if (i < 0) return;
    const ownedForCode = ECO.hasOwned(i);
    const revealedCode = ECO.hasRevealedExchange(i);
    $('dcodeBtn').hidden = !ownedForCode;
    $('dcodeBtn').textContent = revealedCode ? '复制交换码' : '显示交换码 · ' + walletStr(ECO.exchangeDisplayFee()) + ' 币';
    $('dcodeText').textContent = !ownedForCode
      ? '收录这款游戏后可付费显示交换码'
      : revealedCode
        ? '固定交换码 · ' + P.exchangeCodeAt(i)
        : '显示费用 · ' + walletStr(ECO.exchangeDisplayFee()) + ' 币';
  }

  $('dclose').addEventListener('click', closeDetail);
  $('dpkCancel').addEventListener('click', () => $('dpick').classList.remove('show'));
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if ($('dpick').classList.contains('show')) $('dpick').classList.remove('show');
    else if ($('detail').classList.contains('show')) closeDetail();
  });


  /* ---------- 首屏 ---------- */
  function renderAll(resetCol) {
    renderTop(); renderPacks(); renderHero(); renderRecent();
    if (resetCol) invalidateCollect();
    else if ($('pg-col').classList.contains('on')) renderCollect(false);
    if ($('pg-slot').classList.contains('on')) renderSlots();
    if ($('pg-set').classList.contains('on')) renderSet();
  }

  /* ---------- 币随产能增长 ---------- */
  let lastTick = Date.now();
  let appReady = false;
  let namesLoadPromise = null; // 名称段尽早后台加载；开包展示前兜底等待
  let lastColTop = -1;      // tick 里比对用：上一次已同步的图鉴 scrollTop

  /* 移动浏览器切到后台后常会冻结页面，而不是关闭页面。
   * 回到前台时 boot 不会再跑，所以按最后记账时间补做离线结算。 */
  document.addEventListener('visibilitychange', () => {
    if (!appReady || document.visibilityState !== 'visible') return;
    if ((Date.now() - ECO.state().last) / 1000 < 60) return;
    lastTick = Date.now();
    settle(false).then(() => { lastTick = Date.now(); });
  });
  function tick() {
    const now = Date.now();
    const dt = (now - lastTick) / 1000;
    lastTick = now;
    /* dt 上限 60s：后台节流（setInterval 降到 1 次/分钟）时不算在线，
       把这段时长留给离线结算。creditOnline 内部会推进 state.last，
       否则「领取收益」会把在线这段时间再发一遍。 */
    if (dt > 0 && dt < 60) {
      ECO.creditOnline(dt, now);
      const auto = settleJobs ? null : ECO.autoOpenOnline(dt);
      if (auto && auto.result && auto.result.packs > 0) {
        renderRecent(); renderPacks();
        if (window.SC.unbind && window.SC.unbind.play) SC.unbind.play(auto.pack, auto.result);
        else showResult(auto.pack, auto.result);
        invalidateCollect();
      }
    }
    /* 图鉴窗口的最后一道兜底：把滚动条直接拖到列表深处时，scroll 事件实测会晚到
     * （本机 headless：scrollTop 已到 8,609,136，窗口还停在第 0 行，视口全空）。
     * 250ms 比对一次 scrollTop 的成本是一次属性读，换来「怎么拖都不会白屏」。 */
    if ($('pg-col').classList.contains('on') && content.scrollTop !== lastColTop) {
      lastColTop = content.scrollTop;
      flushWindow();
      flushCovers();
    }
    renderTop();
    renderHero();
    maybeShowGiftClaim();
  }

  /* ---------- 启动 ---------- */
  function boot() {
    probeStore();
    P.configure({ base: 'data/' });
    $('bootMsg').textContent = 'meta → core';
    P.load().then(() => {
      $('bootMsg').textContent = '建立经济与存档';
      ECO.attach();
      SAVE.configure({ codec: browserCodec() });
      /* 名称段和读档并行加载，尽量在首次开包前就绪。 */
      namesLoadPromise = P.loadNames().then(() => true).catch((e) => {
        console.warn('游戏名称后台加载失败：', e);
        return false;
      });
      return SAVE.load();
    }).then((r) => {
      /* 【必须是 r.data 不是 r.snap】save 层 assemble() 返回的是
       *   { state:'ok', envelope, data }，没有 snap 字段。写成 r.snap 时得到 undefined，
       *   restore(undefined) 直接 return false —— 不抛错、不弹提示，于是每次刷新都静默
       *   回到新档（实测：写盘 646B 成功，二次打开 coins 回到 90.00、已收 0 张）。 */
      if (r.state === 'ok') ECO.restore(r.data);
      else if (r.state === 'none') ECO.seedStarters();
      else {
        toast('存档读取失败（' + r.code + '）：' + r.message + '。已从新档开始，旧档未被覆盖。', 8000);
        ECO.seedStarters();
      }
      SAVE.startAuto();
      loadSortPref();
      renderSort();
      renderFilters();
      renderAll(true);
      enableDragScroll();
      $('boot').classList.add('off');
      lastTick = Date.now();

      /* 09 水彩墨线风：Q/N/R/SR/SSR/UR 使用独立 WebP；失败时回落程序化绘制。 */
      DISC.onSkinChange(() => {
        renderAll(true);
        if (detailIdx >= 0) DISC.paintSoloDisc($('ddiscCv'), detailIdx, 88, true);
      });
      DISC.setSkin({
        default: 'img/disc/q.webp',
        '0': 'img/disc/q.webp',   // Q / 未知
        '1': 'img/disc/n.webp',   // N
        '2': 'img/disc/r.webp',   // R
        '3': 'img/disc/sr.webp',  // SR
        '4': 'img/disc/ssr.webp', // SSR
        '5': 'img/disc/ur.webp',  // UR
      });

      /* #col / #slot / #set 直接落在对应 tab（调试与深链用） */
      const h = (location.hash || '').replace('#', '');
      if (h && ['col', 'slot', 'exchange', 'set'].indexOf(h) >= 0) switchTab(h);

      if (!namesLoadPromise) namesLoadPromise = P.loadNames().then(() => true, () => false);
      namesLoadPromise.then((loaded) => {
        if (!loaded) return;
        /* 名称段加载完成后统一重绘后台期间先画出的占位名称。 */
        renderRecent();
        refreshResultNames();
        invalidateCollect();
        if ($('pg-slot').classList.contains('on')) renderSlots();
      });
      setTimeout(() => { P.loadImg(); }, 1200);

      appReady = true;
      settle(false);
      setInterval(tick, 250);
    }).catch((e) => {
      $('bootMsg').textContent = '加载失败：' + e.message;
      $('bootMsg').style.color = '#e58484';
    });
  }

  window.addEventListener('load', boot);
})();
