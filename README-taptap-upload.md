# H5 小游戏上架包

## 通道

TapTap **H5 小游戏**（不是「小游戏 VM」）。

- **包结构：顶层单文件夹 + 内部任意多文件多层级**（已由两个上线项目实证，见下）
- 运行协议：**`file://`**。因此 `fetch` / `XMLHttpRequest` 读包内文件会被 CORS 拦，**`<script src>` 同目录放行**
- 运行环境：普通浏览器环境，有 DOM / CSS / Canvas
- 包体上限：**300MB**（EVE-IDLE 构建脚本 `MAX_BYTES`）

### 实证（2026-12-08 直接查已上线包，非推测）

| 项目 | 包 | 条目数 | index.html | 外部引用 |
|---|---|---|---|---|
| SHELLBREAK Ver1.5.0 | 145MB | 630 | 40KB | 5 个：`app.min.js` / `css/app.min.css` / `locales/*.min.js` / `assets/brand/*.jpg` |
| EVE-IDLE rc145 | 25MB | 1144（最深 6 层） | 199KB | 146 个：`./css/base.css?v=27`、`./js/core/runtime.js?v=3`… |

两者都是 `顶层目录/index.html` + 相对路径引用大量 CSS/JS/图片/音频。
**结论：多文件完全支持，不需要拼成单文件。** 原先「单文件零外部引用」的约束是错的（来自其他平台的印象），已作废。

协议为 `file://` 的另一条证据：`SHELLBREAK src/redeem.js:89` 注释「`crypto.subtle` 在非安全上下文（`file://` / 普通 http）下不可用」。

## 代码结构（地基已落地，见 `docs/地基-落地-v2.md`）

| 文件 | 职责 |
|---|---|
| `js/pool.js` | 卡池访问层，**全项目唯一取数入口** |
| `js/bitmap.js` | 位图：收集状态、筛选叠加、取第 k 个 |
| `js/packs.js` | 卡包定义与抽取（不管币） |
| `js/economy.js` | 币、产能、展示位、批量开包、离线结算 |
| `js/save.js` | 存档编码、校验、分级落盘、自动保存节流 |
| `js/disc.js` | 光盘绘制层。程序化绘制 + **贴图层**（`SC.disc.setSkin(url)` 换统一贴图，加载失败自动回落） |
| `js/ui.js` | 4 tab 主界面（首页三块：精选和推荐 / 折扣与活动 / 最近获得）、卡片详情浮层、图鉴增量加载、卡包袋绘制 |
| `img/disc/` | 已启用的六档 WebP 光盘贴图（Q/N/R/SR/SSR/UR）。TapTap 打包必须包含 `img/`；漏打会回退到程序化绘制 |

`data/` 是 `tools/build-pool-split.cjs` 的产物，**不要手改**：改源数据 `../data/pool_v2.json` 后重跑构建。

## 卡池数据加载：`<script src>` 注入

因为运行协议是 `file://`，**不能用 fetch**。每段数据同时产出两份：

| 文件 | 用途 |
|---|---|
| `pool_core.js` | ★ 运行时加载。内容 `(window.__POOL_SEG__=…).core="<转义 JSON>"` |
| `pool_core.json` | 明文，给 Node 工具与人工排查，不参与运行时 |

`pool.js` 的 `defaultLoader` 按环境三级选择，**代码一行不改**：

1. `window.__POOL_SEG__[key]` 已有值 → 直接命中（单文件包 / 已加载过）
2. 有 `document` → **注入 `<script src>`**（TapTap H5 走这条）
3. 都没有 → `fetch` 兜底（Node / HTTP 环境）

为什么是「字符串常量 + `JSON.parse`」而不是直接写字面量对象：后者要走完整 JS parser，实测 **77ms**；前者走 V8 快速路径，实测 **下载 41ms + parse 13ms = 首屏 54ms**，快 6 倍。

体积（gzip）：core 1.55MB + names 1.92MB + img 0.14MB = 3.61MB（整体 4.34MB 的 83%，分段各自压缩更优）。
**首屏只需要 core（1.55MB）**，names 与 img 后台加载。

实测（headless Chrome，**不带** `--allow-file-access-from-files`，即模拟真实容器）：

| 阶段 | 耗时 |
|---|---|
| core 下载 + `JSON.parse` | **54ms**（浏览器 59.5ms） |
| names 下载 + 建 offset | 35–41ms |
| img 下载 | 3–6ms |
| 全部就绪 / heap | **94ms / 22MB** |

## 打包

```bash
node ../tools/build-pool-split.cjs   # 重建分段卡池（改过源数据后必跑）→ .json 与 .js 双份
node tools/pack_h5.cjs               # 产出 TAPTAP-H5-OUTPUT/steam-card-taptap-vX.Y.Z.zip
```

包结构照抄 EVE-IDLE：`zip 顶层单文件夹 steam-card/`，其下 `index.html` + `js/` + `data/` + `css/`。
`pack_h5.cjs` 需要校验：

1. 所有 `src=` / `href=` 都是**包内相对路径**（不要求零外部引用，但禁止 http(s) 外链到自建资源）
2. 引用的每个文件**真实存在于包内**（漏打是最常见的事故，EVE 用「静态资源引用对账」拦这一类）
3. `data/pool_core.js` 已存在且语法可解析
4. 写盘后真解压回读，SHA 与源文件一致

## 自检

```bash
node ../tools/test-bitmap.cjs   # 位图正确性 42 项 + 性能
node ../tools/test-boot.cjs     # 端到端 63 项：加载→开局→开包→存档→坏档→离线→全周期
node ../tools/calib_v3.cjs      # 节奏标定
node ../tools/progress.cjs      # 进度曲线实测
```

浏览器冒烟：`dev-smoke.html`。headless Chrome 直接开 `file://` **不需要任何 flag**（`<script src>` 同目录放行是浏览器默认行为），这也就顺带验证了真实的 TapTap 环境。

## 登录

不接显式 `tap.login()`。SHELLBREAK 上线包 0 处 login，EVE-IDLE 只在联盟页触发。
纯本地抽卡收藏靠平台自动登录态即可；将来要做账号级跨设备同步时再接。

## 存档

- 主存 `localStorage`，镜像 `tap.setStorage`（TapTap 只承诺它长期保留，`localStorage` 会随容器清缓存蒸发）
- 格式 `SC2.<JSON>`，位图单独 gzip 后 base64 → 半满时 33.8KB，满载 1.2KB
- 双版本号 + 稳定序列化 checksum，坏档 fail-closed（`CHECKSUM_MISMATCH` / `GAME_VERSION_TOO_NEW` / `BITMAP_SIZE`）
- **卡池增删游戏必须做存档迁移**：`appidHash` 变了 `restore()` 会抛错，不会静默清空

## 待办

- 上架标题未定（「超级」踩广告法禁词、「steam」是 Valve 商标）
- 正式上线需要小游戏前置备案；不涉及内购则无需版号

## 首页结构（照 Steam 手机版 App）

顶栏（logo + 搜索）→ 导航行**图鉴 / 钱包 / 鉴赏家等级** → 开包页三块：

| 区块 | 内容 | 说明 |
|---|---|---|
| **精选和推荐** | 当前选中包的大卡包 + 包名 + 两行数据 + 「开启一包」 | 按钮永远可点；币不够只变暗，点了报「还差 N 币，约 M 分钟后够」 |
| **折扣与活动** | 六种包的竖式卡包横滑 | 右上角 `×N` = 一包张数；包名/单价在卡下方，同层不写第二遍 |
| **最近获得** | 最近 6 张卡 | 点卡开详情浮层 |

卡包美术是 `ui.js:paintPackBag(cv, id, W, H)` 程序化画的竖式软包装（金属箔 + 锯齿封口 + 中央徽记），
**尺寸参数化**，小卡 96×132 与精选位大包 96×138 共用一套代码。徽记按包类型区分：
标准=单光盘 / 大量=三盘叠 / 中文=红印章「中」/ 优质=星 / 精选=星+三段环 / 稀有=钻石。
袋上**不写任何文字**，包名交给 DOM。

## 图鉴页

从上到下：筛选 chips（全部 / 未收集 / 已收集）+ 排序下拉 → 六档稀有度统计条（点一下按档筛选，
再点取消）→ 增量加载的卡片网格（首屏 60 格，滚到底再 +60）。

排序四档，默认「上架顺序」：

| 排序 | 依据 | 说明 |
|---|---|---|
| 上架顺序（默认） | 卡池下标升序 = appid 升序 | 和卡池数据同序，最稳 |
| 价格高→低 | `price` 降序，同价按 appid | 免费卡（¥0）沉底 |
| 最新上架 | 发售日期降序 | **只认已经发售的日期**；未发售（rel 在今天之后，池里 16,401 条）与无日期（53,527 条）一律沉底。卡面右上角加年份角标 |
| 稀有度优先 | 档位降序，同档按价格降序 | 档位是「评测档与价格档取高」后的结果 |

排序做在 `ui.js:buildList()`（列表构建层），不是渲染层 —— 增量加载要继续按同一顺序追加。
搜索命中上限 200 条：默认排序时命中满 200 即停（顺序就是 appid 序，前 200 条即正确结果）；
换成其它排序时先收全命中再排再截断，否则只是「按 appid 排的前 200 个命中」内部排序。
排序偏好存在 `localStorage['sc.ui.sort']`，不进存档（换排序不该让存档变脏）。
