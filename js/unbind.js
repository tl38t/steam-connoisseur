/* 解捆动画（生产模块）
 * 触发：ui.js 的 openOnce() 在 ECO.openBatch() 落库完成后调用 SC.unbind.play(pack, result)。
 * 职责：只做回放与交互，不碰存档、不碰币、不碰收藏 —— 事务在调用前已经结束。
 * 复用：包面走 SC.ui.paintPackBag(…, 275) 染紫；光盘走 SC.disc.paintSoloDisc，
 *       不用 demo 里那份自绘近似代码。多包连点走队列，一包播完再播下一包。
 */
(function(){
  "use strict";

  var SC = window.SC = window.SC || {};
  if (SC.unbind) return;

  /* ---------- 常量 ---------- */
  var HOLD = 800;          // 每张停留；点一下立刻走
  var STG = 80;            // 清单每行间隔
  var MASTER = 0.28;       // 合成音总音量，比游戏其它提示音低一档
  var HUE = 275;           // 紫色封套（用户拍板）
  var THRESHOLD = 96, MAX_LIFT = 132;
  var DISC_R = 75, DISC_S = DISC_R * 2 + 8;
  var sleep = function(ms){ return new Promise(function(r){ setTimeout(r, ms); }); };
  var fmtY = function(cents){ return "¥" + ((cents || 0) / 100).toFixed(2); };
  var byId = function(id){ return document.getElementById(id); };
  /* 实付价走 priceOf（含议价折扣）；用局部别名，避免和 UI 的 CNStr 混。 */
  var paidOf = function(p){ return p && SC.packs && SC.packs.priceOf ? SC.packs.priceOf(p) : (p ? p.price : 0); };

  /* ---------- 样式：全部收在 #ub-root 下，不污染游戏原有 CSS ---------- */
  var CSS = [
    '#ub-root{position:absolute;inset:0;z-index:100;opacity:0;pointer-events:none;',
      'transition:opacity .18s;touch-action:none;user-select:none;-webkit-user-select:none}',
    '#ub-root.on{opacity:1;pointer-events:auto}',
    '#ub-root *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}',
    '#ub-root .ub-scrim{position:absolute;inset:0;z-index:1;background:rgba(4,7,11,.72);opacity:0;transition:opacity .3s}',
    '#ub-root.dark .ub-scrim{opacity:1}',
    '#ub-root .ub-stage{position:absolute;inset:0;z-index:2}',

    '#ub-root .ub-shadow{position:absolute;left:195px;top:478px;width:158px;height:26px;margin-left:-79px;z-index:4;',
      'background:radial-gradient(ellipse at 50% 50%,rgba(0,0,0,.62),rgba(0,0,0,.26) 54%,rgba(0,0,0,0) 78%);',
      'opacity:0;transition:opacity .24s}',
    '#ub-root .ub-shadow.on{opacity:1}',

    '#ub-root .ub-tray{display:none}',

    '#ub-root .ub-bundle{position:absolute;left:107px;top:272px;width:176px;height:248px;z-index:6;',
      'transition:transform .32s cubic-bezier(.2,.9,.3,1),opacity .24s ease;transform-origin:50% 60%}',
    '#ub-root .ub-pd{position:absolute;left:50%;top:50%;margin:-79px 0 0 -79px;',
      'transition:transform .3s cubic-bezier(.18,.9,.28,1),opacity .3s ease;will-change:transform}',
    '#ub-root .ub-bundle.drawing .ub-pd{opacity:.14}',
    '#ub-root .ub-bundle.drawing .ub-pd.lift{opacity:1}',
    '#ub-root .ub-nameplate{position:absolute;left:50%;top:526px;width:280px;max-width:calc(100vw - 32px);min-height:48px;max-height:56px;',
      'padding:7px 12px;z-index:11;display:flex;align-items:center;justify-content:center;text-align:center;',
      'border:1px solid rgba(211,178,245,.42);border-radius:7px;',
      'background:linear-gradient(180deg,rgba(29,25,43,.97),rgba(12,12,20,.97));',
      'box-shadow:0 8px 22px rgba(0,0,0,.48),0 0 20px rgba(143,90,206,.16);',
      'opacity:0;transform:translate(-50%,7px);transition:opacity .18s,transform .18s;pointer-events:none}',
    '#ub-root .ub-nameplate.on{opacity:1;transform:translate(-50%,0)}',
    '#ub-root .ub-nameplate span{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;',
      'color:#fff;font:700 15px/1.3 "Segoe UI","Microsoft YaHei",sans-serif;letter-spacing:.01em;',
      'text-shadow:0 1px 2px rgba(0,0,0,.7);overflow-wrap:anywhere}',
    '#ub-root .ub-reveal-badges{position:absolute;left:108px;top:290px;z-index:19;display:flex;flex-direction:column;',
      'align-items:flex-start;gap:0;pointer-events:none;opacity:0;transform:translate(-4px,6px) rotate(-8deg);',
      'transition:opacity .18s,transform .18s}',
    '#ub-root .ub-reveal-badges.on{opacity:1;transform:translate(0,0) rotate(-8deg)}',
    '#ub-root .ub-new{display:none;align-items:center;padding:3px 7px 2px;border:1px solid #a4d007;border-radius:4px;',
      'background:rgba(13,19,13,.88);color:#a4d007;font:900 10px/1 "Segoe UI",Arial,sans-serif;letter-spacing:.08em;',
      'font-style:italic;text-shadow:0 0 8px rgba(164,208,7,.6);box-shadow:0 0 8px rgba(164,208,7,.28)}',
    '#ub-root .ub-new.on{display:inline-flex}',
    '#ub-root .ub-rarity{position:relative;margin:1px 0 0 -2px;padding:0 2px;color:#c08bff;',
      'font:italic 900 27px/.95 Georgia,"Times New Roman",serif;letter-spacing:-1.4px;',
      'text-shadow:0 0 8px currentColor,0 1px 0 rgba(0,0,0,.65);-webkit-text-stroke:.35px rgba(255,255,255,.42)}',
    '#ub-root .ub-rarity:after{content:"";position:absolute;left:4px;right:2px;bottom:-5px;height:1px;',
      'background:linear-gradient(90deg,transparent,currentColor,transparent);opacity:.9}',

    '#ub-root .ub-wrap{position:absolute;left:107px;top:272px;width:176px;height:248px;z-index:14;pointer-events:none}',
    '#ub-root .ub-wf{position:absolute;inset:0;overflow:hidden;border-radius:3px;',
      'transition:transform .34s cubic-bezier(.28,.72,.4,1),opacity .3s ease}',
    '#ub-root .ub-wf.l{clip-path:inset(0 50% 0 0)}',
    '#ub-root .ub-wf.r{clip-path:inset(0 0 0 50%)}',
    '#ub-root .ub-wrap.open .ub-wf.l{transform:translate(-40px,-12px) rotate(-7deg);opacity:0}',
    '#ub-root .ub-wrap.open .ub-wf.r{transform:translate(40px,-12px) rotate(7deg);opacity:0}',
    '#ub-root .ub-cov{position:absolute;inset:0;overflow:hidden;border-radius:3px;background:#2b2340;',
      'box-shadow:0 12px 26px rgba(0,0,0,.55),0 0 44px rgba(0,0,0,.42) inset}',
    '#ub-root .ub-cov canvas{display:block}',
    '#ub-root .ub-cov:after{content:"";position:absolute;left:-30%;top:-14%;width:174%;height:74%;z-index:1;pointer-events:none;',
      'background:linear-gradient(102deg,rgba(255,255,255,0) 33%,rgba(255,255,255,.05) 46%,',
        'rgba(255,255,255,.115) 52%,rgba(255,255,255,.035) 59%,rgba(255,255,255,0) 73%);transform:rotate(-4deg)}',
    '#ub-root .ub-seal{position:absolute;left:50%;top:27%;transform:translate(-50%,-50%) rotate(-6deg);z-index:2;',
      'padding:6px 10px 5px;border:1.5px solid rgba(206,163,244,.6);border-radius:2px;',
      'background:linear-gradient(180deg,rgba(94,50,135,.74),rgba(40,18,68,.8));',
      'font:800 10.5px/1 "Segoe UI",Arial,sans-serif;letter-spacing:2.6px;color:rgba(238,218,255,.96);',
      'text-shadow:0 1px 3px rgba(0,0,0,.7);box-shadow:0 0 22px rgba(164,94,224,.34),0 0 0 3px rgba(255,255,255,.026) inset}',
    '#ub-root .ub-seal u{display:block;margin-top:5px;text-decoration:none;text-align:center;',
      'font:600 5.6px/1 "Segoe UI",Arial,sans-serif;letter-spacing:1.7px;color:rgba(206,170,236,.78)}',
    '#ub-root .ub-unopened{position:absolute;left:0;right:0;top:73%;z-index:2;text-align:center;',
      'font:600 5.8px/1 "Segoe UI","Microsoft YaHei",sans-serif;letter-spacing:2.6px;',
      'color:rgba(198,166,224,.78);text-shadow:0 1px 2px rgba(0,0,0,.6)}',
    '#ub-root .ub-foot{position:absolute;left:0;right:0;bottom:0;height:34px;z-index:2;display:flex;align-items:center;',
      'gap:6px;padding:0 8px;background:linear-gradient(180deg,rgba(56,43,78,.94),rgba(36,29,54,.96));',
      'border-top:1px solid rgba(255,255,255,.1)}',
    '#ub-root .ub-foot b{font:600 10.5px/1 "Segoe UI","Microsoft YaHei",sans-serif;color:#eee3f8;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '#ub-root .ub-foot em{margin-left:auto;flex:0 0 auto;font:600 9px/1 Consolas,monospace;color:#b69bd0;font-style:normal}',

    '#ub-root .ub-band{position:absolute;left:97px;top:379px;width:196px;height:34px;z-index:30;',
      'cursor:grab;touch-action:none;transition:transform .12s linear;will-change:transform}',
    '#ub-root .ub-band.dragging{cursor:grabbing}',
    '#ub-root .ub-band.burst{pointer-events:none}',
    '#ub-root .ub-half{position:absolute;top:0;height:34px;width:98px;',
      'background-image:repeating-linear-gradient(90deg,rgba(255,255,255,.05) 0 1px,rgba(0,0,0,.05) 1px 3px),',
        'linear-gradient(180deg,#d3aaf6 0%,#ac7bdd 15%,#8252bc 52%,#5d348f 86%,#45236c 100%);',
      'box-shadow:0 0 0 1px rgba(6,20,32,.5) inset,0 3px 10px rgba(0,0,0,.48);',
      'transition:transform .09s linear,opacity .12s}',
    '#ub-root .ub-half:after{content:"";position:absolute;left:0;right:0;top:2px;height:10px;',
      'background:linear-gradient(180deg,rgba(255,255,255,.36),rgba(255,255,255,0))}',
    '#ub-root .ub-half:before{content:"";position:absolute;left:0;right:0;bottom:0;height:5px;',
      'background:linear-gradient(180deg,rgba(0,0,0,0),rgba(0,0,0,.34))}',
    '#ub-root .ub-half.l{left:0;border-radius:2px 0 0 2px;transform-origin:0% 50%;',
      'clip-path:polygon(10px 0,100% 0,100% 100%,10px 100%,0 50%)}',
    '#ub-root .ub-half.r{right:0;border-radius:0 2px 2px 0;transform-origin:100% 50%;',
      'clip-path:polygon(0 0,calc(100% - 10px) 0,100% 50%,calc(100% - 10px) 100%,0 100%)}',
    '#ub-root .ub-half .ub-lb{position:absolute;top:0;bottom:0;width:88px;display:flex;align-items:center;',
      'font:700 8px/1 "Segoe UI",Arial,sans-serif;letter-spacing:1.7px;color:rgba(255,255,255,.94);',
      'text-shadow:0 1px 2px rgba(30,6,50,.6)}',
    '#ub-root .ub-half.l .ub-lb{right:0;justify-content:center}',
    '#ub-root .ub-half.r .ub-lb{left:14px;width:74px;justify-content:center}',
    '#ub-root .ub-buckle{position:absolute;left:50%;top:-1px;width:24px;height:36px;margin-left:-12px;z-index:33;',
      'border-radius:2px;display:flex;align-items:center;justify-content:center;',
      'background:linear-gradient(180deg,#8655ad,#56317b 48%,#361c51);',
      'box-shadow:0 0 0 1px rgba(20,6,32,.6),0 2px 7px rgba(0,0,0,.5),0 1px 0 rgba(220,178,250,.34) inset}',
    '#ub-root .ub-buckle:after{content:"";width:3px;height:22px;border-radius:2px;',
      'background:linear-gradient(180deg,rgba(0,0,0,.66),rgba(255,255,255,.22))}',
    '#ub-root .ub-pull{position:absolute;left:50%;top:33px;width:24px;height:28px;margin-left:-12px;z-index:34;display:flex;justify-content:center}',
    '#ub-root .ub-pull:before{content:"";position:absolute;inset:-13px}',
    '#ub-root .ub-tail{display:block;width:22px;height:26px;',
      'background:linear-gradient(180deg,#ac7bdd,#8252bc 58%,#5d348f);',
      'clip-path:polygon(0 0,100% 0,100% 60%,50% 100%,0 60%);',
      'box-shadow:0 1px 0 rgba(255,255,255,.22) inset;transition:height .1s linear}',
    '#ub-root .ub-band.dragging .ub-tail{background:linear-gradient(180deg,#e4c4ff,#a878dd 58%,#7146a6)}',
    '#ub-root .ub-band.spring .ub-half{transition:transform .26s cubic-bezier(.3,1.4,.4,1),opacity .2s}',
    '#ub-root .ub-band.burst .ub-half{transition:transform .32s cubic-bezier(.3,.8,.4,1),opacity .32s ease}',
    '#ub-root .ub-band.burst .ub-half.l{transform-origin:100% 50%;transform:translate(-134px,64px) rotate(-33deg);opacity:0}',
    '#ub-root .ub-band.burst .ub-half.r{transform-origin:0% 50%;transform:translate(136px,78px) rotate(27deg);opacity:0}',
    '#ub-root .ub-band.burst .ub-pull,#ub-root .ub-band.burst .ub-buckle{opacity:0}',
    '#ub-root .ub-stress{position:absolute;left:50%;top:-2px;width:78px;height:38px;margin-left:-39px;z-index:32;',
      'opacity:0;transition:opacity .1s;pointer-events:none}',
    '#ub-root .ub-stress:before,#ub-root .ub-stress:after{content:"";position:absolute;top:0;bottom:0;width:2px;',
      'background:linear-gradient(180deg,rgba(255,255,255,0),#fff,rgba(255,255,255,0));',
      'box-shadow:0 0 3px rgba(255,255,255,.75),1px 0 0 rgba(0,0,0,.45)}',
    '#ub-root .ub-stress:before{left:0}',
    '#ub-root .ub-stress:after{right:0}',

    '#ub-root .ub-prog{position:absolute;left:0;right:0;top:588px;display:flex;justify-content:center;',
      'align-items:center;gap:8px;z-index:8;opacity:0;transition:opacity .2s}',
    '#ub-root .ub-prog.on{opacity:1}',
    '#ub-root .ub-prog i{width:5px;height:5px;border-radius:50%;background:rgba(255,255,255,.18);',
      'transition:background .18s,box-shadow .18s,transform .18s}',
    '#ub-root .ub-prog i.on{background:#a4d007;box-shadow:0 0 0 3px rgba(164,208,7,.15);transform:scale(1.18)}',
    '#ub-root .ub-hint{position:absolute;left:0;right:0;top:614px;text-align:center;font-size:12px;color:#8d8299;',
      'line-height:1.75;transition:opacity .18s;z-index:6}',
    '#ub-root .ub-hint.up{color:#c9a2f0}',
    '#ub-root .ub-hint.hidden{opacity:0}',
    '#ub-root .ub-hint b{color:#e2d6ec;font-weight:600}',
    '#ub-root .ub-hint svg{display:block;margin:0 auto 7px;width:20px;height:20px;opacity:.85}',
    '#ub-root .ub-tap{position:absolute;left:0;right:0;top:614px;text-align:center;z-index:7;',
      'font:500 11.5px/1.6 "Segoe UI","Microsoft YaHei",sans-serif;color:#b3a2c4;',
      'opacity:0;transition:opacity .22s;pointer-events:none}',
    '#ub-root .ub-tap.on{opacity:1}',
    '#ub-root .ub-tap b{display:inline-block;margin-left:7px;padding:2px 5px;border-radius:2px;',
      'border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.06);',
      'font:600 10.5px/1 Consolas,monospace;color:#e2d6ec;vertical-align:1px;font-variant-numeric:tabular-nums}',
    '#ub-root .ub-skip{position:absolute;right:12px;top:12px;z-index:36;display:inline-flex;align-items:center;gap:3px;',
      'padding:6px 9px 6px 11px;border-radius:15px;border:1px solid rgba(255,255,255,.16);',
      'background:rgba(11,17,24,.82);color:#ddd0e8;font:600 11.5px/1 "Segoe UI","Microsoft YaHei",sans-serif;',
      'cursor:pointer;opacity:0;pointer-events:none;transition:opacity .2s,background .14s}',
    '#ub-root .ub-skip.on{opacity:1;pointer-events:auto}',
    '#ub-root .ub-skip:active{background:rgba(52,36,70,.94)}',
    '#ub-root .ub-skip i{font-style:normal;font-size:13px;line-height:1;color:#a892bd;margin-left:1px;transform:translateY(-.5px)}',

    '#ub-root .ub-dim{position:absolute;inset:0;background:rgba(4,7,11,.24);z-index:20;opacity:0;pointer-events:none;transition:opacity .22s}',
    '#ub-root .ub-dim.on{opacity:1}',
    '#ub-root .ub-sheet{position:absolute;left:0;right:0;bottom:0;z-index:21;display:flex;flex-direction:column;',
      'max-height:84%;background:#1b2838;border-radius:12px 12px 0 0;border-top:1px solid rgba(255,255,255,.09);',
      'transform:translateY(104%);transition:transform .3s cubic-bezier(.22,.9,.3,1);box-shadow:0 -16px 40px rgba(0,0,0,.55)}',
    '#ub-root .ub-sheet:before{content:"";position:absolute;top:6px;left:50%;width:34px;height:3px;margin-left:-17px;',
      'border-radius:2px;background:rgba(255,255,255,.16)}',
    '#ub-root .ub-sheet.open{transform:none}',
    '#ub-root .ub-shead{flex:0 0 auto;padding:16px 14px 9px;display:flex;align-items:center;gap:8px;',
      'border-bottom:1px solid rgba(255,255,255,.06)}',
    '#ub-root .ub-shead b{font:600 13px/1.2 "Segoe UI","Microsoft YaHei",sans-serif;color:#fff}',
    '#ub-root .ub-cnt{margin-left:auto;font:600 11px/1 Consolas,monospace;color:#c9a2f0;',
      'border:1px solid rgba(201,162,240,.4);background:rgba(201,162,240,.09);border-radius:3px;padding:4px 6px}',
    '#ub-root .ub-cnt.done{color:#a4d007;border-color:rgba(164,208,7,.42);background:rgba(164,208,7,.1)}',
    '#ub-root .ub-pg{flex:0 0 2px;height:2px;background:rgba(255,255,255,.05)}',
    '#ub-root .ub-pg i{display:block;height:100%;width:0;background:linear-gradient(90deg,#b47ce0,#a4d007);transition:width .1s linear}',
    '#ub-root .ub-listwrap{flex:1 1 auto;min-height:0;overflow-y:auto;padding:8px 14px 2px}',
    '#ub-root .ub-subline{display:flex;align-items:baseline;gap:7px;font-size:11px;color:#8f98a0;margin:2px 0 8px}',
    '#ub-root .ub-subline b{font-size:12px;color:#e3ebf2;font-weight:600}',
    '#ub-root .ub-subline s{text-decoration:none;margin-left:auto}',
    '#ub-root .ub-row{display:flex;align-items:center;gap:10px;padding:7px 8px;border-radius:3px;background:#141d26;',
      'margin-bottom:4px;opacity:0;transform:translateY(6px);',
      'transition:opacity .18s ease,transform .18s ease,background .2s,border-color .2s;border:1px solid transparent}',
    '#ub-root .ub-row.in{opacity:1;transform:none}',
    '#ub-root .ub-row.stamp{border-color:rgba(164,208,7,.32);background:#16211f}',
    /* 整行可点：桌面 hover 与触屏 :active 各自给反馈，手机不留粘滞高亮 */
    '#ub-root .ub-row[data-card]{cursor:pointer}',
    '#ub-root .ub-row[data-card]:active{background:#1e2c3a!important}',
    '@media (hover:hover){#ub-root .ub-row[data-card]:hover{border-color:rgba(139,92,246,.7);background:#1b2531}}',
    '#ub-root .ub-row canvas{width:36px;height:36px;flex:0 0 36px;border-radius:50%;display:block;',
      'box-shadow:0 0 0 1px rgba(255,255,255,.12) inset,0 2px 6px rgba(0,0,0,.4)}',
    '#ub-root .ub-rmain{min-width:0;flex:1 1 auto}',
    '#ub-root .ub-rmain .ub-nm{font-size:12.5px;font-weight:600;color:#e3ebf2;line-height:1.3;',
      'overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '#ub-root .ub-rmain .ub-mt{font-size:10px;color:#8f98a0;margin-top:2px;display:flex;align-items:center;gap:6px}',
    '#ub-root .ub-rmain .ub-mt i{font-style:normal;font-weight:700;letter-spacing:.04em}',
    '#ub-root .ub-rside{flex:0 0 auto;text-align:right;font-size:10.5px;line-height:1.4}',
    '#ub-root .ub-rside .ub-pr{font-family:Consolas,monospace;color:#b9c8d4}',
    '#ub-root .ub-st{display:inline-flex;align-items:center;gap:3px;font-weight:700;font-size:10.5px;opacity:0;transition:opacity .14s}',
    '#ub-root .ub-st.ok{color:#a4d007}',
    '#ub-root .ub-st.dup{color:#d9a33b}',
    '#ub-root .ub-row.stamp .ub-st{opacity:1}',
    '#ub-root .ub-ledger{flex:0 0 auto;padding:9px 14px calc(11px + env(safe-area-inset-bottom));',
      'border-top:1px solid rgba(255,255,255,.07);opacity:0;transform:translateY(6px);transition:opacity .22s,transform .22s}',
    '#ub-root .ub-ledger.in{opacity:1;transform:none}',
    '#ub-root .ub-lrow{display:flex;justify-content:space-between;font-size:11.5px;color:#8f98a0;padding:2.5px 0}',
    '#ub-root .ub-lrow b{font-family:Consolas,monospace;color:#cfdae5;font-weight:600}',
    '#ub-root .ub-lrow.neg b{color:#d9a33b}',
    '#ub-root .ub-lrow.sum{border-top:1px dashed rgba(255,255,255,.14);margin-top:6px;padding-top:7px;color:#c7d5e0;font-size:12px}',
    '#ub-root .ub-lrow.sum b{color:#a4d007;font-size:13.5px}',
    '#ub-root .ub-cd{margin-top:9px;width:100%;background:linear-gradient(#8b57b8,#5d348f);color:#f6eaff;border:0;',
      'border-radius:3px;padding:11px;font:600 13px/1 "Segoe UI","Microsoft YaHei",sans-serif;cursor:pointer}',
    '#ub-root .ub-cd:active{filter:brightness(.92)}'
  ].join('');

  /* ---------- DOM ---------- */
  var host = byId('app') || document.body;
  var st = document.createElement('style');
  st.textContent = CSS;
  document.head.appendChild(st);

  var root = document.createElement('div');
  root.id = 'ub-root';
  root.innerHTML = [
    '<div class="ub-scrim"></div>',
    '<div class="ub-stage">',
      '<button class="ub-skip" type="button">跳过<i>›</i></button>',
      '<div class="ub-shadow"></div>',
      '<div class="ub-tray"></div>',
      '<div class="ub-bundle"></div>',
      '<div class="ub-wrap"><div class="ub-wf l"></div><div class="ub-wf r"></div></div>',
      '<div class="ub-band">',
        '<div class="ub-half l"><span class="ub-lb">BUNDLE</span></div>',
        '<div class="ub-half r"><span class="ub-lb">BUNDLE</span></div>',
        '<div class="ub-stress"></div><div class="ub-buckle"></div>',
        '<div class="ub-pull"><span class="ub-tail"></span></div>',
      '</div>',
      '<div class="ub-prog"></div>',
      '<div class="ub-reveal-badges" aria-hidden="true"><span class="ub-new">NEW!</span><b class="ub-rarity"></b></div>',
      '<div class="ub-nameplate" aria-live="polite"><span></span></div>',
      '<div class="ub-tap"></div>',
      '<div class="ub-hint">',
        '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true">',
          '<path d="M10 17V4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
          '<path d="M4.5 9.5L10 4L15.5 9.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>',
        '</svg>按住<b>丝带任意处</b>向上拉，解开捆带',
      '</div>',
    '</div>',
    '<div class="ub-dim"></div>',
    '<div class="ub-sheet">',
      '<div class="ub-shead"><b>已添加到您的库</b><span class="ub-cnt">0 / 0</span></div>',
      '<div class="ub-pg"><i></i></div>',
      '<div class="ub-listwrap"><div class="ub-subline"><b></b><span></span><s></s></div><div class="ub-rows"></div></div>',
      '<div class="ub-ledger">',
        '<div class="ub-lrow"><span>内容物总价（单独购买）</span><b class="ub-lt-price">¥0.00</b></div>',
        '<div class="ub-lrow neg"><span>本包实付</span><b class="ub-lt-paid">−0 币</b></div>',
        '<div class="ub-lrow neg"><span>重复返还</span><b class="ub-lt-refund">+0 币</b></div>',
        '<div class="ub-lrow sum"><span>新增收藏价值</span><b class="ub-lt-gain">+¥0.00</b></div>',
        '<button class="ub-cd" type="button">收下</button>',
      '</div>',
    '</div>'
  ].join('');
  host.appendChild(root);

  var q = function(sel){ return root.querySelector(sel); };
  var el = {
    stage: q('.ub-stage'), bundle: q('.ub-bundle'), tray: q('.ub-tray'),
    wrap: q('.ub-wrap'), wfL: q('.ub-wf.l'), wfR: q('.ub-wf.r'),
    band: q('.ub-band'), halfL: q('.ub-half.l'), halfR: q('.ub-half.r'),
    tail: q('.ub-tail'), stress: q('.ub-stress'), hint: q('.ub-hint'),
    shadow: q('.ub-shadow'), prog: q('.ub-prog'), tap: q('.ub-tap'),
    skip: q('.ub-skip'), dim: q('.ub-dim'), sheet: q('.ub-sheet'),
    cnt: q('.ub-cnt'), pgf: q('.ub-pg i'), rows: q('.ub-rows'),
    nameplate: q('.ub-nameplate'), nameText: q('.ub-nameplate span'),
    revealBadges: q('.ub-reveal-badges'), newTag: q('.ub-new'), rarityTag: q('.ub-rarity'),
    subName: q('.ub-subline b'), subDesc: q('.ub-subline span'),
    subRefund: q('.ub-subline s'),
    ledger: q('.ub-ledger'), ltPrice: q('.ub-lt-price'),
    ltPaid: q('.ub-lt-paid'), ltRefund: q('.ub-lt-refund'), ltGain: q('.ub-lt-gain'),
    done: q('.ub-cd')
  };

  /* ---------- 音效：解捆语言（张力 / 崩断 / 逐张 / 入账），全合成零包体 ---------- */
  var SFX = (function(){
    var ctx = null, master = null, muted = false;
    var tGain = null, tNodes = null, noiseBuf = null;
    function ensure(){
      if (ctx) return ctx;
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try {
        ctx = new AC();
        master = ctx.createGain(); master.gain.value = muted ? 0 : MASTER;
        master.connect(ctx.destination);
        var n = Math.floor(ctx.sampleRate * 1.2);
        noiseBuf = ctx.createBuffer(1, n, ctx.sampleRate);
        var d = noiseBuf.getChannelData(0);
        for (var i=0;i<n;i++) d[i] = (Math.random()*2-1) * (0.7 + 0.3*Math.random());
      } catch(e){ ctx = null; }
      return ctx;
    }
    function unlock(){ var c = ensure(); if (c && c.state === 'suspended') c.resume(); }
    function tone(f, dur, type, gain, delay){
      var c = ensure(); if (!c || muted) return;
      var t0 = c.currentTime + (delay || 0), o = c.createOscillator(), g = c.createGain();
      o.type = type || 'sine'; o.frequency.setValueAtTime(f, t0);
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(gain || 0.12, t0 + 0.004);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      o.connect(g); g.connect(master); o.start(t0); o.stop(t0 + dur + 0.03);
    }
    function noise(dur, gain, hp, lp, delay){
      var c = ensure(); if (!c || muted) return;
      var t0 = c.currentTime + (delay || 0);
      var s = c.createBufferSource(); s.buffer = noiseBuf;
      var f = c.createBiquadFilter();
      if (hp && lp){ f.type = 'bandpass'; f.frequency.value = (hp+lp)/2; f.Q.value = 1; }
      else if (hp){ f.type = 'highpass'; f.frequency.value = hp; }
      else if (lp){ f.type = 'lowpass'; f.frequency.value = lp; }
      var g = c.createGain();
      g.gain.setValueAtTime(gain || 0.1, t0);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      s.connect(f); f.connect(g); g.connect(master); s.start(t0); s.stop(t0 + dur + 0.02);
    }
    function sweep(f1, f2, dur, gain, delay){
      var c = ensure(); if (!c || muted) return;
      var t0 = c.currentTime + (delay || 0);
      var s = c.createBufferSource(); s.buffer = noiseBuf;
      var f = c.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 2.2;
      f.frequency.setValueAtTime(f1, t0);
      f.frequency.exponentialRampToValueAtTime(f2, t0 + dur);
      var g = c.createGain();
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(gain, t0 + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      s.connect(f); f.connect(g); g.connect(master); s.start(t0); s.stop(t0 + dur + 0.02);
    }
    function startTension(){
      var c = ensure(); if (!c || muted || tGain) return;
      tGain = c.createGain(); tGain.gain.value = 0.0001;
      var o1 = c.createOscillator(); o1.type = 'sine'; o1.frequency.value = 174;
      var o2 = c.createOscillator(); o2.type = 'sine'; o2.frequency.value = 263;
      var bp = c.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 2400; bp.Q.value = 1.1;
      var ns = c.createBufferSource(); ns.buffer = noiseBuf; ns.loop = true;
      ns.connect(bp); bp.connect(tGain); o1.connect(tGain); o2.connect(tGain); tGain.connect(master);
      o1.start(); o2.start(); ns.start(); tNodes = [o1, o2, ns];
    }
    function tensionLevel(v){
      if (!tGain || !ctx) return;
      tGain.gain.setTargetAtTime(Math.max(0.0001, Math.min(v,1) * 0.06), ctx.currentTime, 0.05);
      if (tNodes) tNodes[0].frequency.setTargetAtTime(174 + v*52, ctx.currentTime, 0.08);
    }
    function stopTension(){
      if (!tGain || !ctx) return;
      var ns = tNodes, t = ctx.currentTime;
      tGain.gain.cancelScheduledValues(t);
      tGain.gain.setTargetAtTime(0.0001, t, 0.03);
      setTimeout(function(){ if (ns) ns.forEach(function(n){ try { n.stop(); } catch(e){} }); }, 150);
      tGain = null; tNodes = null;
    }
    return {
      unlock: unlock, startTension: startTension, tensionLevel: tensionLevel, stopTension: stopTension,
      mute: function(m){ muted = !!m; if (master) master.gain.value = muted ? 0 : MASTER; if (muted) stopTension(); },
      isMuted: function(){ return muted; },
      snap: function(){ noise(.14,.17,380,7000); tone(70,.17,'sine',.13); noise(.028,.1,5200,13000); },
      whip: function(dir){ sweep(dir<0?3400:2900, 900, .15, .055); noise(.05,.03,1600,0,.03); },
      tear: function(){ noise(.11,.05,900,4200); noise(.07,.035,2200,8000,.03); },
      draw: function(i){ sweep(1500+i*70, 2700+i*90, .06, .042); tone(196+i*12,.055,'triangle',.045,.014); },
      pop: function(i){ tone(392*Math.pow(1.06,i||0),.1,'sine',.055); tone(1568*Math.pow(1.03,i||0),.07,'sine',.016,.006); noise(.013,.028,3400,9000,.002); },
      stash: function(){ noise(.1,.028,900,3000); tone(140,.1,'sine',.03,.01); },
      sink: function(){ noise(.16,.04,700,2600); },
      open: function(){ noise(.028,.08,2600,9000); tone(1180,.028,'square',.038); },
      tick: function(i){ tone(880*Math.pow(1.055,i||0),.04,'sine',.095); noise(.016,.038,2800,8000,.004); },
      done: function(){ tone(523.25,.16,'sine',.05); tone(659.25,.18,'sine',.042,.045); tone(783.99,.26,'sine',.035,.09); }
    };
  })();

  /* ---------- 运行时数据 ---------- */
  var job = null, draws = [], n = 0;
  var state = 'idle';       // idle | bound | tension | burst | draw | skip | list
  var lift = 0, drag = null, suppressClick = false;
  var advance = null, pendingAdvance = false, gen = 0;
  var queue = [], busy = false, onDone = null;
  var DISCS = [];
  var activeReveal = -1;
  /* 必须与 pool.js:26 的 RARITY 一致：0='?' 未定档，1..5 = N/R/SR/SSR/UR */
  var RARITY = ['?','N','R','SR','SSR','UR'];

  var RARITY_COLOR = { UR:'#ffcc4d', SSR:'#c08bff', SR:'#a8c8e0', R:'#7d8fa0', N:'#61707f', '?':'#8d8175' };
  function rarityOf(i){
    var P = SC.pool;
    if (!P || !P.rarityAt) return 'N';
    var t = P.rarityAt(i);
    return RARITY[t] || 'N';
  }
  function nameOf(i){ return (SC.disc && SC.disc.nameOf) ? SC.disc.nameOf(i) : ('App ' + i); }
  function setRevealName(i){
    activeReveal = i;
    var P = SC.pool;
    if (!P || !P.namesReady || !P.namesReady()) {
      el.nameplate.classList.remove('on');
      return;
    }
    var name = nameOf(draws[i]);
    el.nameText.textContent = name;
    el.nameplate.title = name;
    el.nameplate.classList.add('on');
  }
  function appidOf(i){ return SC.pool && SC.pool.appidAt ? SC.pool.appidAt(i) : 0; }
  function setRevealBadges(j){
    var idx = draws[j], rarity = rarityOf(idx);
    el.rarityTag.textContent = rarity;
    el.rarityTag.style.color = RARITY_COLOR[rarity] || RARITY_COLOR['?'];
    el.newTag.classList.toggle('on', !!(job.result.drawNew && job.result.drawNew[j]));
    el.revealBadges.classList.add('on');
  }
  function priceOf(i){ return SC.pool && SC.pool.priceAt ? SC.pool.priceAt(i) : 0; }
  function isDup(j){ return !!(job.result.drawNew && !job.result.drawNew[j]); }

  /* ---------- 搭建每一包 ---------- */
  function coverHTML(){
    return '<div class="ub-cov"></div>' +
      '<div class="ub-seal">SEALED<u>DISC PACK</u></div>' +
      '<div class="ub-unopened">未 启 封</div>' +
      '<div class="ub-foot"><b></b><em></em></div>';
  }
  function buildCover(){
    var html = coverHTML();
    el.wfL.innerHTML = html;
    el.wfR.innerHTML = html;
    /* 两份封套各画一份同一个包：paintPackBag 是生产绘制，染成紫色 */
    [el.wfL, el.wfR].forEach(function(half){
      var cov = half.querySelector('.ub-cov');
      var cv = document.createElement('canvas');
      cov.insertBefore(cv, cov.firstChild);
      if (SC.ui && SC.ui.paintPackBag && job.pack){
        try { SC.ui.paintPackBag(cv, job.pack.id, 176, 248, HUE); } catch(e){}
      } else {
        var g = cv.getContext('2d');
        cv.width = 176; cv.height = 248;
        g.fillStyle = '#2b2340'; g.fillRect(0,0,176,248);
      }
    });
    var footL = el.wfL.querySelectorAll('.ub-foot b')[0],
        footR = el.wfR.querySelectorAll('.ub-foot b')[0];
    var nm = job.pack ? job.pack.name : '光盘补充包';
    if (footL) footL.textContent = nm;
    if (footR) footR.textContent = nm;
    var emL = el.wfL.querySelectorAll('.ub-foot em')[0],
        emR = el.wfR.querySelectorAll('.ub-foot em')[0];
    var meta = n + ' 张 · ' + paidOf(job.pack) + ' 币';
    if (emL) emL.textContent = meta;
    if (emR) emR.textContent = meta;
    el.wrap.classList.remove('open');
  }

  function discPile(i){
    var c = i - (n-1)/2;
    return 'translate(' + (c*2.2).toFixed(1) + 'px,' + (c*5.6).toFixed(1) + 'px) rotate(' + (c*0.9).toFixed(1) + 'deg)';
  }
  function buildDiscs(){
    el.bundle.innerHTML = '';
    DISCS = [];
    for (var i=0;i<n;i++){
      var cv = document.createElement('canvas');
      cv.className = 'ub-pd';
      cv.style.zIndex = String(20 - i);
      cv.style.transform = discPile(i);
      try {
        if (SC.disc && SC.disc.paintSoloDisc) SC.disc.paintSoloDisc(cv, draws[i], DISC_R, false);
      } catch(e){}
      el.bundle.appendChild(cv);
      DISCS.push(cv);
    }
  }

  function renderRows(){
    el.rows.innerHTML = '';
    var total = 0, gain = 0;
    for (var i=0;i<n;i++){
      var idx = draws[i], pr = priceOf(idx), dup = isDup(i);
      total += pr;
      if (!dup) gain += pr;
      var row = document.createElement('div');
      row.className = 'ub-row';
      var cv = document.createElement('canvas');
      try { if (SC.disc && SC.disc.paintSoloDisc) SC.disc.paintSoloDisc(cv, idx, 14, false); } catch(e){}
      var main = document.createElement('div'); main.className = 'ub-rmain';
      var nm = document.createElement('div'); nm.className = 'ub-nm'; nm.textContent = nameOf(idx);
      var mt = document.createElement('div'); mt.className = 'ub-mt';
      var r = rarityOf(idx);
      var tag = document.createElement('i'); tag.textContent = r; tag.style.color = RARITY_COLOR[r] || '#8f98a0';
      var sid = document.createElement('span'); sid.textContent = 'STEAM-' + String(appidOf(idx)).padStart(7,'0');
      mt.appendChild(tag); mt.appendChild(sid); main.appendChild(nm); main.appendChild(mt);
      var side = document.createElement('div'); side.className = 'ub-rside';
      var p = document.createElement('div'); p.className = 'ub-pr'; p.textContent = fmtY(pr);
      var s = document.createElement('span'); s.className = 'ub-st ' + (dup ? 'dup' : 'ok');
      s.textContent = dup ? '◆ 重复 · 已返还' : '✓ 已入库';
      side.appendChild(p); side.appendChild(s);
      /* 复用游戏唯一的详情浮层：整行都是热区，点任意处打开这张卡的详情。
         走 SC.ui.openDetail（同一个入口，和图鉴/结果/战报/展示位完全一致）。 */
      row.dataset.card = idx;
      row.title = '查看「' + nameOf(idx) + '」详情';
      row.addEventListener('click', function(ev){
        ev.stopPropagation();
        if (window.SC.ui && window.SC.ui.openDetail) window.SC.ui.openDetail(Number(this.dataset.card));
      });
      row.appendChild(cv); row.appendChild(main); row.appendChild(side);
      el.rows.appendChild(row);
    }
    var refund = job.result.refunded || 0;
    el.ltPrice.textContent = fmtY(total);
    el.ltPaid.textContent = '−' + paidOf(job.pack) + ' 币';
    el.ltRefund.textContent = '+' + Math.round(refund) + ' 币';
    el.ltGain.textContent = '+' + fmtY(gain);
    el.subName.textContent = job.pack ? job.pack.name : '光盘补充包';
    el.subDesc.textContent = n + ' 张 · ' + paidOf(job.pack) + ' 币';
    el.subRefund.textContent = job.result.dupCount ? ('重复 ' + job.result.dupCount + ' 张') : '';
    el.cnt.textContent = '0 / ' + n;
    el.pgf.style.width = '0%';
    el.cnt.classList.remove('done');
    el.ledger.classList.remove('in');
  }

  function refreshNames(){
    if (!busy || !job) return;
    var rows = el.rows.querySelectorAll('.ub-row');
    for (var i=0;i<rows.length && i<n;i++){
      var name = nameOf(draws[i]);
      var label = rows[i].querySelector('.ub-nm');
      if (label) label.textContent = name;
      rows[i].title = '查看「' + name + '」详情';
    }
    if (activeReveal >= 0 && activeReveal < n) setRevealName(activeReveal);
  }

  function resetStage(){
    state = 'bound'; lift = 0; drag = null;
    gen++; advance = null; pendingAdvance = false;
    el.band.classList.remove('burst','spring','dragging');
    el.band.style.transform = '';
    el.halfL.style.transform = ''; el.halfR.style.transform = '';
    el.tail.style.height = '';
    el.stress.style.opacity = ''; el.stress.style.transform = '';
    el.bundle.style.transition = 'none';
    el.bundle.style.transform = 'scale(1)';
    el.bundle.style.opacity = '1'; el.bundle.style.display = '';
    el.bundle.classList.remove('drawing');
    activeReveal = -1;
    el.nameText.textContent = ''; el.nameplate.title = ''; el.nameplate.classList.remove('on');
    el.revealBadges.classList.remove('on'); el.newTag.classList.remove('on'); el.rarityTag.textContent = '';
    el.tray.classList.remove('on'); el.tray.style.transition = ''; el.tray.style.opacity = '';
    el.shadow.classList.remove('on');
    el.hint.classList.remove('hidden','up');
    el.hint.innerHTML = '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true">' +
      '<path d="M10 17V4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' +
      '<path d="M4.5 9.5L10 4L15.5 9.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
      '</svg>按住<b>丝带任意处</b>向上拉，解开捆带';
    el.hint.dataset.dirty = '0';
    el.prog.classList.remove('on'); el.prog.innerHTML = '';
    el.tap.classList.remove('on'); el.skip.classList.remove('on');
    el.dim.classList.remove('on'); el.sheet.classList.remove('open');
    root.classList.remove('dark');
    buildDiscs(); buildCover(); renderRows();
    void el.bundle.offsetWidth;
  }

  /* ---------- 交互 ---------- */
  function setLift(px){
    lift = Math.max(0, Math.min(px, MAX_LIFT));
    var v = lift / MAX_LIFT, deg = lift * 0.20;
    el.halfL.style.transform = 'rotate(' + (-deg).toFixed(2) + 'deg)';
    el.halfR.style.transform = 'rotate(' + deg.toFixed(2) + 'deg)';
    el.tail.style.height = Math.max(6, 26 - lift*0.15).toFixed(1) + 'px';
    el.bundle.style.transform = 'scale(' + (1 - v*0.014).toFixed(4) + ')';
    el.stress.style.opacity = (v*0.95).toFixed(2);
    el.stress.style.transform = 'scaleX(' + (1 + v*0.1).toFixed(3) + ')';
    if (lift > 12){
      el.hint.classList.add('up'); el.hint.dataset.dirty = '1';
      el.hint.textContent = lift < THRESHOLD
        ? '继续向上拉 · ' + Math.round(lift) + ' / ' + THRESHOLD + ' px'
        : '松手即崩断';
    } else {
      el.hint.classList.remove('up');
      if (el.hint.dataset.dirty === '1'){ resetStageHint(); el.hint.dataset.dirty = '0'; }
    }
    if (state === 'bound' || state === 'tension') SFX.tensionLevel(v);
  }
  function resetStageHint(){
    el.hint.innerHTML = '<svg viewBox="0 0 20 20" fill="none" aria-hidden="true">' +
      '<path d="M10 17V4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>' +
      '<path d="M4.5 9.5L10 4L15.5 9.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>' +
      '</svg>按住<b>丝带任意处</b>向上拉，解开捆带';
  }
  function onDown(e){
    if (state !== 'bound' && state !== 'tension') return;
    state = 'tension';
    drag = { y: e.clientY, base: lift };
    el.band.classList.add('dragging');
    SFX.unlock(); SFX.startTension();
    if (el.band.setPointerCapture) { try { el.band.setPointerCapture(e.pointerId); } catch(err){} }
    e.preventDefault();
  }
  function onMove(e){
    if (!drag) return;
    setLift(drag.base + (drag.y - e.clientY) * 1.15);
  }
  function onUp(){
    if (!drag) return;
    drag = null;
    suppressClick = true;
    setTimeout(function(){ suppressClick = false; }, 340);
    el.band.classList.remove('dragging');
    if (lift >= THRESHOLD){ burst(); }
    else {
      SFX.stopTension();
      el.band.classList.add('spring'); setLift(0);
      setTimeout(function(){ el.band.classList.remove('spring'); }, 300);
      state = 'bound';
    }
  }
  el.band.addEventListener('pointerdown', onDown);
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', onUp);
  el.band.addEventListener('click', function(){
    if (suppressClick || state !== 'bound') return;
    autoTear();
  });
  el.stage.addEventListener('pointerdown', function(){
    if (state !== 'draw') return;
    if (advance) advance(); else pendingAdvance = true;
  });
  el.skip.addEventListener('pointerdown', function(e){ e.stopPropagation(); });
  el.skip.addEventListener('click', function(e){ e.stopPropagation(); skipAll(); });

  async function autoTear(){
    if (state !== 'bound') return;
    state = 'tension';
    SFX.unlock(); SFX.startTension();
    var my = gen;
    for (var i=1;i<=10;i++){
      if (my !== gen) return;
      setLift(Math.round(THRESHOLD*1.06*i/10));
      await sleep(34);
    }
    if (my !== gen) return;
    await sleep(60);
    if (my === gen) burst();
  }

  /* ---------- 逐张 ---------- */
  var DISC_ON = 'translate(0px,-18px) scale(1.22) rotate(-2.5deg)';
  var DISC_OFF = 'translate(0px,46px) scale(.86) rotate(4deg)';
  function progReset(){
    el.prog.innerHTML = '';
    for (var i=0;i<n;i++) el.prog.appendChild(document.createElement('i'));
  }
  function armAdvance(ms){
    return new Promise(function(res){
      var done = false, tm = null;
      function fin(){
        if (done) return;
        done = true;
        if (tm){ clearTimeout(tm); tm = null; }
        if (advance === fin) advance = null;
        res();
      }
      tm = setTimeout(fin, ms);
      advance = fin;
      if (pendingAdvance){ pendingAdvance = false; fin(); }
    });
  }
  function showTap(i){
    el.tap.innerHTML = (i === n-1 ? '轻点看清单' : '轻点任意处跳到下一张') +
      '<b>' + (i+1) + ' / ' + n + '</b>';
    el.tap.classList.add('on');
  }
  async function riseOne(i, my){
    pendingAdvance = false;
    var c = DISCS[i];
    c.classList.add('lift'); c.style.zIndex = '60';
    c.style.transition = 'transform .2s cubic-bezier(.2,1.5,.42,1)';
    c.style.transform = DISC_ON;
    el.shadow.classList.add('on');
    SFX.draw(i);
    await sleep(200);
    if (my !== gen) return;
    setRevealName(i);
    setRevealBadges(i);
    SFX.pop(i);
    if (el.prog.children[i]) el.prog.children[i].classList.add('on');
    showTap(i);
    var hold = (i === n-1) ? Math.round(HOLD * 1.3) : HOLD;
    await armAdvance(hold);
    if (my !== gen) return;
    if (i === n-1) return;
    c.style.transition = 'transform .24s cubic-bezier(.4,0,.72,.4), opacity .24s ease';
    c.style.transform = DISC_OFF; c.style.opacity = '0';
    el.shadow.classList.remove('on');
    SFX.stash();
    await sleep(110);
  }

  async function openSheet(){
    el.skip.classList.remove('on'); el.tap.classList.remove('on');
    var P = SC.pool;
    if (P && P.loadNames && P.namesReady && !P.namesReady()) {
      try { await P.loadNames(); } catch(e) { console.warn('游戏名称加载失败：', e); }
    }
    if (P && P.namesReady && P.namesReady()) refreshNames();
    activeReveal = -1;
    el.nameplate.classList.remove('on');
    el.revealBadges.classList.remove('on');
    SFX.open();
    el.dim.classList.add('on'); el.sheet.classList.add('open');
    state = 'list';
  }
  async function burst(){
    if (state !== 'bound' && state !== 'tension') return;
    state = 'burst';
    var my = ++gen;
    pendingAdvance = false;
    SFX.stopTension(); SFX.snap();
    el.band.style.transform = '';
    el.stress.style.opacity = '0';
    el.band.classList.add('burst');
    el.hint.classList.add('hidden');
    root.classList.add('dark');
    setTimeout(function(){ SFX.whip(-1); }, 55);
    setTimeout(function(){ SFX.whip(1); }, 130);

    await sleep(180);
    if (my !== gen) return;
    el.wrap.classList.add('open');
    el.tray.classList.add('on');
    SFX.tear();

    await sleep(320);
    if (my !== gen) return;
    state = 'draw';
    progReset(); el.prog.classList.add('on');
    el.bundle.classList.add('drawing');
    el.skip.classList.add('on');

    for (var i=0;i<n;i++){
      await riseOne(i, my);
      if (my !== gen) return;
    }
    await sleep(200);
    if (my !== gen) return;
    SFX.sink(); el.tap.classList.remove('on');
    await openSheet();
    if (my !== gen) return;
    el.bundle.style.transition = 'opacity .34s ease'; el.bundle.style.opacity = '0';
    el.tray.style.transition = 'opacity .34s ease'; el.tray.style.opacity = '0';
    el.prog.classList.remove('on'); el.shadow.classList.remove('on');
    await sleep(300);
    if (my !== gen) return;
    await deposit(my, false);
  }
  async function skipAll(){
    if (state !== 'burst' && state !== 'draw') return;
    var my = ++gen;
    advance = null; pendingAdvance = false;
    state = 'skip';
    SFX.stopTension();
    el.skip.classList.remove('on'); el.tap.classList.remove('on');
    el.prog.classList.remove('on');
    Array.prototype.forEach.call(el.prog.children, function(c){ c.classList.remove('on'); });
    el.wrap.classList.add('open'); el.shadow.classList.remove('on');
    SFX.stash();
    el.tray.style.transition = 'opacity .18s ease'; el.tray.style.opacity = '0';
    DISCS.forEach(function(c){
      c.style.transition = 'transform .18s ease, opacity .18s ease';
      c.style.transform = DISC_OFF; c.style.opacity = '0';
    });
    el.bundle.style.transition = 'opacity .18s ease'; el.bundle.style.opacity = '0';
    await sleep(190);
    if (my !== gen) return;
    SFX.sink(); await openSheet();
    if (my !== gen) return;
    await deposit(my, true);
  }
  async function deposit(my, fast){
    var gap = fast ? 46 : 150;
    var rows = el.rows.querySelectorAll('.ub-row');
    for (var i=0;i<rows.length;i++){
      if (my !== gen) return;
      rows[i].classList.add('in');
      await sleep(gap);
      if (my !== gen) return;
      rows[i].classList.add('stamp');
      SFX.tick(i);
      el.cnt.textContent = (i+1) + ' / ' + n;
      el.pgf.style.width = Math.round((i+1)/n*100) + '%';
      await sleep(fast ? Math.round(STG*0.38) : STG);
    }
    if (my !== gen) return;
    el.cnt.classList.add('done');
    el.ledger.classList.add('in');
    el.pgf.style.width = '100%';
    SFX.done();
  }

  /* ---------- 队列：连点多包，一包播完再播下一包 ---------- */
  function finishOne(){
    gen++;
    SFX.stopTension();
    root.classList.remove('on','dark');
    var f = onDone; onDone = null;
    if (f) f();
  }
  el.done.addEventListener('click', function(e){ e.stopPropagation(); finishOne(); });

  function next(){
    if (!queue.length){ busy = false; state = 'idle'; return; }
    job = queue.shift();
    draws = (job.result.draws || []).slice();
    n = draws.length;
    if (!n){ next(); return; }
    onDone = next;
    resetStage();
    root.classList.add('on');
    state = 'bound';
  }
  function play(pack, result){
    if (!result || !result.draws || !result.draws.length) return;
    /* 事务已经由 openBatch 完成；这里只排队回放 */
    queue.push({ pack: pack, result: result });
    if (busy) return;
    busy = true;
    next();
  }

  SC.unbind = {
    play: play,
    refreshNames: refreshNames,
    mute: function(m){ SFX.mute(m); },
    isMuted: function(){ return SFX.isMuted(); },
    /* 取证用：当前是否正在播放 */
    busy: function(){ return busy; }
  };
})();
