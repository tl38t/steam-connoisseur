/* 鉴赏家星图：游戏状态与升级结算由经济模块提供。 */
(function () {
  'use strict';
  const SC = window.SC;
  const T = SC.talents, PK = SC.packs, ECO = SC.eco;
  const root = document.getElementById('sm-map');
  let mounted = null;
  let options = {};

  function mount() {
    if (mounted) return mounted;
    const branches = T.list();
    const D = {
      eyeNeed: T.EYE_NEED,
      ringOrder: T.RING_ORDER,
      funcs: branches.filter((b) => b.kind !== 'group' && b.kind !== 'bargain').map((b) => ({ ...b })),
      groups: T.RING_ORDER.map((name) => ({ ...T.byId('g:' + name) })),
      packs: branches.filter((b) => b.kind === 'bargain').map((branch) => {
        const pack = PK.PACKS[branch.packId];
        return { ...pack, group: T.GROUP_OF[pack.id], levels: branch.levels, costs: branch.costs, branch };
      }).filter((p) => p.group),
    };
    mounted = createMap(D);
    return mounted;
  }

  function open(handlers) {
    options = handlers;
    root.hidden = false;
    const map = mount();
    map.resize();
    map.render();
  }

  SC.starmap = { mount, open, close: () => mounted?.close(), render: () => mounted?.render() };

  function createMap(D) {
    const R_CORE = 62, R_FUNC = 205, R_GROUP = 520, R_PACK = 800;
    const GAP_DEG = 5.5;
    const PER_DEG = (360 - D.groups.length * GAP_DEG) / Math.max(1, D.packs.length);

    const GROUP_COLOR = {
      '基础补给':      '#e0b855',
      '建设经营':      '#5ed6a8',
      '策略':          '#4b8fc4',
      '动作':          '#e0559a',
      '角色扮演':      '#a97fe0',
      '卡牌解谜叙事':  '#66c0f4',
      '题材世界':      '#c08a5a',
      '驾驶体育音乐':  '#ff9a4d',
      '社交介质':      '#8fa3b8',
    };

    const EYE_CHAIN = T.EYE_CHAIN;
    const FUNC_COLOR = {
      display: '#8fa3b8', prod: '#e0b855', cd: '#ff9a4d',
      autoOpen: '#77c99a', eyeR: '#5ed6a8', eyeSR: '#66c0f4', eyeSSR: '#a97fe0', eyeUR: '#e0559a', rebate: '#4b8fc4',
    };
    /* 全览时功能节点只写短名：内圈屏幕周长只有 ~2π×57≈358px，8 个节点塞全名必重叠 */
    const FUNC_SHORT = {
      display: '展示位', prod: '钞能力', autoOpen: '自动', cd: '手速',
      eyeR: 'R', eyeSR: 'SR', eyeSSR: 'SSR', eyeUR: 'UR', rebate: '返利',
    };

    /* =====================================================================
     * 1. 布局：角度分配 → 坐标
     * ===================================================================== */
    const POL = (a, r) => ({ x: Math.cos(a * Math.PI / 180) * r, y: Math.sin(a * Math.PI / 180) * r });

    let acc = -90;
    D.ringOrder.forEach((gname) => {
      const g = D.groups.find((x) => x.name === gname);
      const span = g.packIds.length * PER_DEG;
      g.a0 = acc; g.a1 = acc + span; g.ang = acc + span / 2;
      acc += span + GAP_DEG;
    });

    const LAST_END = acc - GAP_DEG;

    /* 功能节点角度 = 所辖组按包数加权平均；眼力 UR 无子组，挂在末端。
     * 只带一个子组时故意偏 −8°：否则功能和品类落在同一条射线上，标签在屏幕上叠成一行。 */
    let orphanFuncIndex = 0;
    D.funcs.forEach((f) => {
      const kids = D.groups.filter((g) => g.parent === f.id);
      if (!kids.length) { f.ang = LAST_END + 9 + orphanFuncIndex++ * 12; return; }
      if (kids.length === 1) { f.ang = kids[0].ang - 8; return; }
      let sw = 0, s = 0;
      kids.forEach((g) => { const w = g.packIds.length; sw += w; s += g.ang * w; });
      f.ang = s / sw;
    });

    /* 节点表 */
    const NODES = [];
    const BY_ID = {};

    function push(n) { NODES.push(n); BY_ID[n.id] = n; return n; }

    const core = push({
      id: 'core', kind: 'core', name: '鉴赏家', r: R_CORE,
      x: 0, y: 0, ang: -90, color: '#e0b855',
    });

    D.funcs.forEach((f) => {
      const p = POL(f.ang, R_FUNC);
      push({
        id: f.id, kind: 'func', name: f.name, desc: f.desc, r: 32,
        x: p.x, y: p.y, ang: f.ang, color: FUNC_COLOR[f.id] || '#4b8fc4', ref: f,
      });
    });

    D.groups.forEach((g) => {
      const p = POL(g.ang, R_GROUP);
      push({
        id: g.id, kind: 'group', name: g.name, r: 36,
        x: p.x, y: p.y, ang: g.ang, color: GROUP_COLOR[g.name] || '#8fa3b8',
        ref: g, parent: g.parent, need: g.need, packIds: g.packIds,
        desc: '该组 ' + g.packIds.length + ' 个包 · 每级 −0.5%（满级 −5%）',
      });
    });

    const PACK_BY_ID = {};
    D.packs.forEach((P) => {
      const g = D.groups.find((x) => x.name === P.group);
      const idx = g.packIds.indexOf(P.id);
      const ang = g.a0 + (idx + 0.5) * PER_DEG;
      const p = POL(ang, R_PACK);
      PACK_BY_ID[P.id] = push({
        id: P.branch.id, kind: 'pack', name: P.name, short: P.short, r: 25,
        x: p.x, y: p.y, ang, color: GROUP_COLOR[P.group] || '#8fa3b8',
        ref: P, packId: P.id, groupName: P.group, groupId: g.id,
        desc: '该包价格 −2%/级 · 满级 −40%',
      });
    });

    /* 包 → 组 */
    NODES.forEach((n) => {
      if (n.kind !== 'group') return;
      n.packNodes = n.packIds.map((id) => PACK_BY_ID[id]);
    });

    /* =====================================================================
     * 2. 模拟状态（demo 用，不是游戏存档）
     * ===================================================================== */
    function lvOf(id) {
      const node = BY_ID[id];
      const branch = node?.kind === 'pack' ? node.ref.branch : node?.ref;
      return branch ? T.lvOf(ECO.state().talents, branch) : 0;
    }
    function statusOf(n) {
      if (n.kind === 'core') return { state: 'core' };
      const info = ECO.talentInfo(n.id);
      if (!info) return { state: 'unknown' };
      if (info.reason === 'prereq') {
        const parent = BY_ID[info.prereqId];
        return n.kind === 'pack'
          ? { state: 'group', group: parent }
          : { state: 'parent', parent, need: info.prereqNeed, level: info.prereqLevel };
      }
      return { state: info.reason || 'ready', gate: info.gate, cost: info.cost };
    }

    function arcPath(a, b, bulge) {
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const len = Math.hypot(mx, my) || 1;
      const cx = mx + (mx / len) * (bulge || 0);
      const cy = my + (my / len) * (bulge || 0);
      return 'M' + a.x.toFixed(1) + ' ' + a.y.toFixed(1) +
        'Q' + cx.toFixed(1) + ' ' + cy.toFixed(1) + ' ' +
        b.x.toFixed(1) + ' ' + b.y.toFixed(1);
    }

    const LINKS = [];
    function link(a, b, opt) {
      LINKS.push({ a, b, bulge: opt && opt.bulge || 0, kind: opt && opt.kind || 'tree' });
    }
    D.funcs.forEach((f) => {
      if (f.id !== 'cd') link(core, BY_ID[f.id]);
    });
    link(BY_ID.autoOpen, BY_ID.cd, { kind: 'prereq' });
    D.groups.forEach((g) => link(BY_ID[g.parent], BY_ID[g.id]));
    D.groups.forEach((g) => { g.packIds.forEach((pid) => link(BY_ID[g.id], PACK_BY_ID[pid])); });
    for (let i = 1; i < EYE_CHAIN.length; i++) {
      link(BY_ID[EYE_CHAIN[i - 1]], BY_ID[EYE_CHAIN[i]], { bulge: 40, kind: 'eye' });
    }

    /* 连线状态：两端节点是否「通」 */
    function linkLit(l) {
      const a = l.a, b = l.b;
      if (a.kind === 'core') return lvOf(b.id) > 0;
      if (b.kind === 'pack') return lvOf(a.id) > 0;                 // 组开了才点亮包连线
      if (b.kind === 'group') return lvOf(b.id) > 0 || lvOf(a.id) >= b.need;
      if (l.kind === 'eye') return lvOf(a.id) >= D.eyeNeed;         // 眼力链：上一档够了就亮
      return lvOf(b.id) > 0;
    }

    /* =====================================================================
     * 5. 渲染
     * ===================================================================== */
    const camEl = document.getElementById('sm-cam');
    const starsEl = document.getElementById('sm-stars');
    const linksEl = document.getElementById('sm-links');
    const nodesEl = document.getElementById('sm-nodes');
    const labelsEl = document.getElementById('sm-labels');

    /* 背景星点：LCG 伪随机，保证每次刷新一样 */
    (function stars() {
      let seed = 20261210;
      const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      let out = '';
      for (let i = 0; i < 144; i++) {
        const a = rnd() * Math.PI * 2;
        const r = 60 + Math.pow(rnd(), 0.62) * 1120;
        const x = Math.cos(a) * r, y = Math.sin(a) * r;
        const s = 0.6 + rnd() * 1.7;
        const o = 0.08 + rnd() * 0.34;
        out += '<circle cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="' + s.toFixed(2) +
          '" fill="#dbe9ff" opacity="' + o.toFixed(2) + '"/>';
      }
      starsEl.innerHTML = out;
    })();

    function fmt(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }


    const marks = {
      '基础补给': 'M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20z M12 8a4 4 0 1 0 0 8 4 4 0 1 0 0-8z',
      '建设经营': 'M3 22V11h5v11z M10 22V2h6v20z M18 22V8h4v14z',
      '动作': 'M14 0L3 14h8l-1 10L22 9h-8z',
      '社交介质': 'M2 3h20v14H11l-5 5v-5H2z M5 8h14v2H5z M5 12h9v2H5z',
      '角色扮演': 'M3 4h18v11l-9 8-9-8z M12 6l-2 4-4 .5 3 3-.7 4.1 3.7-2 3.7 2-.7-4.1 3-3-4-.5z',
      '卡牌解谜叙事': 'M4 4h5a3 3 0 1 1 6 0h5v5a3 3 0 0 0 0 6v5h-5a3 3 0 0 1-6 0H4v-5a3 3 0 0 0 0-6z',
      '驾驶体育音乐': 'M3 2h2v21H3z M7 4q4-2 8 0t7 0v11q-4 2-8 0t-7 0z M8 5v4h4V5z M12 9v4h4V9z M16 9h5V6h-5z',
      '题材世界': 'M1 22 8 9l4 6 5-12 6 19z M14 14h5l-2-5z',
      '策略': 'M3 2h4v4h3V2h4v4h3V2h4v8l-3 3 2 7h2v3H2v-3h2l2-7-3-3z M10 22v-5a2 2 0 0 1 4 0v5z',
    };

    const abilityMarks = {
      display: 'M2 3h20v14H2z M5 6v8h14V6z M9 18h6v2h4v2H5v-2h4z',
      prod: 'M12 1a11 11 0 1 0 0 22 11 11 0 1 0 0-22z M11 4h2v2h4v2h-6q-1 0-1 1t1 1h2a3 3 0 0 1 0 6v2h-2v-2H7v-2h6q1 0 1-1t-1-1h-2a3 3 0 0 1 0-6z',
      autoOpen: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z M12 6v6l4 2',
      cd: 'M13 1 2 14h8l-1 9L22 9h-9z',
      rebate: 'M3 10a9 9 0 0 1 14-6l2-2v7h-7l2-2a5 5 0 0 0-7 3z M21 14a9 9 0 0 1-14 6l-2 2v-7h7l-2 2a5 5 0 0 0 7-3z',
      eyeR: 'M1 12q11-15 22 0-11 15-22 0z M12 7a5 5 0 1 0 0 10 5 5 0 1 0 0-10z M12 10a2 2 0 1 0 0 4 2 2 0 1 0 0-4z',
      eyeSR: 'M1 12q11-15 22 0-11 15-22 0z M12 6l-5 6 5 6 5-6z M12 9l-2.3 3 2.3 3 2.3-3z',
      eyeSSR: 'M1 12q11-15 22 0-11 15-22 0z M12 5l-2 4-4 .5 3 2.8L8 17l4-2.3 4 2.3-1-4.7 3-2.8-4-.5z',
      eyeUR: 'M12 0l2.5 7 8 5-8 5-2.5 7-2.5-7-8-5 8-5z M12 8a4 4 0 1 0 0 8 4 4 0 1 0 0-8z',
    };

    function nodeGlyph(path, side) {
      if (!path) return '<circle class="glyph" r="6"/>';
      return '<path class="glyph" fill-rule="evenodd" d="' + path +
        '" transform="translate(' + (-side / 2) + ' ' + (-side / 2) + ') scale(' + (side / 24) + ')"/>';
    }

    document.getElementById('sm-tracks').innerHTML = [146,205,267,511,529,786,800,818,844]
      .map((radius, i) => '<circle class="sm-track' + ([0,2,8].includes(i) ? ' dotted' : '') + '" r="' + radius + '"/>').join('');

    function selectionRoute() {
      const edges = new Set();
      const nodes = new Set();
      const add = (a, b) => { edges.add(a + '>' + b); nodes.add(a); nodes.add(b); };
      let node = BY_ID[SEL];
      if (!node) return { edges, nodes };
      nodes.add(node.id);
      if (node.kind === 'pack') {
        add(node.groupId, node.id);
        node = BY_ID[node.groupId];
      }
      if (node.kind === 'group') {
        add(node.parent, node.id);
        node = BY_ID[node.parent];
      }
      if (node.kind === 'func') {
        const eyeIndex = EYE_CHAIN.indexOf(node.id);
        if (node.id === 'cd') {
          add('core', 'autoOpen');
          add('autoOpen', 'cd');
        } else if (eyeIndex > 0) {
          add('core', EYE_CHAIN[0]);
          for (let i = 1; i <= eyeIndex; i++) add(EYE_CHAIN[i - 1], EYE_CHAIN[i]);
        } else add('core', node.id);
      }
      return { edges, nodes };
    }

    function drawLinks() {
      const { edges } = selectionRoute();
      const picked = BY_ID[SEL];
      const normal = [], active = [];
      for (const link of LINKS) {
        const routed = edges.has(link.a.id + '>' + link.b.id);
        const cls = 'lk' + (linkLit(link) ? ' lit' : '') + (routed ? ' route' : '');
        const tint = routed ? ' style="--beam:' + picked.color + '"' : '';
        (routed ? active : normal).push('<path class="' + cls + '" d="' + arcPath(link.a, link.b, link.bulge) + '"' + tint + '/>');
      }
      linksEl.innerHTML = normal.concat(active).join('');
    }

    function drawNodes() {
      const { nodes } = selectionRoute();
      const badge = 'M-17-30H17L30-17V17L17 30H-17L-30 17V-17Z';
      nodesEl.innerHTML = NODES.map((n, i) => {
        const state = statusOf(n).state;
        const lv = n.kind === 'core' ? ECO.levelInfo().lv : lvOf(n.id);
        const selected = SEL === n.id;
        const classes = ['sm-nd', 'sm-nd-' + n.kind];
        if (nodes.has(n.id)) classes.push('route-node');
        if (selected) classes.push('sel');
        if (state === 'ready') classes.push('ready');
        if (state === 'max') classes.push('max');
        if (['parent','group','level','points'].includes(state)) classes.push('dim');

        let art;
        if (n.kind === 'core') {
          art = '<circle class="disc-rim" r="60" fill="url(#sm-discFace)"/>' +
            [28,35,45,53,56].map(r => '<circle class="sm-core-track" r="' + r + '"/>').join('') +
            '<circle r="10" fill="#101820" stroke="#a4c0ca"/>' +
            '<circle r="65" fill="none" stroke="#b6ded9" stroke-width="3" pathLength="100" stroke-dasharray="' + (100 * ECO.levelInfo().inLv) + ' 100" transform="rotate(-90)"/>' +
            '<text class="coreT" y="-17">鉴赏家</text><text class="coreL" y="27">Lv' + ECO.levelInfo().lv + '</text>';
        } else if (n.kind === 'group') {
          art = '<path class="badge" d="' + badge + '"/>' + nodeGlyph(marks[n.name], 30);
        } else if (n.kind === 'pack') {
          art = '<circle class="pack-base" r="25"/>' + nodeGlyph(SC.disc.typeSilhouettePath(n.packId), 33);
        } else {
          art = '<circle class="base" r="26"/>' + nodeGlyph(abilityMarks[n.id], 32);
        }

        if (n.kind !== 'core' && n.kind !== 'pack' && lv > 0) {
          art += '<circle class="ring" r="' + (n.r + 4) + '" pathLength="100" stroke-dasharray="' +
            (100 * lv / n.ref.levels) + ' 100" transform="rotate(-90)"/>';
        }
        if (state === 'max') art += '<text class="ok" x="18" y="-17">✓</text>';
        return '<g class="' + classes.join(' ') + '" data-id="' + n.id + '" style="--ink:' + n.color +
          '" transform="translate(' + n.x + ' ' + n.y + ')"><circle class="halo" r="' + (n.r + 8) +
          '" style="fill:' + n.color + ';animation-delay:' + (-i*.17 % 2.1).toFixed(2) +
          's"/><circle class="active-outline" r="' + (n.r + 9) + '"/>' + art +
          '<circle class="hit" r="' + (n.kind === 'pack' ? 40 : n.r + 12) + '"/></g>';
      }).join('');
    }

    /* 标签层：不随缩放，字号恒定 */
    function drawLabels() {
      let out = '';
      NODES.forEach((n, i) => {
        out += '<text class="lb lb-' + n.kind + '" data-i="' + i + '" text-anchor="middle"></text>';
      });
      labelsEl.innerHTML = out;
    }

    /* =====================================================================
     * 6. 视角
     * ===================================================================== */
    const sky = document.getElementById('sm-sky');
    const view = { x: 0, y: 0, k: 0.5 };
    let vw = 0, vh = 0;

    function clampView() {
      const lim = 1500;
      view.x = Math.max(-lim, Math.min(lim, view.x));
      view.y = Math.max(-lim, Math.min(lim, view.y));
      view.k = Math.max(0.16, Math.min(2.2, view.k));
    }

    function syncHud() {
      document.getElementById('sm-lvTxt').textContent = 'Lv' + ECO.levelInfo().lv;
      document.getElementById('sm-coinTxt').textContent = fmt(ECO.state().talentPoints);
    }

    let rafId = 0;
    function flush() {
      clampView();
      const cx = vw / 2, cy = vh / 2;
      camEl.setAttribute('transform',
        'translate(' + cx.toFixed(2) + ' ' + cy.toFixed(2) + ') scale(' + view.k.toFixed(4) + ') translate(' +
        (-view.x).toFixed(2) + ' ' + (-view.y).toFixed(2) + ')');
      placeLabels();
      syncHud();
    }
    function apply() {
      if (root.hidden || rafId) return;
      rafId = requestAnimationFrame(() => { rafId = 0; flush(); });
    }

    function toScreen(n) {
      return { x: (n.x - view.x) * view.k + vw / 2, y: (n.y - view.y) * view.k + vh / 2 };
    }

    /* k<0.52 只显示「能力短名 + 品类短名」，包名一律隐藏：
     * 全览时包环屏幕间距只有 92k≈26px，塞 2 字标签必然互相压。 */
    let lastLabelTier = -1;
    function placeLabels() {
      const k = view.k;
      const tier = k < 0.52 ? 0 : k < 0.9 ? 1 : 2;
      const texts = labelsEl.childNodes;
      let ti = 0;
      const placed = [];
      /* 核 / 能力 / 品类 的屏幕圆，供标签避让用（每帧算一次，18 个） */
      const BIG_SCREEN = NODES.filter((m) => m.kind !== 'pack').map((m) => {
        const p = toScreen(m);
        return { x: p.x, y: p.y, r: Math.max(m.r * k, 7) };
      });
      NODES.forEach((n) => {
        const el = texts[ti++];
        if (!el) return;
        const s = toScreen(n);

        /* 核：SVG 里的字随缩放变小，全览时根本读不出，所以标签层补一份。
         * 放大到 0.6 以上就藏掉，免得和核内大字重复。 */
        if (n.kind === 'core') {
          el.setAttribute('x', s.x.toFixed(1));
          el.setAttribute('y', (s.y + n.r * k + 24).toFixed(1));
          el.setAttribute('text-anchor', 'middle');
          el.style.display = k < 0.6 ? '' : 'none';
          const ct = '鉴赏家 Lv' + ECO.levelInfo().lv;
          if (el.textContent !== ct) {
            el.textContent = ct;
            el.setAttribute('fill', '#c8e2e2');
            el.setAttribute('font-size', '12');
            el.setAttribute('font-weight', '600');
          }
          return;
        }

        const off = Math.max(n.r * k, 9) + 11;
        const right = Math.cos(n.ang * Math.PI / 180) >= -0.15;
        /* 竖直方向：节点在中心上下时，标签上下分开，避免压住节点 */
        const up = Math.sin(n.ang * Math.PI / 180) < -0.45;
        const dy = up ? -off : (Math.sin(n.ang * Math.PI / 180) > 0.45 ? off + 10 : off * 0.55);

        let show = true, txt = n.name;
        if (n.kind === 'pack') {
          if (tier === 0) show = false;
          else txt = tier === 1 ? n.short : n.name;
        } else if (n.kind === 'func') {
          txt = tier === 0 ? FUNC_SHORT[n.id] : n.name.replace('眼力：', '眼力 ');
        } else if (n.kind === 'group') {
          txt = tier === 0 ? n.name.slice(0, 2) : n.name;
        }

        const fs = n.kind === 'group' ? (tier === 0 ? 12 : 13) : n.kind === 'func' ? 12 : 11;
        const tw = txt.length * fs * 0.95;     /* 中文按一字一号宽近似，够用来防越界 */

        let lx = right ? s.x + off : s.x - off;
        let ly = s.y + dy;
        const anchor = right ? 'start' : 'end';

        if (n.kind === 'pack') {
          /* 包名只画在视口内：47 个一起 clamp 会沿边缘堆成两条竖排，比隐藏更难看 */
          if (s.x < 4 || s.x > vw - 4 || s.y < 4 || s.y > vh - 4) show = false;
          else if (anchor === 'start' ? (lx + tw > vw - 4) : (lx - tw < 4)) show = false;
        } else {
          /* 能力和品类是导航锚点：节点被拖出视口时，标签跟着推回边界内，
           * 否则屏幕上只剩半个字（「力 SR」「题材」这种）。 */
          if (anchor === 'start' && lx + tw > vw - 10) lx = vw - 10 - tw;
          if (anchor === 'end' && lx - tw < 10) lx = 10 + tw;
          lx = Math.max(10, Math.min(vw - 10, lx));
          ly = Math.max(18, Math.min(vh - 18, ly));

          /* 推回边缘后标签会盖到别的节点上，不一定压的是自己那颗：
           * k=0.75 时「驾驶体育音乐」被挤到左沿，正好横穿眼力 R 的圆。
           * 只对核 / 能力 / 品类这三类做避让，包节点太密，标签本来就在它们之间。 */
          const boxOf = (yy) => {
            const L = anchor === 'start' ? lx : lx - tw;
            return { l: L, r: L + tw, t: yy - fs * 0.85, b: yy + fs * 0.32 };
          };
          for (let g2 = 0; g2 < 5; g2++) {
            const bb = boxOf(ly);
            let pushY = -1;
            for (let bi = 0; bi < BIG_SCREEN.length; bi++) {
              const m = BIG_SCREEN[bi];
              if (bb.r > m.x - m.r && bb.l < m.x + m.r && bb.b > m.y - m.r && bb.t < m.y + m.r) {
                pushY = m.y + m.r + fs * 1.2; break;
              }
            }
            if (pushY < 0) break;
            ly = Math.max(18, Math.min(vh - 18, pushY));
          }

          /* 贴边标签会排成一列并互相压住（k=0.62 时六个标签全挤在左沿），
           * 逐步下推避让；推到底就改往上顶。碰撞盒只算能力 / 品类，包标签不参与。 */
          for (let guard = 0; guard < 8; guard++) {
            const b = boxOf(ly);
            let hit = null;
            for (let pi = 0; pi < placed.length; pi++) {
              const p = placed[pi];
              if (Math.min(b.r, p.r) - Math.max(b.l, p.l) > -2 &&
                  Math.min(b.b, p.b) - Math.max(b.t, p.t) > -2) { hit = p; break; }
            }
            if (!hit) { placed.push(b); break; }
            ly = hit.b + fs * 1.25;
            if (ly > vh - 18) ly = hit.t - fs * 0.5;
            ly = Math.max(18, Math.min(vh - 18, ly));
          }
        }

        el.setAttribute('x', lx.toFixed(1));
        el.setAttribute('y', ly.toFixed(1));
        el.setAttribute('text-anchor', anchor);
        el.style.display = show ? '' : 'none';
        if (show && (el.textContent !== txt || lastLabelTier !== tier)) {
          el.textContent = txt;
          el.setAttribute('fill', n.kind === 'pack' ? '#7b8fa3' : n.color);
          el.setAttribute('font-size', String(fs));
          el.setAttribute('font-weight', n.kind === 'group' ? '600' : '400');
        }
      });
      lastLabelTier = tier;
    }

    /* fit 全图 */
    function fit() {
      if (!vw || !vh) return;
      const R = R_PACK + 70;
      const kFit = Math.min(vw, vh) / (R * 2) * 0.94;
      view.k = Math.max(0.16, Math.min(.72, kFit * .98));
      view.x = 0;
      view.y = 0;
      apply();
    }

    /* =====================================================================
     * 7. 手势：单指平移 / 双指捏合 / 点击命中
     * ===================================================================== */
    const ptrs = new Map();
    let dragStart = null, moved = 0, pinchStart = null;

    function localPt(e) {
      const r = sky.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    }

    sky.addEventListener('pointerdown', (e) => {
      sky.setPointerCapture && sky.setPointerCapture(e.pointerId);
      ptrs.set(e.pointerId, localPt(e));
      moved = 0;
      if (ptrs.size === 1) {
        dragStart = { p: localPt(e), vx: view.x, vy: view.y, t: Date.now() };
        pinchStart = null;
      } else if (ptrs.size === 2) {
        const [a, b] = [...ptrs.values()];
        pinchStart = {
          d: Math.hypot(a.x - b.x, a.y - b.y),
          k: view.k,
          mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
          vx: view.x, vy: view.y,
        };
        dragStart = null;
      }
    });

    sky.addEventListener('pointermove', (e) => {
      if (!ptrs.has(e.pointerId)) return;
      const p = localPt(e);
      const prev = ptrs.get(e.pointerId);
      moved += Math.hypot(p.x - prev.x, p.y - prev.y);
      ptrs.set(e.pointerId, p);

      if (ptrs.size === 1 && dragStart) {
        view.x = dragStart.vx - (p.x - dragStart.p.x) / view.k;
        view.y = dragStart.vy - (p.y - dragStart.p.y) / view.k;
        apply();
      } else if (ptrs.size === 2 && pinchStart) {
        const [a, b] = [...ptrs.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const k = Math.max(0.16, Math.min(2.2, pinchStart.k * (d / pinchStart.d)));
        /* 以捏合起点中点为锚：该点下的世界坐标保持不动 */
        const wx = pinchStart.vx + (pinchStart.mid.x - vw / 2) / pinchStart.k;
        const wy = pinchStart.vy + (pinchStart.mid.y - vh / 2) / pinchStart.k;
        view.k = k;
        view.x = wx - (mid.x - vw / 2) / k;
        view.y = wy - (mid.y - vh / 2) / k;
        apply();
      }
    });

    function endPointer(e) {
      if (!ptrs.has(e.pointerId)) return;
      ptrs.delete(e.pointerId);
      if (ptrs.size < 2) pinchStart = null;
      const tap = ptrs.size === 0 && dragStart && moved < 9 && Date.now() - dragStart.t < 600;
      if (tap) hitTest(localPt(e));
      if (ptrs.size === 0) dragStart = null;
    }
    sky.addEventListener('pointerup', endPointer);
    sky.addEventListener('pointercancel', (event) => {
      moved = Infinity;
      endPointer(event);
    });

    /* 滚轮缩放（桌面） */
    sky.addEventListener('wheel', (e) => {
      e.preventDefault();
      const p = localPt(e);
      const wx = view.x + (p.x - vw / 2) / view.k;
      const wy = view.y + (p.y - vh / 2) / view.k;
      const k = Math.max(0.16, Math.min(2.2, view.k * (e.deltaY < 0 ? 1.12 : 0.89)));
      view.k = k;
      view.x = wx - (p.x - vw / 2) / k;
      view.y = wy - (p.y - vh / 2) / k;
      apply();
    }, { passive: false });

    function hitTest(p) {
      const wx = view.x + (p.x - vw / 2) / view.k;
      const wy = view.y + (p.y - vh / 2) / view.k;
      let best = null, bd = 1e9;
      NODES.forEach((n) => {
        const d = Math.hypot(n.x - wx, n.y - wy);
        const hitR = n.kind === 'pack' ? 36 : n.r + 10;
        if (d < hitR && d < bd) { bd = d; best = n; }
      });
      if (best) select(best.id); else closeCard();
    }

    /* =====================================================================
     * 8. 卡片
     * ===================================================================== */
    const cardEl = document.getElementById('sm-card');
    let SEL = null;

    const KIND_LABEL = { core: '核心', func: '能力', group: '品类', pack: '议价' };

    function select(id) {
      SEL = id;
      drawLinks();
      drawNodes();
      renderCard();
      cardEl.classList.remove('hide');
    }

    function closeCard() {
      SEL = null;
      cardEl.classList.add('hide');
      drawLinks();
      drawNodes();
    }

    function renderCard() {
      const n = BY_ID[SEL];
      if (!n) return;
      const st = statusOf(n);
      document.getElementById('sm-cTag').textContent = KIND_LABEL[n.kind];
      document.getElementById('sm-cTag').style.color = n.color;
      document.getElementById('sm-cName').textContent = n.name;
      cardEl.style.setProperty('--accent', n.color);
      const art = document.getElementById('sm-packPreview');
      art.hidden = n.kind !== 'pack';
      if (!art.hidden) SC.ui.paintPackStack(art, n.packId, 44, 36);

      const buyBtn = document.getElementById('sm-buy');

      if (n.kind === 'core') {
        document.getElementById('sm-cLv').textContent = 'Lv' + ECO.levelInfo().lv;
        document.getElementById('sm-cDesc').textContent = '星图核心。关卡、天赋、议价都挂在这里。';
        document.getElementById('sm-cBar').style.width = (100 * ECO.levelInfo().inLv) + '%';
        document.getElementById('sm-cCost').innerHTML = '节点 <b>' + NODES.length + '</b> 个';
        document.getElementById('sm-cTotal').innerHTML = '点亮 <b>' +
          NODES.filter((x) => x.kind !== 'core' && lvOf(x.id) > 0).length + '</b> 个';
        document.getElementById('sm-cLock').style.display = 'none';
        buyBtn.textContent = '关闭';
        buyBtn.className = 'no';
        buyBtn.disabled = false;
        buyBtn.onclick = closeCard;
        return;
      }

      const ref = n.ref, lv = lvOf(n.id);
      document.getElementById('sm-cLv').textContent = 'Lv' + lv + ' / ' + ref.levels;
      document.getElementById('sm-cBar').style.width = (lv / ref.levels * 100).toFixed(1) + '%';

      let desc = n.desc || '';
      if (n.kind === 'group') {
        desc = '升一级：本品类包价再降 0.5% · 覆盖 ' + n.packIds.length + ' 种包';
      }
      if (n.kind === 'pack') desc = '所属：' + n.groupName + ' · ' + desc;
      document.getElementById('sm-cDesc').textContent = desc;
      document.getElementById('sm-cDesc').style.whiteSpace = 'pre-line';

      const paid = ref.costs.slice(0, lv).reduce((sum, cost) => sum + cost, 0);
      document.getElementById('sm-cCost').innerHTML = lv >= ref.levels
        ? '已满级'
        : '下一级 <b>' + fmt(st.cost) + '</b> 鉴赏点';
      document.getElementById('sm-cTotal').innerHTML = paid > 0
        ? '已投入 <b>' + fmt(paid) + '</b> 点'
        : '尚未投入';

      const lockEl = document.getElementById('sm-cLock');
      lockEl.style.display = 'none';

      if (st.state === 'max') {
        buyBtn.textContent = '已满级';
        buyBtn.className = 'no';
        buyBtn.disabled = true;
        buyBtn.onclick = null;
        return;
      }
      if (st.state === 'level') {
        lockEl.style.display = '';
        lockEl.textContent = '需要鉴赏家 Lv' + st.gate + '（当前 Lv' + ECO.levelInfo().lv + '）';
      } else if (st.state === 'parent') {
        lockEl.style.display = '';
        lockEl.textContent = '需要「' + st.parent.name + '」达到 ' + st.need + ' 级（当前 ' + st.level + ' 级）';
      } else if (st.state === 'group') {
        lockEl.style.display = '';
        lockEl.textContent = '需要先开启品类「' + st.group.name + '」';
      } else if (st.state === 'points') {
        lockEl.style.display = '';
        lockEl.textContent = '鉴赏点不足，还差 ' + fmt(st.cost - ECO.state().talentPoints) + ' 点';
      }

      const can = st.state === 'ready';
      buyBtn.disabled = !can;
      buyBtn.className = can ? 'ok' : 'no';
      buyBtn.textContent = can ? '升级 · ' + fmt(st.cost) + ' 鉴赏点' : '条件未满足';
      buyBtn.onclick = can ? () => buy(n) : null;
    }

    function buy(n) {
      const result = ECO.buyTalent(n.id);
      if (!result.ok) {
        options.notify?.('暂时不能升级，请查看节点条件');
        render();
        return;
      }
      options.afterPurchase?.();
    }

    /* =====================================================================
     * 9. 控件
     * ===================================================================== */
    document.getElementById('sm-close').onclick = closeCard;

    document.getElementById('sm-zin').onclick = () => { view.k *= 1.3; apply(); };
    document.getElementById('sm-zout').onclick = () => { view.k /= 1.3; apply(); };
    document.getElementById('sm-zfit').onclick = () => { closeCard(); fit(); };



    function resize() {
      const { width, height } = root.getBoundingClientRect();
      if (!width || !height) return;
      const firstLayout = !vw;
      vw = width;
      vh = height;
      sky.setAttribute('viewBox', '0 0 ' + vw + ' ' + vh);
      if (firstLayout) fit();
      else apply();
    }

    function render() {
      if (root.hidden) return;
      drawLinks();
      drawNodes();
      if (SEL) renderCard();
      syncHud();
      apply();
    }
    function close() {
      root.hidden = true;
      ptrs.clear();
      dragStart = null;
      pinchStart = null;
      SEL = null;
      cardEl.classList.add('hide');
    }
    drawLabels();
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(resize).observe(root);
    else window.addEventListener('resize', resize);

    return { render, close, resize };
  }
})();
