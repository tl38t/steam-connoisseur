# Handoff：把设计稿的 312 条里程碑并入当前代码

> 状态：**未实装**。本文只说明怎么改，代码一行未动。
> 代码基准：`D:/steam-connoisseur/`（2026-12-10 从 GitHub `tl38t/steam-connoisseur` 拉下来的 `main`，commit `0dcd5579`）。
> 设计稿：`D:/Steam游戏超级鉴赏家/docs/里程碑-v1.md` + `里程碑-v1.csv`（312 行，旧工作目录名是「超级鉴赏家」）。
> 写本文时核对过：`pool.js` / `save.js` / `bitmap.js` 三个文件两版完全一致，不需要动。

---

## 0. 先说清楚三件事（决定实装方式）

### 0.1 卡池口径已经变了，设计稿所有阈值不能直接抄

| 项 | 设计稿口径 | 当前代码口径 |
|---|---|---|
| 卡池总数 | 181,393 | **173,263** |
| 六档张数（?/N/R/SR/SSR/UR） | 57,222 / 42,869 / 60,571 / 14,419 / 4,843 / 1,469 | **53,726 / 41,433 / 58,227 / 13,683 / 4,506 / 1,688** |
| 类型包 `bytePerPack` | 22,675 | **21,658** |
| 包表 `poolSize` | 181,393 | **173,263** |

原因：昨晚到今早之间暴力剔除规则从 `gore=10,285` 扩到 `gore=18,415`，净少 8,130 款（成人 8,828、擦边 54 不变）。算式：`200,560 − 8,828 − 54 − gore`。

**结论**：CSV 里的 `threshold_cards` 和 `est_draws` 全部作废，实装时按当前池重算。做法见 §2。

### 0.2 当前代码已经有一套里程碑，别推倒重来

代码里的现状（`js/economy.js`）：

| 轴 | 定义位置 | 档位 | 奖励 | 领取写入 |
|---|---|---|---|---|
| 收集里程碑 `COLLECTION_MILESTONES` | `economy.js:91` | 1/5/10/20/40/70/100（7 档） | 卡包（standard/bulk/r/sr/rare/newcard/super） | `milestoneClaimed` 字符串数组 |
| 特殊成就 `SPECIAL_MILESTONES` | `economy.js:146` | 9 条，无百分比或 20/50/100 三段 | **鉴赏点 talentPoints** | 同上 |
| 杂项 `MISC_MILESTONES` | `economy.js:230` | 累计开包/重复卡各 7 档 | 鉴赏点 | 同上 |

展开规则：`collectionMilestones(scope)`（`economy.js:766`）把 7 档按 scope 展开成三套 ID：
- 全局：`id = '1' / '5' / '10' …`
- 稀有度：`id = 'rarity:{tier}:{percent}'`
- 类型：`id = 'type:{typeIndex}:{percent}'`

UI 有三个 tab（`js/ui.js:2122`）：`图鉴 / 特殊 / 杂项`，分别是 `renderCollectionMilestones` / `renderSpecialMilestones` / `renderMiscMilestones`。

**设计稿的 312 条要作为第四套数据挂进去，而不是替换上面任何一套。** 理由：上面三套已经在跑、有存档兼容逻辑（`economy.js:1264` 的 legend 迁移、`:913` 的 weekday/month 旧档兼容），推倒会破坏老档。

### 0.3 存档口径：设计稿的 312-bit 掩码方案**作废**，用现有的字符串数组

设计稿 §六 / §10.4 / §11.3 写的是「新增 312-bit 掩码 = 41 字节」。但当前代码的 `milestoneClaimed` 已经是 `string[]`（`economy.js:293` 初始化、`:1232` 序列化、`:1273` 反序列化），存的是 ID 字符串。

**直接用它**，新成就 ID 用设计稿的 `MS-*` 前缀即可天然隔离，命名空间不会撞：
- 现有 ID：`1` / `rarity:3:40` / `type:7:100` / `special:valve-catalog:20` / `misc:packs:1000`
- 新 ID：`ms:rarity:3:40` / `ms:type:7:100` / `ms:special:MS-C-valve` / `ms:collection:MS-E-civ`

不需要扩 SAVE_VERSION（还是 2），不需要 bit 掩码，不需要 base64 长度变化。设计稿里所有关于「掩码 / popcount / 41 字节」的段落对当前代码无效。

---

## 1. 要装什么

设计稿 `docs/里程碑-v1.csv` 312 行，分三组：

| 组 | 条数 | ID 前缀 | 阈值形态 |
|---|---|---|---|
| 稀有度完成度 | 30 | `MS-R-{?/N/R/SR/SSR/UR}-{10/20/40/60/100}` | 该档收齐 X% |
| 类型包完成度 | 200 | `MS-T-{包id}-{10/20/40/60/100}` | 该包收齐 X% |
| 特定合集（隐藏成就） | 82 | `MS-C-*`(12) / `MS-E-*`(43) + `MS-e-*`(1) / `MS-X-*`(26) | 收齐白名单全部 |

**总数核对（去重后）**：CSV 数据行 **312** = 稀有度 30 + 类型 200 + 特定合集 82。
合集 82 里有个坑：系列合集是 `MS-E-` 43 条，另有**第 44 条是小写 `MS-e-mgs`**（合金装备，`tools` 脚本当年大小写不一致留下的）。任何用 `MS-E-` 前缀做的正则/过滤都会漏掉它——白名单表同理，必须用 `MS-[eE]-` 或大小写不敏感匹配。白名单 82 组、548 个 appid 出现项（507 个唯一）。

去重删除 9 个被更大合集完整包含的子项：`MS-C-hl/portal/l4d/cs`、`MS-E-hk/isaac/bg/spider/jedi`。

奖励梯度（CSV 的 `reward` 列已填好，按 D 档 1/2/4/8/16 个标准包）：

| 档 | 条数 | 每条标准包 | 小计 |
|---|---|---|---|
| D1 | 44 | 1 | 44 |
| D2 | 51 | 2 | 102 |
| D3 | 120 | 4 | 480 |
| D4 | 35 | 8 | 280 |
| D5 | 62 | 16 | 992 |
| 合计 | **312** | — | 1,898 |

D 档分布 44/51/120/35/62 加起来正好 312，与设计稿一致。这套数值是基于旧池算的，**包数可沿用，但难度档位建议随新池重算**（见 Step 1）。

---

## 2. 实装步骤（按依赖顺序）

### Step 1 — 重算阈值（数据层，先做）

用当前 `game/data/pool_core.json`（173,263 款）逐卡重算六档；用 `pack_runtime.js` 的位图重算 40 包置位数。生成一份新的清单文件（比如 `data/milestones.json`），每行字段：

```
id, group, name, threshold_pct, threshold_cards, total, difficulty, reward_packs, reward_prod
```

- `threshold_cards = ceil(total × pct / 100)`，pct 取 10/20/40/60/100
- `difficulty` 按设计稿 §四 的等抽取量分档 D1<2.5万 / D2 2.5–7万 / D3 7–20万 / D4 20–100万 / D5≥100万（抽数也要按新池重算）
- `reward_packs = {D1:1,D2:2,D3:4,D4:8,D5:16}`，`reward_prod = 1`（每条 +1% 产能）
- 合集行的 `threshold_cards = 白名单款数`、`total = 白名单款数`

产出同时生成 `data/milestones.js`（`<script src>` 注入形态，运行协议是 `file://`，不能 fetch，见 `js/pool.js` 顶部注释）。格式照抄 `data/cn_bit.js`：`(window.__MILESTONES__=window.__MILESTONES__||{}).defs="…JSON 字符串…";`

### Step 2 — 校验合集白名单（关键，不能跳过）

设计稿的 82 组合集白名单是在**旧池 181,393** 上确认「每个 appid 都在池内」的。新池剔除了 8,130 款，**必然有 appid 掉出池**。

从设计稿 §10.3 / §11.2 / §13.2 的表格提取白名单（共 82 行、548 个 appid 出现项、507 个唯一），逐个过 `POOL.idxOfAppid(appid)`：
- 掉出池的 appid → 按设计稿 §10.4 的规则**冻结该成就**（`available:false`，不显示也不判定），**不要静默减分母**
- 参考现成实现：`economy.js:863` 的 `specialMilestones()` 里 `available = games.every(g => g.available)` 就是这么写的，直接复用

> 已知会命中的：设计稿里 Valve 全集写的是池内 24 款（旧口径），新池如果又剔了几款，必须重数。用户自己的两款 `5193380` / `5568210` 是新加的，要确认在新池里还在。

### Step 3 — 数据层：新增定义和判定（economy.js）

新增常量（放在 `MISC_MILESTONES` 之后，`economy.js:242` 附近）：

```js
const MS_DEFS = [];  // 从 window.__MILESTONES__.defs 解析，attach() 里填充
```

新增三组函数，仿照现有 `collectionMilestones` / `specialMilestones`，但 ID 加 `ms:` 前缀：

1. `msCollectionMilestones(scope)` — scope 为 `rarity:N` / `type:N`，读 `rarityCnt[tier]`（`economy.js` 已有）和 `PK.ownedStats().tag[index]`（`packs.js:105` 已有）作 currentCount，与 `threshold_cards` 比。
2. `msSpecialMilestones()` — 白名单 appid → `POOL.idxOfAppid()` → `hasOwned(index)`；按 `economy.js:878` 的模式算 available。
3. `claimMsMilestone(id)` — 校验 unlocked + 未领取，发标准包进 `state.packInventory.standard`，并把 ID 推进 `state.milestoneClaimed`。**复用 `claimCollectionMilestone` 的写法**（`economy.js:835-862`）。

在 `window.SC.eco` 导出块（`economy.js:1388`）追加这三个函数。

### Step 4 — 产能 +1%（economy.js:497-503）

当前公式：

```js
function prodMul() {
  const lvMul = 1 + 0.01 * (T().levelFromXp(xp) - 1);
  const talentMul = 1 + 0.015 * (t ? (t.prod || 0) : 0);
  return lvMul * talentMul;
}
```

改成乘第三项：

```js
const msMul = 1 + 0.01 * (state && state.msClaimedCount ? state.msClaimedCount : 0);
return lvMul * talentMul * msMul;
```

- `msClaimedCount` = `milestoneClaimed` 里 `ms:` 前缀的 ID 数量，**内存计数器**，发放时 `++`，读档时从数组 filter 一次初始化（放 `restore()` 里，`economy.js:1240`）。
- **不要**用 bit 掩码 popcount（设计稿 §8.1 的口径在当前代码不适用）。
- 只改 `prodMul()` 一处；`coinsPerSec()`（`:503`）是唯一产能入口，在线 `creditOnline`（`:1043`）和离线 `settleOffline`（`:1132`）都调它，自动继承。
- 不封顶。全达成 = 1 + 0.01×312 = **4.12×**（与设计稿一致）。注意已有两个乘区：等级 +1%/级、天赋钞能力 +1.5%/级，这三个是**相乘**关系，不是相加——满级+满天赋+全成就会非常高，实机标定后考虑 `Math.min(msCount, 100)`。

### Step 5 — UI（ui.js + index.html）

`renderMilestones()`（`ui.js:2122`）的 sections 数组加第四项：

```js
{ id: 'batch', label: '成就·批量' }   // 名字待定，别叫「里程碑」以免和现有三个 tab 混
```

新增 `renderMsMilestones(panel)`，结构复用 `renderSpecialMilestones`（`ui.js:1933`）：
- 二级分组：稀有度轨 / 类型轨 / 合集（合集再按 `MS-C / MS-E / MS-X` 三组）
- 每个 track 一个可折叠 `<section class="ms-special-track">`，展开显示达成清单
- 进度条复用 `appendMilestoneLine`（`ui.js:1850` 附近）——它有 `wide` 分支（n>12 横向滚动），40 包 × 5 档正好用得上
- 奖励标签：`appendMilestoneLine` 里已支持 `m.talentPoints` 和 `m.rewards` 两种；新成就走 `rewards: {standard:N}`，不用改这段

`index.html` 不用加新 CSS，现有 `.ms-*` 样式（`:358-397`）够用。

### Step 6 — 存档兼容

`SAVE_VERSION` 保持 2，不加字段。`milestoneClaimed`（`economy.js:293` / `:1232` / `:1273`）直接存 `ms:` 前缀 ID，老档没有这些 ID 就是全部未领取——**但老档玩家的收集进度已经在，首次打开会一次性满足大量成就**，这是预期行为（设计稿 §8.1 老档口径），不要做成「只结算新档」。

翻译：老玩家一进游戏可能瞬间解锁几十条，`+N%` 产能立刻生效，不追溯补历史收益。

---

## 3. 验证清单（实装后逐条确认）

| # | 检查 | 方法 |
|---|---|---|
| 1 | 白名单 82 组、appid 全部在 173,263 池内或已标记冻结 | 脚本遍历 `POOL.idxOfAppid()` |
| 2 | 六档阈值与 173,263 逐卡重算一致 | 脚本对账 `sum(六档)==173263` |
| 3 | 40 包置位数与 `pack_runtime.js` 位图一致 | 脚本 AND popcount |
| 4 | 领取防重：同一 ID 二次 claim 返回 `reason:'claimed'` | 单测或 console |
| 5 | 老档加载不崩、一次性补发、`msClaimedCount` 初始化正确 | 造一份 `milestoneClaimed:[]` 的存档 |
| 6 | `+1%` 只作用于被动产币，不改包价/退款/展示位卡价 | 对比 `coinsPerSec()` 前后 |
| 7 | `file://` 下 `data/milestones.js` 能被 `<script src>` 注入，不报 CORS | headless Chrome 直开 `index.html` |
| 8 | 312 条 ID 无重复；`ms:` 前缀与现有 ID 命名空间无交集 | 脚本 |

> 本机验证注意：headless Chrome 加 `--user-data-dir=<临时目录>`，避免污染真实 localStorage 存档。

---

## 4. 待用户决策（实装前最好拍板）

1. **重复子合集已清理**：删除 9 条被更大合集完整覆盖的成就，CSV 现为 312 条数据、82 个特殊合集；系列 ID 仍需兼容小写前缀 `MS-e-mgs`（§1.1）。
2. **第 4 个 tab 的命名和位置**——放在馆主页现有三 tab 之后，还是独立入口？
3. **60% 档**：设计稿有，现有代码是 70% 档。两套并存会不会让玩家困惑？（建议：新轴叫「批量成就」，与现有「图鉴里程碑」视觉上明确分开）
4. **产能上限**：`min(msCount,100)` 还是不封顶？现有等级/天赋已经是乘区，叠加后可能过高。
5. **D5 标准包 ×16 在终局几乎全是重复卡**（净收益仅 96 币退款）——设计稿 §九第 8 条给了备选「稀有包×1 + 标准包×8」，要不要用？
6. **合集里的「音速工业」两条**（用户自己的游戏）：确认 `5193380` / `5568210` 在新池里还在，否则成就冻结。

---

## 5. 产物索引

| 文件 | 内容 |
|---|---|
| `D:/Steam游戏超级鉴赏家/docs/里程碑-v1.md` | 设计全文（§四奖励、§六存档、§10/11/13 白名单） |
| `D:/Steam游戏超级鉴赏家/docs/里程碑-v1.csv` | 312 行清单，reward 已填 |
| `D:/steam-connoisseur/js/economy.js` | 里程碑定义(91/146/230)、判定(766/863/954)、领取(835/941/978)、产能(497)、存档(1209/1240) |
| `D:/steam-connoisseur/js/ui.js` | tab 切换(2122)、合集渲染(1933)、进度条(1850) |
| `D:/steam-connoisseur/js/packs.js` | 标准包定义(131)、ownedStats(105)、类型位图(51) |
| `D:/steam-connoisseur/data/pool_meta.js` | 当前池 173,263 的权威口径 |
