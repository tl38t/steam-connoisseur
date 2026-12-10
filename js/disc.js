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
    { t: 0, inner: '#d4d7da', outer: '#737a81', iri: .16, hub: '#555b61', scratch: 1.00, txt: 'rgba(28,30,34,.74)', screen: false, tint: '#989ea4' },  // ? gray
    { t: 1, inner: '#f4f6f8', outer: '#b8c1ca', iri: .24, hub: '#7a838d', scratch: .30, txt: 'rgba(40,44,50,.72)', screen: false, tint: '#eff2f5' },  // N white
    { t: 2, inner: '#dff7e4', outer: '#32854a', iri: .62, hub: '#1a4e2b', scratch: .05, txt: 'rgba(255,255,255,.80)', screen: true, tint: '#40c963' },  // R green
    { t: 3, inner: '#e4f1ff', outer: '#347cc6', iri: .42, hub: '#1b4e87', scratch: .20, txt: 'rgba(18,31,47,.72)', screen: false, tint: '#4a98f0' },  // SR blue
    { t: 4, inner: '#f1e4ff', outer: '#7541a1', iri: .85, hub: '#48225f', scratch: .05, txt: 'rgba(25,17,35,.72)', screen: false, tint: '#ab62e8' },  // SSR purple
    { t: 5, inner: '#fff0ff', outer: '#74608d', iri: 1.25, hub: '#4d3d63', scratch: .10, txt: 'rgba(40,23,50,.76)', screen: true, tint: '#d27ae8' },  // UR rainbow
  ];

  /* 每个游戏取「类型包」里最具体的一类作光盘角标；8 组色相沿用类型包配色。 */
  /* 小号线稿图标（24×24 坐标），每个类型包有自己的图形，不在角标里写字。 */
  const TYPE_ICON_DATA = {
    t0: ['M12 4a8 8 0 1 0 .01 0', 'M12 7v5l3 2', 'M9 2h6', 'M12 2v2'],
    t1: ['M4 20V10h16v10', 'M3 10l2-6h14l2 6z', 'M6 10v3', 'M12 10v3', 'M18 10v3', 'M9 20v-5h4v5'],
    t2: ['M3 20V9h6v11', 'M9 20V4h7v16', 'M16 20v-8h5v8', 'M5 12h2', 'M12 8h2', 'M12 12h2', 'M12 16h2'],
    t3: ['M12 21V11', 'M12 14C9 8 5 8 4 10c1 4 4 6 8 4', 'M12 11c3-6 7-6 8-4-1 4-4 6-8 4', 'M6 21h12'],
    t4: ['M12 5v3', 'M12 16v3', 'M5 12h3', 'M16 12h3', 'M7 7l2 2', 'M15 15l2 2', 'M17 7l-2 2', 'M9 15l-2 2', 'M12 9a3 3 0 1 0 .01 0'],
    t5: ['M5 21V8h14v13', 'M3 8V4h4v4', 'M10 8V4h4v4', 'M17 8V4h4v4', 'M10 21v-6h4v6'],
    t6: ['M12 3a9 9 0 1 0 .01 0', 'M3 12h18', 'M12 3c-3 3-3 15 0 18', 'M12 3c3 3 3 15 0 18', 'M5 7h14', 'M5 17h14'],
    t7: ['M12 4a3 3 0 1 0 .01 0', 'M9 10h6l2 7H7z', 'M5 20h14', 'M8 17h8v3H8z'],
    t8: ['M5 21V4', 'M6 5h12l-4 4 4 4H6', 'M8 18h2', 'M14 18h2', 'M6 21h14'],
    t9: ['M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z', 'M8 8h.1', 'M16 8h.1', 'M12 12h.1', 'M8 16h.1', 'M16 16h.1'],
    t10: ['M3 20h18', 'M5 16h8', 'M9 9a2 2 0 1 0 .01 0', 'M9 11v4l4 1', 'M9 12l-3 2', 'M13 16l2 3'],
    t11: ['M12 3l8 4.5v9L12 21l-8-4.5v-9z', 'M4 7.5l8 4.5 8-4.5', 'M12 12v9', 'M12 3v9'],
    t12: ['M4 21V11a8 8 0 0 1 16 0v10', 'M8 21V12a4 4 0 0 1 8 0v9', 'M3 21h18', 'M12 15v2'],
    t13: ['M12 3a9 9 0 1 0 .01 0', 'M12 7v10', 'M7 12h10', 'M12 10a2 2 0 1 0 .01 0'],
    t14: ['M12 3l7 15-7-3-7 3z', 'M12 3v12', 'M9 21v-2', 'M15 21v-2', 'M12 1v-2'],
    t15: ['M8 8a3 3 0 1 0 .01 0', 'M4 20c0-4 2-6 6-6s6 2 6 6', 'M18 8v6', 'M15 11h6', 'M18 9a2 2 0 1 0 .01 0'],
    t16: ['M4 13l4-5 3 1 2-2 3 2 3-1 2 3-3 5H9z', 'M4 13l-1 3 5 4 3-2', 'M8 10l3 3', 'M12 9l3 3', 'M16 10l2 2'],
    t17: ['M5 19L19 5', 'M15 4l5 5', 'M12 7l5 5', 'M4 20l4-1-3-3z', 'M14 6l4 4'],
    t18: ['M3 12s3-6 9-6 9 6 9 6-3 6-9 6-9-6-9-6z', 'M12 9a3 3 0 1 0 .01 0', 'M5 19L19 5'],
    t19: ['M12 6v14', 'M12 7c-3-2-6-2-9-1v12c3-1 6-1 9 2', 'M12 7c3-2 6-2 9-1v12c-3-1-6-1-9 2', 'M17 10l2 1-1 2h-2l-1-2z'],
    t20: ['M3 8h18', 'M5 8V5h14v3', 'M7 8v12', 'M17 8v12', 'M4 20h16', 'M2 5h20', 'M5 3h14'],
    t21: ['M7 10a2.5 2.5 0 1 0 .01 0', 'M17 10a2.5 2.5 0 1 0 .01 0', 'M12 7a2.5 2.5 0 1 0 .01 0', 'M2 20c0-4 2-6 5-6', 'M22 20c0-4-2-6-5-6', 'M7 20c0-4 2-7 5-7s5 3 5 7'],
    t22: ['M7 4h11a2 2 0 0 1 2 2v14H9a2 2 0 0 1-2-2z', 'M7 7H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h4', 'M12 9l2 2-2 2-2-2z'],
    t23: ['M4 4h6v5a2 2 0 1 1-4 0', 'M14 4h6v6h-4a2 2 0 1 0 0 4h4v6h-6v-4a2 2 0 1 0-4 0v4H4v-6', 'M4 4h6'],
    t24: ['M4 5h16v11H9l-5 4z', 'M8 9h8', 'M8 12h5'],
    t25: ['M5 3l13 11-6 1-3 6z', 'M12 18l3 3', 'M18 4v3', 'M17 5h3'],
    t26: ['M12 3l2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5z', 'M12 8v8', 'M8 12h8'],
    t27: ['M12 21V13', 'M8 16l4-10 4 10', 'M7 21h10', 'M5 18h14'],
    t28: ['M5 20V9a7 7 0 0 1 14 0v11l-3-2-2 2-2-2-2 2-2-2z', 'M9 10h.1', 'M15 10h.1', 'M9 15c2 1 4 1 6 0'],
    t29: ['M3 14a9 4 0 1 0 18 0a9 4 0 1 0-18 0', 'M12 5a5 5 0 1 0 .01 0', 'M4 10c4 4 12 4 16 0'],
    t30: ['M6 18L17 7', 'M14 5l5 5', 'M4 20l4-1-3-3z', 'M6 5v4', 'M4 7h4', 'M19 15v4', 'M17 17h4'],
    t31: ['M4 20h16', 'M6 20V8', 'M10 20V8', 'M14 20V8', 'M18 20V8', 'M5 8h14', 'M4 5h16l-2-2H6z', 'M5 22h14'],
    t32: ['M4 15l2-5h12l2 5v4H4z', 'M6 15h12', 'M7 19a2 2 0 1 0 .01 0', 'M17 19a2 2 0 1 0 .01 0', 'M8 10l1-3h6l1 3'],
    t33: ['M12 3l6 3v7c0 4-3 6-6 8-3-2-6-4-6-8V6z', 'M6 10h12', 'M8 7l3 3-3 3', 'M16 7l-3 3 3 3'],
    t34: ['M14 4v11', 'M14 7l6-2v10', 'M14 15a3 2 0 1 0 .01 0', 'M20 15a3 2 0 1 0 .01 0', 'M4 10c2 1 2 3 0 4', 'M2 8c4 2 4 6 0 8'],
    t35: ['M7 9a2.5 2.5 0 1 0 .01 0', 'M17 9a2.5 2.5 0 1 0 .01 0', 'M3 20c0-4 2-6 5-6', 'M21 20c0-4-2-6-5-6', 'M9 17h6', 'M12 14v6'],
    t36: ['M5 4l14 16', 'M19 4L5 20', 'M3 4h4v4', 'M17 4h4v4', 'M3 20h4v-4', 'M17 20h4v-4'],
    t37: ['M4 10l8-5 8 5-2 9H6z', 'M8 11a1.5 1.5 0 1 0 .01 0', 'M16 11a1.5 1.5 0 1 0 .01 0', 'M9 16h6', 'M3 3v3', 'M2 4.5h3', 'M21 3v3', 'M20 4.5h3'],
    t38: ['M3 8h18v9H3z', 'M3 10L1 8', 'M21 10l2-2', 'M7 12a2.5 2.5 0 1 0 .01 0', 'M17 12a2.5 2.5 0 1 0 .01 0', 'M9.5 15h5'],
    t39: ['M12 6v14', 'M12 7c-3-2-6-2-9-1v12c3-1 6-1 9 2', 'M12 7c3-2 6-2 9-1v12c-3-1-6-1-9 2', 'M5 10h4', 'M15 10h4', 'M15 4l2-2 2 2-2 2z'],
  };
  // 实心图案使用 24×24 坐标，孔和留白用 evenodd 填充。
  const TYPE_SILHOUETTES = {
    t0: 'M4 2h16v3h-2c0 3-2 5-4 7 2 2 4 4 4 7h2v3H4v-3h2c0-3 2-5 4-7-2-2-4-4-4-7H4z M8.5 5c.3 2 1.9 3.9 3.5 5.2 1.6-1.3 3.2-3.2 3.5-5.2z M8.7 19h6.6L12 15.5z', // 沙漏
    t1: 'M5 3h14l4 6c0 2-1 3.5-3 3.5-1.2 0-2.3-.6-3-1.5-.8 1-1.7 1.5-3 1.5-1 0-1.7-.4-2-1-.6.6-1.3 1-2.5 1-1.2 0-2.1-.6-2.7-1.5-.7.9-1.7 1.5-2.9 1.5C2 12.5 1 11 1 9z M3 14q2 .6 4-.5 2 1.3 5 0 2 1.3 5 0 2 1.2 4 .4V22h-7.5v-6h-4v6H3z',
    t2: 'M1 22V12l6-3v13z M9 22V6l4.5-4L18 6v16z M20 22V10l3 2v10z',
    t3: 'M11 22v-6C5 16 2 12 2 7c5 0 9 2 10 6C13 7 17 3 22 3c0 7-2 12-8 13v6z', // 幼苗
    t4: 'M9 1h6l1 3 2 .8 3-.8 2.5 4.5-2 2.4v2.2l2 2.4L21 20l-3-.8-2 .8-1 3H9l-1-3-2-.8-3 .8L.5 15.5l2-2.4v-2.2l-2-2.4L3 4l3 .8L8 4z M12 7.8a4.2 4.2 0 1 0 0 8.4 4.2 4.2 0 1 0 0-8.4z', // 机械齿轮
    t5: 'M3 3h4v4h3V3h4v4h3V3h4v8l-2.5 2 1.2 6.2L22 21v2h-8v-5.5a2 2 0 0 0-4 0V23H2v-2l2.3-1.8L5.5 13 3 11z',
    t6: 'M12 1l5 2.9v5.7L12 12 7 9.6V3.9z M6 10.5l5 2.9v5.7L6 22l-5-2.9v-5.7z M18 10.5l5 2.9v5.7L18 22l-5-2.9v-5.7z', // 六角地图
    t7: 'M4 22v-2h16v2z M6 18h13c2-5 .5-10-2.4-13.4L12 1v3L5 9q-3 3-.5 4.3l4-.9 2-2c-.2 3.1-2.8 3.7-4.5 7.6z',
    t8: 'M1 6h5V2l6 6-6 6v-4H1z M12 14h5v-4l6 6-6 6v-4h-5z M2 16h6v4H2z', // 推进箭头
    t9: 'M5 2h14q3 0 3 3v14q0 3-3 3H5q-3 0-3-3V5q0-3 3-3z M7 5a2 2 0 1 0 0 4 2 2 0 1 0 0-4z M12 10a2 2 0 1 0 0 4 2 2 0 1 0 0-4z M17 15a2 2 0 1 0 0 4 2 2 0 1 0 0-4z', // 骰子
    t10: 'M1 18h7v4H1z M16 10h7v4h-7z M8 13l5-8-3-1 7-3-1 7-2-1-4 7z', // 跳台
    t11: 'M2 7l10-5 10 5-10 5z M2 9l9 4.5V22l-9-5z M13 13.5L22 9v8l-9 5z', // 立体浮台
    t12: 'M1 2h10v7H7v3h9v-3h-3V2h10v7h-4v7h-8v6H1v-8h3V9H1z', // 连通房间
    t13: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18z M12 5.6a6.4 6.4 0 1 1 0 12.8 6.4 6.4 0 1 1 0-12.8z M10.8 0h2.4v4.5h-2.4z M10.8 19.5h2.4V24h-2.4z M0 10.8h4.5v2.4H0z M19.5 10.8H24v2.4h-4.5z',
    t14: 'M12 1l4 8 6 5v6l-7-4h-6l-7 4v-6l6-5z M12 7l-2 4h4z M10 18h4l-2 5z', // 街机飞船
    t15: 'M7.5 3a4.6 4.6 0 1 0 0 9.2 4.6 4.6 0 0 0 0-9.2z M0.8 21v-2.2c.6-4 4-5.5 6.7-5.5s6.2 1.5 6.8 5.5V21z M16 4h7v7h-2.6V6.7H16z M16 19v-2.7h4.4V12H23v7z',
    t16: 'M7 3h10c3 0 5 2 5 5v4c0 2-1 4-4 5v1H7v-3l-4-2c-3-2-2-6 1-6h2z M7 20h11v3H7z', // 拳套
    t17: 'M20 2h3v3L11 17l-3-3z M5 13l7 7-2 2-2-2-4 4-3-3 4-4-2-2z', // 长剑
    t18: 'M2 12c2.7-4.6 6.5-7 10-7 2.4 0 4.6 1 6.3 2.3L15 10.5A3.5 3.5 0 0 0 9 13l-3.1 3.2A17 17 0 0 1 2 12z M8 18l2.8-2.9a3.5 3.5 0 0 0 4.6-4.3l4-4L22 12c-2.6 4.4-6.6 7-10 7-1.5 0-2.8-.3-4-1z M2 20L20 2l2 2L4 22z', // 遮目潜行
    t19: 'M4 3h14q3 0 3 3v2h-4v11q0 3-3 3H4q-2 0-2-2v-3h4V6q0-2-2-3z M9 8h5v2H9z M9 12h5v2H9z M5 19v1h8q1 0 1-1z', // 角色卷轴
    t20: 'M12 1l7 7-7 15L5 8z M12 5l-3 4 3 8 3-8z M2 3h2v2H2z M20 17h2v2h-2z', // 英雄水晶
    t21: 'M6 2h12v12l-6 3-6-3z M2 7h2v7l4 3-6 3z M20 7h2v13l-6-3 4-3z M12 5l-1.4 2.8L8 8l2.1 1.9-.5 3 2.4-1.5 2.4 1.5-.5-3L16 8l-2.6-.2z', // 公会旗
    t22: 'M1 7l3-2v14l-3-2z M6 4l3-1v18l-3-1z M11 2h11v20H11z M16.5 7l-3.3 5 3.3 5 3.3-5z', // 扇形卡组
    t23: 'M4 4H9a3 3 0 1 1 6 0h5v5a3 3 0 0 0 0 6v5h-5a3 3 0 0 1-6 0H4v-5a3 3 0 0 0 0-6z',
    t24: 'M2 3c4 0 7 .5 9 2v16c-2-1.7-5-2-9-2z M13 5c2-1.5 5-2 9-2v16c-4 0-7 .3-9 2z M5 8h4v2H5z M5 12h4v2H5z M15 8h4v2h-4z M15 12h4v2h-4z', // 对白书页
    t25: 'M5 3l15 10-7 1 2 6-3 2-3-6-4 5z M19 2h2v5h-2z M20 7h4v2h-4z', // 点击鼠标
    t26: 'M1 21L8 8l4 6 4-11 7 18z M12.9 14l3.2-4.9 2.7 4.9z', // 旷野山峰
    t27: 'M11 1c3 5-1 7 3 9 1-2 2-4 2-6 4 4 5 8 3 11-1.8 3-4 4-7 4s-5-1-7-4c-2-4 0-7 3-10 0 3 0 4 1 5 2-3 3-5 2-9z M3 21h18v2H3z', // 营火
    t28: 'M3 22V11a9 9 0 1 1 18 0v11l-3-3-3 3-3-3-3 3-3-3z M8 9a1.8 1.8 0 1 0 0 3.6A1.8 1.8 0 1 0 8 9z M16 9a1.8 1.8 0 1 0 0 3.6A1.8 1.8 0 1 0 16 9z M12 13a2 2 0 1 0 0 4 2 2 0 1 0 0-4z', // 幽灵
    t29: 'M5 10a7 7 0 0 1 12-5c-3 0-8 2-12 5z M8 17c4-1 9-4 11-6a7 7 0 0 1-11 6z M2 14C5 9 19 3 22 6c2 2 0 5-4 8-4 3-14 7-16 4-1-1-1-2 0-4z M5 15c-1 1-1 2 1 1 5-1 11-4 13-7 2-2-4 0-8 2z', // 环形行星
    t30: 'M4 17l5-1 3-14 7 7h-5l3 7 4 1 2 3q-11 4-22 0z M9 16h8l.8 1.8H8.5z', // 魔法帽
    t31: 'M1 7l11-6 11 6v2H1z M2 20h20v3H2z M4 11h3v7H4z M10.5 11h3v7h-3z M17 11h3v7h-3z', // 历史神庙
    t32: 'M3.2 2H5.6L3 23H.6z M7 4c5-3 10 3 16 0l-2 12c-5 3-10-3-16 0z M11 4.5l-1 5c2 .1 3.4.7 5.3 1.3l-.8 4.4c1.7.4 3.5.7 5.1 0l.9-4.7c-1.6.7-3.1.6-5.2.3l.8-4.7c-1.5-.4-3.2-1-5.1-1.6z',
    t33: 'M6 2h12v2h5v4c0 3-2 5-6 5-1 2-2 3-4 4v2l4 1v3H7v-3l4-1v-2c-2-1-3-2-4-4-4 0-6-2-6-5V4h5z M3 6v2q0 2 3.5 2.5L6 6z M18 6l-.5 4.5Q21 10 21 8V6z', // 体育奖杯
    t34: 'M9 3l13-2v15c0 2.4-2 4-4.5 4-2 0-3.5-1-3.5-2.7 0-2.1 2-4 5-4V7l-7 1v11c0 2.4-2 4-4.5 4-2 0-3.5-1-3.5-2.7 0-2.1 2-4 5-4z', // 节奏音符
    t35: 'M5.5 3a3.5 3.5 0 1 0 0 7 3.5 3.5 0 1 0 0-7z M18.5 3a3.5 3.5 0 1 0 0 7 3.5 3.5 0 1 0 0-7z M1 21v-4c0-3 2-5 4.5-5 2.4 0 3.4 1.2 4.5 3l2 2 2-2c1.1-1.8 2.1-3 4.5-3C21 12 23 14 23 17v4h-6v-3l-5 4-5-4v3z', // 双人协作
    t36: 'M1 5h6V2l5 5-5 5V9H1z M23 15h-6v-3l-5 5 5 5v-3h6z M13 2h3l-2.5 5H17l-7 7 2-6H9z', // 交锋闪电
    t37: 'M6 2a5 5 0 0 1 5 5c0 3-2 5-4 6l1 2H4l1-2c-2-1-4-3-4-6a5 5 0 0 1 5-5z M18 3a5 5 0 0 1 5 5c0 3-2 5-4 6l1 2h-4l1-2c-2-1-4-3-4-6a5 5 0 0 1 5-5z M5 16h2l5 5 5-4h2v2l-7 5-7-6z', // 聚会气球
    t38: 'M2 6h20v3h2v7h-3v2h-6l-3-3-3 3H3v-2H0V9h2z M7 9a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5z M17 9a2.5 2.5 0 1 0 0 5 2.5 2.5 0 1 0 0-5z', // 头显
    t39: 'M0 8l12-6 12 6-12 5z M5 12l7 3 7-3v5q-7 6-14 0z M21 10h2v9h-2z', // 毕业帽
  };
  // 通用包沿用盒盖印刷路径，不占游戏类型角标。
  const PACK_SILHOUETTES = {
    standard: 'M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20z M12 6a6 6 0 1 0 0 12 6 6 0 1 0 0-12z M12 9.7a2.3 2.3 0 1 0 0 4.6 2.3 2.3 0 1 0 0-4.6z',
    bulk: 'M14.5 2a7.5 7.5 0 0 1 2.7 14.5A9.5 9.5 0 0 0 7.5 6.7 7.5 7.5 0 0 1 14.5 2z M8.7 7.5a7.3 7.3 0 1 0 0 14.6 7.3 7.3 0 1 0 0-14.6z M8.7 12.4a2.4 2.4 0 1 0 0 4.8 2.4 2.4 0 1 0 0-4.8z',
    bulk20: 'M16 1a7 7 0 0 1 3.8 12.9 9.6 9.6 0 0 0-9.7-9.7A7 7 0 0 1 16 1z M11.4 5.7a7.5 7.5 0 0 1 6.4 11.4 9.6 9.6 0 0 0-10-8.5A7.5 7.5 0 0 1 11.4 5.7z M8 10a6.5 6.5 0 1 0 0 13 6.5 6.5 0 1 0 0-13z M8 14.4a2.1 2.1 0 1 0 0 4.2 2.1 2.1 0 1 0 0-4.2z',
    legend: 'M2 5l5 4 5-7 5 7 5-4-2 12H4z M4 19h16v3H4z',
    newcard: 'M12 2a10 10 0 1 0 0 20 10 10 0 1 0 0-20z M10.5 6.5v4h-4v3h4v4h3v-4h4v-3h-4v-4z',
    super: 'M14 1L3 14h7l-1 9 12-14h-8z',
    r: 'M12 2l2.8 6 6.7.9-4.8 4.7 1.1 6.6L12 17.1l-5.8 3.1 1.1-6.6-4.8-4.7L9.2 8z',
    sr: 'M12 1l2.6 6.1 6.4.9-4.6 4.5 1 6.4-5.4-3.1-5.4 3.1 1-6.4L3 8l6.4-.9z M1 16l2 2 2-2-2-2z M19 16l2 2 2-2-2-2z M10 21l2 2 2-2-2-2z',
    rare: 'M5 3h14l4 6-11 13L1 9z M6.5 6L4.6 9l4.1 6L7.4 9z M10 9l2 8 2-8z M17.5 6L16.6 9l-1.3 6 4.1-6z',
    cn: 'M4 2h2v20H4z M8 3q5-2 7 0 3 2 7 0v12q-4 2-7 0-2-2-7 0z M12 5l-.7 1.8-1.9.2 1.5 1.2-.4 1.8 1.5-1 1.5 1-.4-1.8 1.5-1.2-1.9-.2z',
    cjk: 'M2 4h20v13H12l-5 5v-5H2z M5 8h14v2H5z M5 12h9v2H5z',
  };
  const TYPE_SILHOUETTE_CACHE = Object.create(null);
  const TYPE_ICON_CACHE = Object.create(null);

  function drawTypeSilhouette(ctx, id, x, y, width, height) {
    const outline = TYPE_SILHOUETTES[id] || PACK_SILHOUETTES[id];
    if (!outline || typeof Path2D === 'undefined') return;
    const path = TYPE_SILHOUETTE_CACHE[id] ||= new Path2D(outline);
    ctx.save();
    ctx.translate(x - width / 2, y - height / 2);
    ctx.scale(width / 24, height / 24);
    ctx.fillStyle = '#fff0d4';
    ctx.fill(path, 'evenodd');
    ctx.restore();
  }

  function drawTypeIcon(ctx, x, y, size, typeId) {
    const data = TYPE_ICON_DATA[typeId];
    if (!data || typeof Path2D === 'undefined') return;
    let paths = TYPE_ICON_CACHE[typeId];
    if (!paths) {
      try {
        paths = TYPE_ICON_CACHE[typeId] = data.map((d) => new Path2D(d));
      } catch (e) {
        TYPE_ICON_CACHE[typeId] = [];
        return;
      }
    }
    if (!paths.length) return;
    const iconSize = size * 0.60;
    ctx.save();
    ctx.translate(x - iconSize / 2, y - iconSize / 2);
    ctx.scale(iconSize / 24, iconSize / 24);
    ctx.lineWidth = 2.2;
    ctx.strokeStyle = '#fff8e8';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const path of paths) ctx.stroke(path);
    ctx.restore();
  }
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
      solid: Boolean(TYPE_SILHOUETTES[id]) && typeof Path2D !== 'undefined',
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
      const a = (info.solid ? Math.PI / 8 : -Math.PI / 2) + k * Math.PI / 4;
      const px = x + Math.cos(a) * r;
      const py = y + Math.sin(a) * r;
      if (k === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fillStyle = 'hsl(' + info.hue + (info.solid ? ',36%,23%)' : ',58%,22%)');
    ctx.fill();
    ctx.shadowColor = 'transparent';
    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.lineWidth = Math.max(0.8, size * 0.065);
    ctx.strokeStyle = info.solid ? '#e8d9bd' : 'hsl(' + info.hue + ',82%,76%)';
    ctx.stroke();
    if (info.solid) {
      drawTypeSilhouette(ctx, info.id, x, y, size * .62, size * .62);
    } else {
      ctx.beginPath();
      ctx.arc(x, y, size * 0.34, 0, Math.PI * 2);
      ctx.lineWidth = Math.max(0.55, size * 0.035);
      ctx.strokeStyle = 'hsla(' + info.hue + ',90%,82%,.42)';
      ctx.stroke();
      drawTypeIcon(ctx, x, y, size, info.id);
    }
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

  /* 盘面本体（贴图）：保持云纹和高光，只把档位专属盘图映射到统一色相。 */
  const SKIN_FILTERS = {
    0: 'grayscale(1) contrast(1.06)',
    2: 'hue-rotate(260deg) saturate(1.12)',
    3: 'hue-rotate(295deg) saturate(1.12)',
    4: 'hue-rotate(235deg) saturate(1.14)',
  };

  function drawSkinBody(ctx, cx, cy, R, img, media) {
    const specific = !!SKIN.imgs[media.t];
    ctx.save();
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, Math.PI * 2); ctx.clip();
    const filter = specific ? SKIN_FILTERS[media.t] : null;
    if (filter && 'filter' in ctx) ctx.filter = filter;
    ctx.drawImage(img, cx - R, cy - R, R * 2, R * 2);
    if (filter && 'filter' in ctx) ctx.filter = 'none';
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
    typeBadgeInfo, primaryTypeBadge, drawTypeBadge, drawTypeSilhouette,
    typeSilhouettePath: (id) => TYPE_SILHOUETTES[id] || PACK_SILHOUETTES[id] || null,
    hasPackSilhouette: (id) => typeof Path2D !== 'undefined' && Boolean(PACK_SILHOUETTES[id]),
    setSkin, onSkinChange, skinReady: () => SKIN.ready,
  };
})();
