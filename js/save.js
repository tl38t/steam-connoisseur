/* 存档层：编码 / 校验 / 分级落盘 / 自动保存节流。
 *
 * 【格式】SC2.{...json...}
 *   envelope = { env, game, ts, poolCount, appidHash, sum, data }
 *     env  外层格式版本   —— 变了解析逻辑就得改    （仿 EVE save-envelope.js 双层版本号）
 *     game 业务数据版本   —— 变了可以走迁移
 *     sum  对「不含 sum 的稳定序列化」做 FNV-1a；稳定 = 键按字典序，不受对象枚举顺序影响
 *   data.ownedGz 是位图的 base64url；data.ownedRaw=true 表示它是未压缩的原始字节（见同步编码）
 *
 * 【fail-closed】读档只有三种结果 none / ok / error，error 绝不当新档。
 *   错误码区分「档来自更新版本」与「档坏了」，避免用旧客户端覆盖新档。
 *
 * 【为什么位图要单独 gzip 再 base64】owned 位图 24.5KB 字节：
 *   满载时 gzip 到 0.1KB（全是 1）、半载 24.5KB（随机位压不动）。
 *   顺序必须是「先压字节，再 base64」—— 反过来先 base64 就压不动了。
 *
 * 【落盘分级】TapTap 只承诺 tap.setStorage / tapfile://usr 长期保留，localStorage 会随容器清缓存蒸发。
 *   主存 localStorage 求快，镜像 tap.setStorage 求稳（节流 60s 一次）。
 *   写失败不清脏标记，下一轮重试。
 *
 * 【节流】末期一秒能开几千包，每次开包都写盘会卡死主线程。
 *   开包只标脏；5 秒定时落盘；页面隐藏/切后台立即落盘。
 *
 * 【两条写盘路径】异步（常规，走 gzip）与同步（关页兜底，见 encodeSync 注释）。
 *   浏览器在 pagehide 时不等 Promise，只走异步等于最后 5 秒必丢。
 */
(function () {
  'use strict';

  const PREFIX = 'SC2.';
  const ENVELOPE_VERSION = 1;

  let KEY = 'sc_steam_card_v2';
  let MIRROR_KEY = 'sc_steam_card_v2_bak';
  let AUTOSAVE_MS = 5000;
  let MIRROR_MS = 60000;

  let codec = null;              // { gzip(Uint8Array)->Promise<Uint8Array>, gunzip(Uint8Array)->Promise<Uint8Array> }
  let dirty = false;
  let timer = null;
  let lastMirror = 0;
  let lastResult = { ok: false, source: 'never', error: null, bytes: 0, ms: 0, at: 0 };
  let writing = null;
  let syncAt = 0;               // 最近一次同步写的时间戳，用来否决「更早开始、晚结束」的异步写

  function configure(o) {
    if (!o) return;
    if (o.key) KEY = o.key;
    if (o.mirrorKey) MIRROR_KEY = o.mirrorKey;
    if (o.autosaveMs != null) AUTOSAVE_MS = o.autosaveMs;
    if (o.mirrorMs != null) MIRROR_MS = o.mirrorMs;
    if (o.codec) codec = o.codec;
  }

  /* ---------- 稳定序列化 ---------- */
  /* 键按字典序，数组保序。目的：checksum 不受对象键插入顺序影响（仿 EVE stableStringify）。 */
  function stableStringify(v) {
    if (v === null || typeof v !== 'object') {
      if (typeof v === 'number' && !isFinite(v)) return '0';
      return JSON.stringify(v);
    }
    if (Array.isArray(v)) {
      const parts = new Array(v.length);
      for (let i = 0; i < v.length; i++) parts[i] = stableStringify(v[i]);
      return '[' + parts.join(',') + ']';
    }
    const keys = Object.keys(v).sort();
    const parts = [];
    for (const k of keys) {
      if (v[k] === undefined) continue;
      parts.push(JSON.stringify(k) + ':' + stableStringify(v[k]));
    }
    return '{' + parts.join(',') + '}';
  }

  /* FNV-1a 32 位 → 8 位十六进制 */
  function checksum(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
  }

  /* ---------- base64url ---------- */
  function toB64url(u8) {
    const B = window.SC.bm;
    return B.toBase64(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function fromB64url(s) {
    const B = window.SC.bm;
    let t = s.replace(/-/g, '+').replace(/_/g, '/');
    while (t.length % 4) t += '=';
    return B.fromBase64(t);
  }

  function strToBytes(s) {
    // UTF-8 编码（不依赖 TextEncoder，老 WebView 也有）—— 但名字里可能有中文，走 TextEncoder 更稳
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(s);
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  }
  function bytesToStr(u8) {
    if (typeof TextDecoder === 'function') return new TextDecoder('utf-8').decode(u8);
    let s = '';
    const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return s;
  }

  /* ---------- 压缩 ---------- */
  function gzipBytes(u8) {
    if (codec && codec.gzip) return Promise.resolve(codec.gzip(u8));
    if (typeof CompressionStream !== 'function') return Promise.resolve(null);
    try {
      const cs = new CompressionStream('gzip');
      const stream = new Blob([u8]).stream().pipeThrough(cs);
      return new Response(stream).arrayBuffer().then((ab) => new Uint8Array(ab));
    } catch (e) { return Promise.resolve(null); }
  }
  function gunzipBytes(u8) {
    if (codec && codec.gunzip) return Promise.resolve(codec.gunzip(u8));
    if (typeof DecompressionStream !== 'function') return Promise.resolve(null);
    try {
      const ds = new DecompressionStream('gzip');
      const stream = new Blob([u8]).stream().pipeThrough(ds);
      return new Response(stream).arrayBuffer().then((ab) => new Uint8Array(ab));
    } catch (e) { return Promise.resolve(null); }
  }

  /* ---------- 编码 / 解码 ---------- */
  /* snap = SC.eco.snapshot()；owned 是 Uint8Array
   * 顺序很关键：先压位图、把 base64 塞进 body，再对「完整 body（不含 sum）」算 checksum。
   * 否则位图不在校验范围内，坏档会静默读成「一张卡都没有」。
   */
  function encode(snap) {
    const data = Object.assign({}, snap);
    delete data.owned;
    return gzipBytes(snap.owned).then((gz) => {
      const useGzip = !!gz && gz.length < snap.owned.length;
      data.ownedGz = toB64url(useGzip ? gz : snap.owned);
      data.ownedRaw = !useGzip;
      const body = {
        env: ENVELOPE_VERSION,
        game: snap.v,
        ts: Date.now(),
        poolCount: snap.poolCount,
        appidHash: snap.appidHash,
        data,
      };
      body.sum = checksum(stableStringify(body));
      // 外层不再 base64：payload 里唯一的大块（位图）已经是 base64，
      // 整体再包一层 base64 会白白膨胀 33%（实测 45.0KB → 34KB）。
      // localStorage/TapTap 存的都是字符串，JSON 文本直接放进去没问题。
      return PREFIX + JSON.stringify(body);
    });
  }

  /* ---------- 同步编码（关页兜底） ----------
   * 【为什么需要它】pagehide / visibilitychange 时浏览器不会等 Promise，
   *   而常规路径的 gzip 走 CompressionStream，是异步的 —— 等不到结果页面就没了，
   *   于是「关页/刷新前最后 5 秒」必丢（autosave 周期内的进度）。
   * 【做法】关页路径不压缩，直接 base64 原始位图：满载 24.5KB → 约 33KB 字符串，
   *   localStorage 一次写入约 2~4ms，同步可完成。
   * 【代价】这一份档大一点、且是 ownedRaw=true；下一次 5 秒自动保存会把它覆盖回 gzip 版。
   */
  function encodeSync(snap) {
    const data = Object.assign({}, snap);
    delete data.owned;
    data.ownedGz = toB64url(snap.owned);
    data.ownedRaw = true;
    const body = {
      env: ENVELOPE_VERSION,
      game: snap.v,
      ts: Date.now(),
      poolCount: snap.poolCount,
      appidHash: snap.appidHash,
      data,
    };
    body.sum = checksum(stableStringify(body));
    return PREFIX + JSON.stringify(body);
  }

  function decode(raw) {
    if (!raw) return Promise.resolve({ state: 'none' });
    if (raw.slice(0, PREFIX.length) !== PREFIX) {
      return Promise.resolve({ state: 'error', code: 'UNKNOWN_FORMAT', message: '存档前缀不认识：' + raw.slice(0, 8) });
    }
    let body;
    try { body = JSON.parse(raw.slice(PREFIX.length)); } catch (e) {
      return Promise.resolve({ state: 'error', code: 'JSON_BROKEN', message: e.message });
    }
    return Promise.resolve(finishDecode(body));
  }

  function finishDecode(body) {
    const eco = window.SC.eco;
    if (!body || typeof body !== 'object') return { state: 'error', code: 'NOT_OBJECT', message: '档不是对象' };
    if (body.env > ENVELOPE_VERSION) {
      return { state: 'error', code: 'ENVELOPE_VERSION_TOO_NEW', message: '档来自更新的客户端（env ' + body.env + '）' };
    }
    const sum = body.sum;
    const copy = Object.assign({}, body);
    delete copy.sum;
    const want = checksum(stableStringify(copy));
    if (sum !== want) {
      return { state: 'error', code: 'CHECKSUM_MISMATCH', message: '校验和不符 ' + sum + '≠' + want };
    }
    if (body.game > window.SC.eco.SAVE_VERSION) {
      return { state: 'error', code: 'GAME_VERSION_TOO_NEW', message: '档业务版本更新（' + body.game + ' > ' + window.SC.eco.SAVE_VERSION + '）' };
    }
    const d = body.data || {};
    let owned;
    try { owned = fromB64url(d.ownedGz || ''); } catch (e) {
      return { state: 'error', code: 'BITMAP_BROKEN', message: e.message };
    }
    const need = window.SC.bm.bytesFor(window.SC.pool.count());
    if (d.ownedGz && !d.ownedRaw) {
      return gunzipBytes(owned).then((u8) => {
        if (!u8) return { state: 'error', code: 'INFLATE_UNAVAILABLE', message: '位图压缩档无法解压' };
        return assemble(body, u8, need);
      });
    }
    return Promise.resolve(assemble(body, owned, need));
  }

  function assemble(body, owned, need) {
    if (owned.length !== need) {
      return { state: 'error', code: 'BITMAP_SIZE', message: '位图长度 ' + owned.length + ' ≠ 期望 ' + need };
    }
    const d = Object.assign({}, body.data);
    d.owned = owned;
    delete d.ownedGz;
    delete d.ownedRaw;
    return {
      state: 'ok',
      envelope: { env: body.env, game: body.game, ts: body.ts, poolCount: body.poolCount, appidHash: body.appidHash },
      data: d,
    };
  }

  /* ---------- 读 ---------- */
  function rawGet(key) {
    try { return window.localStorage.getItem(key); } catch (e) { return null; }
  }

  /* 读存档：localStorage → 镜像 → none
   * 任何 error 都返回 error（fail-closed），调用方必须弹「档坏了，选恢复或重开」。 */
  function load() {
    const t0 = Date.now();
    const cands = [];
    const main = rawGet(KEY);
    if (main) cands.push({ source: 'local', raw: main });
    const bak = rawGet(MIRROR_KEY);
    if (bak) cands.push({ source: 'mirror', raw: bak });

    if (!cands.length) {
      lastResult = { ok: false, source: 'none', error: null, bytes: 0, ms: Date.now() - t0, at: Date.now() };
      return Promise.resolve({ state: 'none' });
    }

    let i = 0;
    const errors = [];
    function tryNext() {
      if (i >= cands.length) {
        lastResult = { ok: false, source: 'error', error: errors, bytes: 0, ms: Date.now() - t0, at: Date.now() };
        return { state: 'error', code: errors[0].code, message: errors[0].message, errors };
      }
      const c = cands[i++];
      return decode(c.raw).then((r) => {
        if (r.state === 'ok') {
          r.source = c.source;
          lastResult = { ok: true, source: c.source, error: null, bytes: c.raw.length, ms: Date.now() - t0, at: Date.now() };
          return r;
        }
        if (r.state === 'error') errors.push({ source: c.source, code: r.code, message: r.message });
        return tryNext();
      });
    }
    return Promise.resolve().then(tryNext);
  }

  /* ---------- 写 ---------- */
  function setDirty(v) { dirty = v !== false; }
  function markDirty() { dirty = true; }

  function saveNow(opts) {
    const o = opts || {};
    if (o.sync) return saveSync(o);
    if (writing) return writing;               // 串行化，避免并发写同一档
    const eco = window.SC.eco;
    const t0 = Date.now();
    writing = encode(eco.snapshot()).then((raw) => {
      /* 这段异步 gzip 期间如果已经发生过同步写（切后台 / 关页），它拿的快照更新，
       * 不能再用这次开始得更早的旧快照把新数据盖回去，直接放弃本次写。 */
      if (syncAt > t0) return false;
      let wrote = false;
      try {
        window.localStorage.setItem(KEY, raw);
        wrote = true;
      } catch (e) {
        lastResult = { ok: false, source: 'local', error: 'QUOTA_OR_DENIED: ' + e.message, bytes: raw.length, ms: Date.now() - t0, at: Date.now() };
        return false;
      }
      dirty = false;
      lastResult = { ok: true, source: 'local', error: null, bytes: raw.length, ms: Date.now() - t0, at: Date.now() };

      // 镜像：TapTap 长期存储优先，退到第二个 localStorage 键
      const mirrorDue = o.mirror || Date.now() - lastMirror > MIRROR_MS;
      if (mirrorDue) {
        lastMirror = Date.now();
        writeMirror(raw);
      }
      return wrote;
    }).finally(() => { writing = null; });
    return writing;
  }

  /* 同步落盘：只在「页面要没了」的场合调用（pagehide / visibilitychange→hidden）。
   * 返回值是 boolean 而不是 Promise —— 调用方在 pagehide 里没机会 await。
   * 写失败不清 dirty，下次还能重试。 */
  function saveSync(o) {
    const eco = window.SC.eco;
    const t0 = Date.now();
    let raw;
    try { raw = encodeSync(eco.snapshot()); }
    catch (e) {
      lastResult = { ok: false, source: 'local', error: 'ENCODE_FAILED: ' + e.message, bytes: 0, ms: Date.now() - t0, at: Date.now() };
      return false;
    }
    syncAt = Date.now();
    try {
      window.localStorage.setItem(KEY, raw);
    } catch (e) {
      lastResult = { ok: false, source: 'local', error: 'QUOTA_OR_DENIED: ' + e.message, bytes: raw.length, ms: Date.now() - t0, at: Date.now() };
      return false;
    }
    dirty = false;
    lastResult = { ok: true, source: 'local', error: null, bytes: raw.length, ms: Date.now() - t0, at: Date.now(), sync: true };
    if (o.mirror) { lastMirror = Date.now(); writeMirror(raw); }
    return true;
  }

  function writeMirror(raw) {
    try {
      const tap = window.tap;
      if (tap && typeof tap.setStorage === 'function') {
        // TapTap 异步接口，失败不影响主存
        try { tap.setStorage({ key: MIRROR_KEY, data: raw }); } catch (e) { /* 忽略 */ }
        return;
      }
      window.localStorage.setItem(MIRROR_KEY, raw);
    } catch (e) { /* 镜像失败不算存档失败 */ }
  }

  /* ---------- 自动保存 ---------- */
  function startAuto() {
    stopAuto();
    timer = setInterval(() => {
      if (dirty && !writing) saveNow();
    }, AUTOSAVE_MS);
    if (typeof document !== 'undefined' && document.addEventListener) {
      document.addEventListener('visibilitychange', () => {
        /* 必须 sync：切后台时页面随时可能被冻结/杀掉，异步 gzip 等不到 */
        if (document.visibilityState === 'hidden' && dirty) saveNow({ mirror: true, sync: true });
      });
    }
    if (typeof window !== 'undefined' && window.addEventListener) {
      /* pagehide 同样必须 sync（刷新/关闭走的就是这里） */
      window.addEventListener('pagehide', () => { if (dirty) saveNow({ mirror: true, sync: true }); });
    }
  }
  function stopAuto() { if (timer) { clearInterval(timer); timer = null; } }

  function clear() {
    try { window.localStorage.removeItem(KEY); } catch (e) {}
    try { window.localStorage.removeItem(MIRROR_KEY); } catch (e) {}
    dirty = false;
  }

  window.SC = window.SC || {};
  window.SC.save = {
    PREFIX, ENVELOPE_VERSION,
    configure, stableStringify, checksum, encode, decode,
    load, saveNow, saveSync, markDirty, setDirty, isDirty: () => dirty,
    startAuto, stopAuto, clear,
    lastResult: () => lastResult,
    setCodec: (c) => { codec = c; },
  };
})();
