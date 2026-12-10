/* 光盘绘制层：从 web-demo/src.html 抽出，改成走 pool 取数。
 *
 * 【为什么不放封面图】卡池 173,263 张，收藏页一屏 20 格、滚动几千格，
 *   逐个加载 Steam CDN 封面会同时打爆 CDN 与图片解码线程（实测 20,966 张会卡死）。
 *   所以卡片视觉由 canvas 现场画「光盘」，每张盘的材质由稀有度决定、细节由 appid 派生，
 *   同一张卡永远画出同一张盘（确定性随机），不依赖网络。
 *
 * 【贴图层】后续会换成统一的新光盘贴图，只走 SC.disc.setSkin() 一个入口：
 *     SC.disc.setSkin('img/disc/base.png');                                  // 单张，六档共用
 *     SC.disc.setSkin({ default:'img/disc/base.png', 5:'img/disc/ur.png' });  // 分档覆盖
 *   贴图就绪前、加载失败时都自动回落程序化绘制，弱网首屏不会出现空圆。
 *   贴图异步加载完后会 fire 一次 onSkinChange，UI 收到后重绘已有 canvas。
 *   贴图规格见 docs/光碟美术-v1.md（正对、正圆、盘占满画布、孔 = 盘径 × 0.125）。
 *
 * 【成本】小盘（R=34）≈ 3 次 arc + 2 个渐变；一屏 20 格 < 2ms。只画可见格。
 */
(function () {
  'use strict';

  const P = () => window.SC.pool;

  /* 材质：按稀有度下标 0..5（'?','N','R','SR','SSR','UR'）
   * t    档位值，用于查档位专属贴图
   * tint 只用「共用单图」时的稀有度染色（overlay），有档位专属图时不染色
   * screen 程序化路径里彩虹层的合成模式：深色盘用 screen，浅色盘用 overlay
   */
  const MEDIA = [
    { t: 0, inner: '#ded9c8', outer: '#85847a', iri: .16, hub: '#55544c', scratch: 1.00, txt: 'rgba(36,34,28,.74)', screen: false, tint: '#c9c2b0' },  // ?
    { t: 1, inner: '#3a3a44', outer: '#0b0b10', iri: .40, hub: '#15151a', scratch: .30, txt: 'rgba(255,255,255,.72)', screen: true,  tint: '#3b4553' },  // N
    { t: 2, inner: '#33333c', outer: '#07070b', iri: .62, hub: '#101014', scratch: .05, txt: 'rgba(255,255,255,.80)', screen: true,  tint: '#27506e' },  // R
    { t: 3, inner: '#f1f4f9', outer: '#98a1b0', iri: .26, hub: '#5b616e', scratch: .20, txt: 'rgba(28,32,40,.70)', screen: false, tint: '#cfe3f2' },      // SR
    { t: 4, inner: '#f2f6ff', outer: '#6d7fa0', iri: 1.00, hub: '#2c3648', scratch: .05, txt: 'rgba(18,26,38,.74)', screen: false, tint: '#a259f7' },      // SSR
    { t: 5, inner: '#ffeba6', outer: '#b8890c', iri: .30, hub: '#7d5f10', scratch: .10, txt: 'rgba(58,40,0,.80)', screen: false, tint: '#f0b429' },        // UR
  ];

  /* 每个游戏取「类型包」里最具体的一类作光盘角标；8 组色相沿用类型包配色。 */
  const TYPE_MARK = {
    t0:'放', t1:'经', t2:'城', t3:'农', t4:'工',
    t5:'塔', t6:'4', t7:'棋', t8:'即', t9:'鸽',
    t10:'2', t11:'3', t12:'银', t13:'射', t14:'弹',
    t15:'兵', t16:'斗', t17:'刷', t18:'潜', t19:'C',
    t20:'J', t21:'M', t22:'卡', t23:'谜', t24:'视',
    t25:'点', t26:'开', t27:'生', t28:'恐', t29:'星',
    t30:'幻', t31:'史', t32:'竞', t33:'体', t34:'音',
    t35:'合', t36:'对', t37:'聚', t38:'V', t39:'学',
  };
  const TYPE_HUE = {
    '建设经营': 120, '策略': 200, '动作': 350, '角色扮演': 272,
    '卡牌解谜叙事': 40, '题材世界': 300, '驾驶体育音乐': 178, '社交介质': 18,
  };
  const TYPE_META = Object.create(null);
  const TYPE_DATA = window.__TYPE_PACKS__;
  if (TYPE_DATA && TYPE_DATA.meta) {
    for (const m of TYPE_DATA.meta) TYPE_META[m.id] = m;
  }
  const GAME_TYPE_CACHE = Object.create(null);

  function typeBadgeInfo(id) {
    const m = TYPE_META[id];
    if (!m) return null;
    return {
      id: m.id,
      name: m.name,
      mark: TYPE_MARK[m.id] || m.name.charAt(0),
      hue: TYPE_HUE[m.group] === undefined ? 205 : TYPE_HUE[m.group],
    };
  }

  function primaryTypeBadge(i) {
    const key = String(i);
    if (Object.prototype.hasOwnProperty.call(GAME_TYPE_CACHE, key)) return GAME_TYPE_CACHE[key];
    let badge = null;
    const packs = window.SC && window.SC.packs;
    if (packs && typeof packs.typesOf === 'function') {
      const types = packs.typesOf(i);
      if (types && types.length) badge = typeBadgeInfo(types[0].id);
    }
    GAME_TYPE_CACHE[key] = badge;
    return badge;
  }

  /* 小型八角珐琅牌：同一套标记用于光盘和类型包。 */
  function drawTypeBadge(ctx, x, y, size, info) {
    if (!ctx || !info || size < 10) return;
    const r = size * 0.5;
    ctx.save();
    ctx.shadowColor = 'rgba(0,0,0,.58)';
    ctx.shadowBlur = size * 0.18;
    ctx.shadowOffsetY = size * 0.05;
    ctx.beginPath();
    for (let k = 0; k < 8; k++) {
      const a = -Math.PI / 2 + k * Math.PI / 4;
      const px = x + Math.cos(a) * r;
      const py = y + Math.sin(a) * r;
      if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fillStyle = 'hsl(' + info.hue + ',58%,22%)';
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.lineWidth = Math.max(0.8, size * 0.065);
    ctx.strokeStyle = 'hsl(' + info.hue + ',82%,76%)';
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x, y, size * 0.34, 0, Math.PI * 2);
    ctx.lineWidth = Math.max(0.55, size * 0.035);
    ctx.strokeStyle = 'hsla(' + info.hue + ',90%,82%,.42)';
    ctx.stroke();
    ctx.fillStyle = '#fff8e8';
    ctx.font = '800 ' + Math.max(6, size * 0.47) + 'px "Segoe UI","Microsoft YaHei","PingFang SC",sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(info.mark, x, y + size * 0.015, size * 0.70);
    ctx.restore();
  }

  /* ---------- 贴图层 ---------- */
  const SKIN = { src: null, imgs: {}, ready: false, cbs: [] };

  function fireSkin() {
    const cbs = SKIN.cbs; SKIN.cbs = [];
    for (const cb of cbs) { try { cb(SKIN.ready); } catch (e) { console.warn(e); } }
  }

  /* src 为字符串时六档共用；为对象时 key 'default' 兜底、'0'..'5' 分档覆盖 */
  function setSkin(src) {
    if (!src) { SKIN.src = null; SKIN.imgs = {}; SKIN.ready = false; fireSkin(); return; }
    const map = typeof src === 'string' ? { default: src } : src;
    const keys = Object.keys(map);
    SKIN.src = map; SKIN.imgs = {}; SKIN.ready = false;
    if (!keys.length) { fireSkin(); return; }
    let done = 0;
    const one = () => {
      done++;
      if (done < keys.length) return;
      SKIN.ready = Object.keys(SKIN.imgs).length > 0;
      if (!SKIN.ready) console.warn('[disc] 贴图全部加载失败，回落程序化绘制');
      fireSkin();
    };
    for (const k of keys) {
      const im = new Image();
      im.onload = () => { if (im.naturalWidth > 0) SKIN.imgs[k] = im; one(); };
      im.onerror = () => { console.warn('[disc] 贴图加载失败：' + map[k]); one(); };
      im.src = map[k];
    }
  }

  const onSkinChange = (cb) => { SKIN.cbs.push(cb); };
  const skinImg = (t) => SKIN.imgs[t] || SKIN.imgs.default || null;

  /* ---------- 程序化绘制 ---------- */
  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  function drawBackdrop(ctx, w, h, seed, rnd) {
    const hue = (seed * 37) % 360;
    const g = ctx.createLinearGradient(0, 0, w, h);
    g.addColorStop(0, 'hsl(' + hue + ',20%,9.5%)');
    g.addColorStop(.55, 'hsl(' + ((hue + 40) % 360) + ',16%,7%)');
    g.addColorStop(1, 'hsl(' + ((hue + 95) % 360) + ',14%,5%)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);

    for (let i = 0; i < 2; i++) {
      const gx = rnd() * w, gy = rnd() * h;
      const gr = Math.max(w, h) * (.42 + rnd() * .45);
      const rg = ctx.createRadialGradient(gx, gy, 0, gx, gy, gr);
      rg.addColorStop(0, 'hsla(' + ((hue + i * 128) % 360) + ',44%,48%,' + (.075 + rnd() * .07) + ')');
      rg.addColorStop(1, 'hsla(0,0%,0%,0)');
      ctx.fillStyle = rg; ctx.fillRect(0, 0, w, h);
    }
  }

  /* 盘面本体（程序化） */
  function drawProcBody(ctx, cx, cy, R, seed, rnd, media) {
    const rHub = R * .315;

    const base = ctx.createRadialGradient(cx, cy, rHub, cx, cy, R);
    base.addColorStop(0, media.inner);
    base.addColorStop(.55, media.outer);
    base.addColorStop(.93, media.outer);
    base.addColorStop(1, media.inner);
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2);
    ctx.fillStyle = base; ctx.fill();

    if (R >= 20) {
      const rot = rnd() * Math.PI * 2;
      const iri = ctx.createConicGradient(rot, cx, cy);
      const steps = R >= 60 ? 20 : 8;
      for (let i = 0; i <= steps; i++) {
        const hue = (i * (360 / steps) + seed * 7) % 360;
        iri.addColorStop(i / steps, 'hsla(' + hue + ',76%,58%,' + (.38 * media.iri) + ')');
      }
      ctx.save();
      ctx.globalCompositeOperation = media.screen ? 'screen' : 'overlay';
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2);
      ctx.fillStyle = iri; ctx.fill();
      ctx.restore();

      const step = (1.7 + rnd() * 1.4) * (R / 89);
      for (let r = rHub + step; r < R - .6; r += step) {
        ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(255,255,255,' + (.010 + rnd() * .016) + ')';
        ctx.lineWidth = .5; ctx.stroke();
      }

      const gl = ctx.createLinearGradient(cx - R, cy - R, cx + R, cy + R);
      gl.addColorStop(0, 'rgba(255,255,255,0)');
      gl.addColorStop(.42, 'rgba(255,255,255,.17)');
      gl.addColorStop(.52, 'rgba(255,255,255,.03)');
      gl.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.save();
      ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
      ctx.fillStyle = gl; ctx.fillRect(cx - R, cy - R, R * 2, R * 2);

      const nS = Math.round(rnd() * 30 * media.scratch);
      for (let i = 0; i < nS; i++) {
        const r0 = rHub + rnd() * (R - rHub) * .96;
        const a0 = rnd() * Math.PI * 2;
        const span = .18 + rnd() * .95;
        ctx.beginPath();
        ctx.arc(cx, cy, r0, a0, a0 + span);
        ctx.strokeStyle = 'rgba(255,255,255,' + (.05 + rnd() * .13) + ')';
        ctx.lineWidth = .4 + rnd() * 1.1;
        ctx.stroke();
      }
      ctx.restore();
    } else {
      /* 极小尺寸（列表缩略）：只留一段彩虹弧，省掉轨道与划痕 */
      ctx.beginPath();
      ctx.arc(cx, cy, R * .78, -.5, 1.4);
      ctx.strokeStyle = 'hsla(' + ((seed * 7) % 360) + ',70%,62%,.5)';
      ctx.lineWidth = Math.max(1.2, R * .2);
      ctx.stroke();
    }

    ctx.beginPath(); ctx.arc(cx, cy, R * .976, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255,255,255,.15)'; ctx.lineWidth = Math.max(1, R * .009); ctx.stroke();
  }

  /* 盘面本体（贴图）：圆裁切 + 档位专属图不染色 / 共用图按稀有度轻染 */
  function drawSkinBody(ctx, cx, cy, R, img, media) {
    const specific = !!SKIN.imgs[media.t];
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
    ctx.drawImage(img, cx - R, cy - R, R * 2, R * 2);
    if (!specific) {
      ctx.globalCompositeOperation = 'overlay';
      ctx.globalAlpha = media.t === 0 ? .18 : .42;
      ctx.fillStyle = media.tint;
      ctx.fillRect(cx - R, cy - R, R * 2, R * 2);
      ctx.globalAlpha = 1;
    }
    ctx.restore();

    /* 贴图边缘压一圈高光，和程序化路径视觉一致，也遮掉贴图的方角残留 */
    ctx.beginPath(); ctx.arc(cx, cy, R * .976, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255,255,255,.15)'; ctx.lineWidth = Math.max(1, R * .009); ctx.stroke();
  }

  /* 两路共用的收尾：轮毂 → 盘面名字 → 中心孔 → 外缘 */
  function finishDisc(ctx, cx, cy, R, name, media, showName) {
    const rHole = R * .128;
    const rHub = R * .315;

    ctx.beginPath(); ctx.arc(cx, cy, rHub, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(0,0,0,.16)'; ctx.fill();
    ctx.beginPath(); ctx.arc(cx, cy, rHub, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255,255,255,.22)'; ctx.lineWidth = 1; ctx.stroke();

    if (showName && name && R >= 50) {
      const bandY = cy + R * .48;
      const chordW = 2 * Math.sqrt(Math.max(0, R * R - (bandY - cy) * (bandY - cy))) * .84;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillStyle = media.txt;
      const F = (s) => '600 ' + s + 'px "Segoe UI","Microsoft YaHei",sans-serif';
      let fs = R * .129, label = name;
      while (fs > R * .085) {
        ctx.font = F(fs);
        if (ctx.measureText(label).width <= chordW) break;
        fs -= .5;
      }
      ctx.font = F(fs);
      if (ctx.measureText(label).width > chordW) {
        while (label.length > 3) {
          ctx.font = F(fs);
          if (ctx.measureText(label + '…').width <= chordW) break;
          label = label.slice(0, -1);
        }
        label += '…';
      }
      ctx.fillText(label, cx, bandY);
    }

    ctx.save();
    ctx.globalCompositeOperation = 'destination-out';
    ctx.beginPath(); ctx.arc(cx, cy, rHole, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
    ctx.beginPath(); ctx.arc(cx, cy, rHole, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(0,0,0,.35)'; ctx.lineWidth = 1.2; ctx.stroke();

    ctx.beginPath(); ctx.arc(cx, cy, R - .4, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(0,0,0,.28)'; ctx.lineWidth = 1.2; ctx.stroke();
  }

  function drawDiscAt(ctx, cx, cy, R, seed, name, media, rnd, showName, typeBadge) {
    const img = SKIN.ready ? skinImg(media.t) : null;
    if (img) drawSkinBody(ctx, cx, cy, R, img, media);
    else drawProcBody(ctx, cx, cy, R, seed, rnd, media);
    finishDisc(ctx, cx, cy, R, name, media, showName);
    if (typeBadge && R >= 22) {
      const size = Math.max(12, Math.min(24, R * 0.42));
      drawTypeBadge(ctx, cx + R * 0.70, cy - R * 0.70, size, typeBadge);
    }
  }

  function dpr() { return Math.min(2, window.devicePixelRatio || 1); }

  function nameOf(i) {
    const n = P().nameAt(i);
    return n == null ? ('App ' + P().appidAt(i)) : n;
  }

  /* 卡片图区（带背景） */
  function paintArt(cv, i, w, h, discR, showName, dx, dy) {
    const D = dpr();
    cv.width = w * D; cv.height = h * D;
    cv.style.width = w + 'px'; cv.style.height = h + 'px';
    const ctx = cv.getContext('2d');
    ctx.setTransform(D, 0, 0, D, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const seed = P().appidAt(i);
    const rnd = mulberry32(seed);
    drawBackdrop(ctx, w, h, seed, rnd);
    const typeBadge = primaryTypeBadge(i);
    cv.title = typeBadge ? typeBadge.name + ' 类型' : '';
    drawDiscAt(ctx, dx == null ? w / 2 : dx, dy == null ? h / 2 : dy,
      discR, seed, nameOf(i), MEDIA[P().rarityAt(i)], rnd, showName, typeBadge);
  }

  /* 独立光盘（揭示层 / 详情页主视觉用） */
  function paintSoloDisc(cv, i, R, showName) {
    const D = dpr();
    const S = R * 2 + 8;
    cv.width = S * D; cv.height = S * D;
    cv.style.width = S + 'px'; cv.style.height = S + 'px';
    const ctx = cv.getContext('2d');
    ctx.setTransform(D, 0, 0, D, 0, 0);
    ctx.clearRect(0, 0, S, S);
    const seed = P().appidAt(i);
    const typeBadge = primaryTypeBadge(i);
    cv.title = typeBadge ? typeBadge.name + ' 类型' : '';
    drawDiscAt(ctx, S / 2, S / 2, R, seed, nameOf(i), MEDIA[P().rarityAt(i)], mulberry32(seed), showName, typeBadge);
  }

  window.SC = window.SC || {};
  window.SC.disc = {
    MEDIA, drawDiscAt, drawBackdrop, paintArt, paintSoloDisc, nameOf,
    typeBadgeInfo, primaryTypeBadge, drawTypeBadge,
    setSkin, onSkinChange, skinReady: () => SKIN.ready,
  };
})();
