# CUSTOM_CHANGES — 本仓库的自定义改动登记表

> **用途**：这个仓库是 MusicFree **1.0.1** 官方版（v1.0.0 定制版 + 官方 1.0.1 融合）+ 一堆本地定制。
> 上游每次发新版本，都可能把这些文件重写或整个目录删掉（1.0.0 就删过 `core/changeSource/`）。
> **合并上游之前，先对照本表逐条核对**，缺哪个补哪个，不要凭记忆。
>
> 最后更新：2026-12-06

---

## 0. 合版必读：上游已经删过的东西

上游 1.0.0 相对 0.6.x/beta 删掉了以下内容，本仓库全部重新实现过，**合版时极易丢失**：

| 被上游删掉 | 本仓库的替代实现 |
|---|---|
| `src/renderer/mainWindow/core/changeSource/` 整个目录 | 已重建（见 C2） |
| `trackPlayer.tryAutoChangeSource` / `replaceWith` | 已重建（见 C2） |
| `playQueue.replaceAt` | 已补回（见 C2） |
| 右键菜单「换源」入口 + `ChangeSourceModal` | 已重建（见 C3） |
| 配置项 `playMusic.autoChangeSource` | 已补（见 C2） |

> 2026-12-06 融合官方 1.0.1 时已据此逐条核对，上表 5 处**全部保留**；1.0.1 没有再删这些能力。

---

## 合版记录：v1.0.0 → v1.0.1（2026-12-06）

**为什么不能直接 merge**：本仓库历史重建过，与 upstream 没有共同祖先，
`git merge v1.0.1` 会变成无关历史合并（merge-base 为空）。改用补丁方式：

```bash
git fetch upstream --tags
git diff upstream-v1.0.0 v1.0.1 > /f/Download/workFiles/upstream-1.0.1.patch
git apply --3way --check /f/Download/workFiles/upstream-1.0.1.patch   # 先看冲突面
git apply --3way /f/Download/workFiles/upstream-1.0.1.patch           # 142 文件应用，6 个冲突
```

**6 个冲突文件与处理**（全部是"两边各加了功能"，一律双方保留）：

| 文件 | 我方 | 上游 | 处理 |
|---|---|---|---|
| `renderer/mainWindow/core/trackPlayer/index.ts` | `recordLineage` import、`replaceWith` 修复、`ended` 试听截断识别 | `setupLyricClock` import/调用、音质切换、`resolveSourcePreferLocal` | 两行 import 都留；其余自动合并。`resolveSource` 换成新实现，但不传 `opts` 时仍直接 `fetchFromPlugin()`，**换源链路行为不变** |
| `components/business/SongTable/index.tsx` | 音柱 + `isActiveMedia`（C4） | `sortable` / `indexLabelRef` 可排序序号 | render 合并：非播放行用上游序号，播放行用音柱；`sortable: enableSort` 保留 |
| `infra/themepack/preload/main.ts` | veil 遮罩接口 | `findLegacyThemes` 等旧主题兼容 | 两处 import + 两处导出都保留 |
| `infra/themepack/renderer.ts` | `getVeilSetting` / `setVeilSetting` | `findLegacyThemes` | 两个方法都保留 |
| `renderer/common/kvStore.ts` | `player.sourceLineage` | `migration.v1OrderFixed` | 两个键都保留 |
| `README.md` | 定制版文档 | 官方 README | `git checkout --ours README.md` 保留我方，再手工补融合说明 |

**融合后逐项核对**（不要跳过）：

- C1~C10 关键标记全在：`trial-truncated` / `sourceLineage` / `replaceMusicItemInSheets` /
  `getVeilSetting` / `fade` / `neteaseDaily` / `backup_by_r2` / `song-table__playing`
- 上游新功能全落地：`setupLyricClock` 已在构造函数 235 行调用、`resolveSourcePreferLocal`、
  `legacyOrderFix` / `migration.v1OrderFixed`、`findLegacyThemes`、`normal.reduceEffects`
- 语言包 `zh-CN` / `en-US` / `zh-TW`：我方文案 **0 丢失、0 被改**，上游新增 16 个 key（歌词音译、批量安装）
- `package.json` 依赖 **新增 0 / 删除 0 / 版本变 0**；`@dnd-kit` / `tinykeys` / `lucide-react` 本来就在，
  `node_modules` 齐全，无需 `npm install`
- `package.json` 版本自动变成 `1.0.1` → 与官方远端 `release/version.json` 一致，**更新提示不再弹**

**踩的坑**：

1. `SongTable` 里上游新增的 Shift+Click 逻辑用了 `isSameMedia`，但 --3way 把它的 import 丢了，
   `tsc` 报 `Cannot find name 'isSameMedia'`。补 `import { isSameMedia } from '@common/mediaKey'`。
2. 我方调试钩子原写法 `typeof window !== 'undefined' && location.protocol === 'http:'`，
   Node 测试环境注入了 `window` 却没有 `location` → `lyricManager.test.ts` 崩
   `ReferenceError: location is not defined`。5 处钩子统一加 `typeof location !== 'undefined'` 保护
   （`neteaseDaily` / `pluginManager` / `changeSource` / `trackPlayer` / `sourceLineage` 的 renderer 侧）。
   打包版不受影响，但这是真实的健壮性缺陷，顺手修掉。

**验证**：`npx tsc --noEmit` 通过、`npx eslint`（改动文件）通过、`npm test` **215/215 通过**、
`npm run package` 产出并启动验证无 `Integrity check failed`。

**口径变更**：对账基线从 `upstream-v1.0.0` 改为 **`v1.0.1`**（老 tag 保留）。
README 的差异数字已按新基线重算。下次合并上游新版，仍先读本表第 0 节逐条核对。

---

## C1. 主题壁纸遮罩（亮度 + 毛玻璃）

- `src/infra/themepack/preload/veil.ts` — `applyVeil` / `removeVeil` / `readVeilSetting` / `setVeilSetting`
- 主题广场里对应两个滑块。层级：`iframe` → `#themepack-veil`（dim + glass 两层）→ `#root`
- 要点：遮罩挂在 `#root` **之下**，否则会把 UI 一起压暗

## C2. VIP / 试听自动换源（核心功能）

| 文件 | 改动 |
|---|---|
| `src/renderer/mainWindow/core/changeSource/index.ts` | **新增**。`findPlayableReplacement` / `isVipOrTrial` / `scoreMatch` / `TRIAL_DURATION_MAX = 60` |
| `src/renderer/mainWindow/core/trackPlayer/index.ts` | `replaceWith`、`tryAutoChangeSource`、`handlePlayError` 接管、`timeUpdate` 试听检测、`currentFullItem`（完整曲目数据，slim 会丢 `fee`）、`loadSeq` 竞态保护 |
| `src/renderer/mainWindow/core/trackPlayer/playQueue.ts` | 补回 `replaceAt(index, item)` |
| `src/infra/playlist/common/constant.ts` | `PLAY_QUEUE_REPLACE`、`REPLACE_MUSIC_IN_SHEETS` |
| `src/infra/playlist/main/{index,queries}.ts` | 队列原地替换（保留 sort_order）、换源结果写回所有本地歌单（排除播放队列/已下载） |
| `src/infra/playlist/{preload,renderer}.ts` | 对应桥接：`playQueueBridge.replace`、`replaceMusicItemInSheets` |
| `src/infra/appConfig/common/defaultAppConfig.ts` + `src/types/infra/appConfig/index.d.ts` | 配置项 `playMusic.autoChangeSource`（默认 true） |
| `SettingPage/sections/PlaybackSection.tsx` + `res/lang/*.json` | 设置页开关 + 三语言文案 |

**关键设计（改之前先看，容易踩）**

1. 插件搜索**并行**（`Promise.all`）。串行时要 10.9s，并行 1.4s
2. 成功判定不看 `Playing` 事件，而是等 `progressAtom` 的 `duration > 60`，避免"换了但其实是试听"被误判成功
3. `isVipOrTrial(item, realDur, metaDur)`：真实 30s 但元数据也是 30s → 真短歌，**不换**；元数据 200s 实际 30s → 试听，换
4. 候选失败用 `autoChangeTried: Map<key, Set<candidateKey>>` 记录并轮换，**不要做成永久黑名单**（曾经做过，导致后面再也换不了）
5. 换源有 6 秒冷却（`autoChangeLastAt`），避免整首循环触发
6. `replaceWith` 内捕获 `loadSeq`：切歌后不回滚、不污染新队列
7. **试听流的 `duration` 不可信（2026-12-06 修）**：Z·网易云等源的试听片段，
   容器头写的是完整时长（`audio.duration` 报 200+ 秒），但音频数据只到 30/31/49 秒。
   此时 `timeUpdate` 里的 `isVipOrTrial(cur, progress.duration, cur.duration)` 两个参数
   拿到的都是"完整时长"，判定必然失败，于是试听曲被当成正常曲播完就切歌。
   补法：在 `ended` 处理里判断「断点 `currentTime <= TRIAL_DURATION_MAX` 且
   元数据时长 `> TRIAL_DURATION_MAX`」→ 走 `handlePlayError` 自动换源。
   真实短歌两个值都小，不会误判。

## C2 修复：换源卡住 / 暂停 / 时长变 `--:--`（2026-12-10，custom.13.1）

**现象**：听每日推荐时，VIP 歌自动换源卡住、直接暂停、时长显示 `--:--`；
手动切一下歌就恢复。

**根因链**（三处叠在一起）：
1. `tryAutoChangeSource` 在 `AUTO_CHANGE_COOLDOWN`(6s) 冷却期内**直接 return false**
2. 上层 `handlePlayError` 把 false 当「播放失败」→ `resetProgress()` + `consecutiveErrors++`
3. 冷却期反复报错，3 次达到 `MAX_CONSECUTIVE_ERRORS` → **Paused**
4. `resetProgress()` 把 `duration` 设成 `Infinity`，
   `formatDuration()` 遇非有限值返回 `'--:--'` → **时长消失**
5. 手动切歌 → `loadSeq` 变化、`consecutiveErrors` 归零 → 恢复

**改法**
- 冷却期不再返回失败，改为**接管**：立即设 `Buffering` + `scheduleAutoChangeRetry()`，
  `return true` 告诉上层「已处理」
- 新增 `autoChangeRetryTimer`，延迟到冷却结束再试；只对当前歌生效，切歌即作废
- `handlePlayError` 开头加 `if (this.autoChanging) return;`，换源流程内的错误不重复计数
- `resetProgress(keepDuration = false)`：换源 / 续播传 `true` 保留已知时长，
  只有切歌才清成 `Infinity`

**教训**：「冷却中」不等于「播放失败」。把内部节流当成失败往上报，
会让上层的「连续错误 → 暂停」保护机制误触发。

## C3. 手动换源（右键菜单）

- `components/business/modals/ChangeSourceModal/`（tsx + scss，**新增**）
- `components/business/modals/registry.ts` — 注册 `ChangeSourceModal`
- `components/business/contextMenus/MusicItemMenu.tsx` — 信息头下加「换源」（`RefreshCw`，本地歌曲不显示）
- `res/lang/*.json` — `change_source.*`（11 个 key）
- 坑：`Artwork` 用内联 style 定宽高，**必须传 `size="sm"`**，改 CSS 无效
- 坑：React 19 下 JS 合成 click 点不动按钮，自动化验证要用真实鼠标事件（CDP `Input.dispatchMouseEvent`）
- 坑 3（2026-12-06 修）：**`trackPlayer.replaceWith` 的返回值曾被误用**。原来目标不是当前播放曲目时，
  它先 `playQueue.replaceAt` 改了队列，再 `return false`；`ChangeSourceModal` 把 `false` 当失败直接
  return，**跳过了写回歌单那一步** —— 表现为「在『我喜欢』里换源，只有播放列表变了，歌单里还是旧源」，
  还误弹「换源失败」。更糟的是目标不在队列时会被设成 currentMusic 并开始播放。
  现在 `!isCurrentTrack` 直接走「只替换队列项 → 返回 true」，播放器不动，调用方照常写回歌单。
  **自动换源不受影响**：它调用前已确认 `isCurrentMusic`，永远走当前曲目分支。
- 坑 4（2026-12-06 custom.6 修）：顶部插件源标签原用 `overflow-x: auto` 且把滚动条
  高度设为 0（`::-webkit-scrollbar { height: 0 }`）。源一多后面的标签被挤出可视区，
  既看不到滚动条，鼠标滚轮在那块区域也只会滚下面的歌曲列表 —— 表现成「显示不全」。
  改成 `flex-wrap: wrap` 自动换行，所有源一眼可见；标签占多行时由 `.modal__body` 自行纵向滚动。
- 写回链路（`REPLACE_MUSIC_IN_SHEETS`）本身没问题，已在歌单库副本上单测：
  「我喜欢」1785 → 1785 条、旧条目删除、新条目写入、`sort_order` 保持不变。

## C4. 歌单「正在播放」高亮 + 跳动音柱

- `components/business/SongTable/index.tsx`：序号列渲染三段 `<i />` 音柱；根节点按播放状态加 `is-player-paused`
- 坑：**行是 memo 的**，把 `is-active` 写在行组件里会读到旧状态（表现为"点别的歌音柱才跳"）。必须由表格根节点类名 + CSS 控制

## C5. 换源血缘（列表高亮不断裂）

- `core/trackPlayer/sourceLineage.ts`（**新增**）、`src/renderer/common/kvStore.ts` 增加 `player.sourceLineage`
- `SongTable` 用 `isActiveMedia(row, current, lineage)` 代替裸 `isSameMedia`
- 写入点：`tryAutoChangeSource`（替换前）、`ChangeSourceModal`（手动替换前）
- 规则：链式换源 A→B→C 归到**最初的原歌 A**；换回原歌时清掉整条链；上限 300 条
- 原因：每日推荐/排行榜/搜索结果的数据不会跟着换源变，靠 platform+id 判高亮会断

## C6. 播放 / 暂停淡入淡出

- `core/trackPlayer/audioController.ts`：`FADE_IN_MS = 280`、`FADE_OUT_MS = 220`、`_targetVolume`、`_fadeToken`
- 坑 1：`applyVolume` 的「静默 120ms」**只给淡入淡出的中间帧用**；`setVolume`（用户拖音量条）必须清掉静默，否则受控滑块不更新、会回弹
- 坑 2：切歌/换源/`prepareTrack`/`reset` 都要 `cancelFade()` + 恢复目标音量，否则新歌从 0 音量开始且没有 play 调用 → 静音
- 坑 3：淡出中途点播放要检测 `volume < target - 0.01` 并反转淡回，否则会被当成"已在播放"直接 return
- 坑 4（2026-12-06 修）：**淡入淡出不能只靠 `requestAnimationFrame`**。页面不可见时 Chromium
  直接停掉 rAF 调度 → 音量永远停在 `applyVolume(0)` 那一步 → 最小化后自动切歌完全没声音，
  切回窗口才恢复。同理被完全遮挡时也会停摆（此时 `visibilityState` 仍是 `visible`）。
  三层修法：
  1. `visibilitychange` → `hidden` 时 `finishFade()` 立刻结算到目标值并补 `onDone`
  2. `startPlayback` / `pause` 在 `hidden` 时跳过淡入淡出，直接设音量 / 直接 `audio.pause()`
     （不这么改，后台按暂停时淡出走不完，`audio.pause()` 永远不执行，歌反而停不下来）
  3. `fadeVolume` 里挂 `setTimeout(duration + 200)` 兜底，任何原因导致 rAF 不跑都能落值
- 坑 5：主窗口 `webPreferences.backgroundThrottling: false`（`windowManager.ts`）。
  音乐播放器最小化后本就该继续正常调度，关掉节流能同时解决 rAF 停摆和计时器降频。

## C7. 网易云每日推荐 + 登录

| 文件 | 说明 |
|---|---|
| `src/infra/neteaseDaily/main.ts` | weapi（AES-128-CBC 双重 + RSA）实现；登录窗口 900×760；`MUSIC_U` 轮询 800ms 自动关窗；`/weapi/v3/discovery/recommend/songs` |
| `src/infra/neteaseDaily/{common/constant,preload,renderer}.ts` | IPC / 桥接 / atom |
| `pages/NeteaseDailyPage/` | 页面 |
| 路由与入口 | `routes.ts` 加 `NeteaseDaily: 'netease-daily'`、`router.tsx` 注册、`Sidebar` 在线分组首位 |
| 挂载 | `src/main/index.ts` 加 `neteaseDaily.setup()`、`src/preload/main.ts` 加 import |
| 缓存 | `userData/netease-daily.json`（cookie、昵称、当天推荐、历史归档） |

## C7 改进：网易云插件识别改成通用打分（2026-12-10，custom.13.2）

**问题**：每日推荐拉回来后，每首歌要标一个 `platform`，播放时靠它找插件解析音源。
原实现只硬匹配两个名字：

```ts
for (const candidate of ['Z·网易云', 'netease']) { ... }
```

社区插件的命名五花八门，只认这两个会漏。

**调研到的真实命名**（从三个插件源抓的）：

| 来源 | platform 值 |
|---|---|
| 本机已装 | `Z·网易云`、`netease` |
| lukaizj/musicfree-plugins | `网易云音乐` |
| qwerwhr/musicfree-plugins | `网易云`、`网易云音乐`、`网易云电台` |
| imwzh.com | 无单独网易云插件（只有聚合源） |

`元力WY`、`云云音乐` 是混淆插件，platform 运行时才算出来——但
`.plugin-cache.json` 存的是真实值，读缓存即可覆盖。

**改法**（`neteaseDaily/common/platformPicker.ts`，纯函数）：

- `scoreNeteasePlugin` 打分：`Z·网易云`=100 > `netease`=96 > `网易云音乐`=92 > `网易云`=90
  > platform 含网易云音乐=85 > 含网易云=80 > 含 `netease`/`cloudmusic`/`163`=75
  > name 含网易云音乐=65 > 含网易云=60 > 含 netease=55
- **排除** `电台|radio|歌词|lyric|MV|视频`——这些插件播不了单曲
- `pickNeteasePlatform(plugins, fallback)` 取最高分，全认不出才兜底 `netease`
- `listNeteasePlatforms` 返回有序候选，留给「首选播不了换下一个」

**注意**：判断依据是 `.plugin-cache.json` 里的 platform/name，
不需要实际请求插件——混淆插件的值也已经落盘了。

## C8. 历史推荐（本地归档 + 网易云近 5 次）

- `neteaseDaily/main.ts`：`history` 归档数组、`getHistoryDates`、`getHistoryDetail`、`archive()`、`HISTORY_KEEP_DAYS = 5`（只保留近 5 天；`loadCache` 里会裁掉超出上限的老数据）
- 接口：`/weapi/discovery/recommend/songs/history/recent`（可用日期）＋ `/weapi/discovery/recommend/songs/history/detail`（`{date}`，返回 `data.songs`，**不是** `dailySongs`）
- 策略：**本地优先**，本地没有才问网易云，拿到后顺手归档 → 5 天窗口过去也不会丢
- 限制（账号非黑胶）：`recent` 只返回近 5 次，`description` 就是那句"您已尊享查看60天内近5次历史日推的特权"；`detail` 对超窗日期返回 `data.songs = []` + `noHistoryMessage`
- 页面：`NeteaseDailyPage` 顶部日期胶囊（`MAX_VISIBLE_DATES = 14`，但保留上限只有 5 天，实际不会触发折叠）；`HardDrive` 图标=本地归档，`Cloud`=来自网易云；历史日隐藏「换一批」、显示「回到今天」

## C9. 云存档（Cloudflare R2）

| 文件 | 改动 |
|---|---|
| `src/infra/backup/r2Client.ts` | **新增**。自实现 AWS SigV4（不引 @aws-sdk），只提供 List / Put / Get / Delete 四个操作，支持分页 |
| `src/infra/backup/main.ts` | `testR2` / `getR2Summary` / `uploadToR2` / `restoreFromR2`、密钥用 `safeStorage`（DPAPI）加密存 `userData/backup-r2.secret` |
| `src/infra/backup/common/constant.ts` | 对象键规则：`backup/MusicFreeBackup-<时间>.json`、`backup/latest.json`、`backup/manifest.json` |
| `src/infra/backup/{preload,renderer}.ts` | 桥接 |
| `SettingPage/sections/BackupSection.tsx` | 「云存档（Cloudflare R2）」分支：端点/桶/AK/密钥/保留版本/占用上限 + 测试连接/上传/恢复/刷新；面板顶部有一行说明，写清是自己账号下的 Cloudflare 桶（2026-12-06 补，之前只写「云存档（R2）」，看不出服务商） |
| `appConfig` | `backup.r2.{endpoint,bucket,accessKeyId,keepVersions,limitGB}` |
| `res/lang/*.json` | R2 文案（3 语言）。**服务商名一律写全 `Cloudflare R2`**，别缩写成 `R2`——用户看不出是哪家的对象存储 |

**只存歌单**（复用上游 v1 备份信封，`musicSheets` 即「我喜欢」等 user 类型歌单），不存插件、不存 cookie/登录态/密码。

**三道闸**（对应「锁死免费额度」的要求）
1. 上传前 LIST 整桶算已用字节，`已用 + 本次两份 + 4KB > limitGB` → 拒绝（错误码 `r2_quota_exceeded|<已用>|<上限>`）
2. 单对象 > 200MB 拒绝
3. 上传成功后按 `backup/MusicFreeBackup-*` 倒序只保留 `keepVersions` 个，其余删除

**坑**
- `safeStorage` 加密的数据**跨应用实例解不开**（dev 加密的 blob 打包版读不出来），换实例后需重新保存一次密钥
- R2 的免费额度是**存储 10GB/月**（出站流量免费），所以要锁的是占用量而不是流量
- 上传/下载都要手动触发；下载前先读 `manifest.json` 展示摘要（时间/歌单数/歌曲数/体积）

## C10. 基础设施修复（不是功能，但别丢）

- `src/infra/requestForwarder/renderer.ts` — `whenReady(timeoutMs = 1800)` 超时放行，代理起不来时降级直连。原来永不 resolve → 试听"点了没反应"
- `forge.config.ts` — `rebuildConfig` 跳过 `better-sqlite3`（自带 N-API prebuild，重编译反而失败）
- `package.json` — `pnpm.onlyBuiltDependencies` 放行 `electron` / `better-sqlite3` / `sharp` 等

---

## C11. 老插件逐字歌词兜底（2026-12-06，custom.7）

**问题**：官方 1.0.1 的逐字高亮要求插件返回结构化歌词（`lines` + 带 start 的片段），
本机 11 个插件全部只给老式 `rawLrc`（只有行级时间），应用按设计退回整行高亮，
视觉上与 1.0.0 无异。

**做法**：**不改任何插件文件**，在主进程 `getLyricAdapter` 外包一层
`src/infra/pluginManager/main/estimateKaraoke.ts`：插件没给 `lines` 时，
把 `rawLrc` 每行按字数（英文按词）均分时长，生成 `ILyricSegment[]`。

**三条硬规矩（不能影响插件作者日后适配）**：

1. 只新增一个文件 + 一层包装，不动插件文件、不动上游结构化歌词协议与校验代码
2. 只要 `source.lines !== undefined`，**原对象直接透传**（连副本都不建）——
   插件给了真结构化歌词时这一层完全不介入
3. 估算结果只存在于本次 IPC 返回的副本里，**不写 mediaMeta / 不写库 / 不回写缓存**。
   `getLyricAdapter` 里唯一写 `associatedLyric` 缓存的位置在包装之前，存的是原始歌词；
   渲染层只回写 `lyricOffset`，不碰歌词文本

**局限**：时间按字数估算，长音、休止、拖拍处不会与演唱完全对齐，属于视觉增强。
元数据行（如 `[ar:xxx]`）会被剔除；同一时间戳的多行退回整行字符串，歌词不会丢。

**测试**：`estimateKaraoke.test.ts` 9 条，含「插件已给 lines 时同一引用透传」、
「空 lines 也不介入」、「估算不改原对象」三条守护；全量 `npm test` **224/224**。
`getLyricAdapter.test.ts` 两处旧断言更新：返回值现在多一个 `lines` 字段（预期行为变化）。

---

## C12. 右键菜单第一项「复制曲名」

- `src/renderer/mainWindow/components/business/contextMenus/MusicItemMenu.tsx` —
  在 `entries` 最前面插入 `copy-title`；单曲时下面紧跟 ID / 歌手 / 专辑，同属「点击复制」
  信息组，所以**不插分隔线**；多选时下面直接是操作项，才插一条 separator 分组
  （2026-12-07 修：原先无条件插 separator，单曲时「复制曲名」和下一项之间多出一格空白）
- `res/lang/{zh-CN,en-US,zh-TW}.json` — 新增 `media.copy_title`（复制曲名 / Copy title / 複製曲名）
- 单曲：菜单项显示「复制曲名: <歌名>」，点击复制这一首；无标题时显示「复制曲名」、复制空串
- 多选：菜单项显示「复制曲名」，按列表顺序把全部曲名用换行拼起来一次复制
- 复用已有的 `copyToClipboard()`，成功 / 失败分别 toast `common.copied` / `media.copy_failed`
- 验证：`tsc` / `eslint` 通过，三个语言包 JSON 解析正常，`npm test` **224/224**

---

## C13. 云账号（FTP / FTPS / SFTP 歌单同步）

**入口**：侧栏底部工具区的云朵按钮 → `CloudAccountModal`（`registry.ts` 已注册）。

**新增模块** `src/infra/cloudSync/`：

| 文件 | 作用 |
|---|---|
| `common/constant.ts` | IPC 通道、远端 `musicfree` 目录与 `backup.json`、密码文件名、默认端口 |
| `main/cloudStorage.ts` | 统一接口 `list / read / write / mkdir / stat / delete`，上层不感知协议 |
| `main/ftpStorage.ts` | FTP / FTPS（`basic-ftp`，显式 TLS；自签名由开关放行） |
| `main/sftpStorage.ts` | SFTP（`ssh2-sftp-client`） |
| `main/syncLogic.ts` | 纯函数：三种分支判定 + 合并去重（单测覆盖） |
| `main/index.ts` | 配置与密码存储、连接管理、同步编排、IPC |
| `preload/index.ts` / `renderer/index.ts` | 桥接（`@infra/cloud-sync`） |

**类型**：`src/types/infra/cloudSync/index.d.ts`（`ICloudSync.*`）；
配置键：`cloud.protocol / host / port / username / remoteDir / allowSelfSigned`。

**关键设计**

- 序列化复用 backup 的 v1 信封（`version / createdAt / origin / musicSheets`），
  通过 `backupProvider` 取数，**R2 代码零改动**
- 密码走 `safeStorage`（DPAPI）写入 `userData/cloud-sync.secret`，不进 `config.json`
- 三种分支由主进程 `decideBranch()` 统一判定，界面只负责执行或弹选择
- 合并：云端曲目在前，本地独有追加在后；`platform + id` 去重；重复项取字段更全的元数据

**改了一处既有代码（默认行为不变）**：
`playlist/main/index.ts` 的 `importPlaylists` 增加可选参数 `options.preserveIds`。
云同步必须保留远端歌单 id，否则每次合并都生成新 id，下一轮会把同一歌单当新歌单重复创建。
默认 `false`，R2 与本地备份恢复行为完全不变。

**依赖**：`basic-ftp`、`ssh2-sftp-client`（`ssh2` 的 `cpu-features` 未安装，走纯 JS 回退）。

**已知坑（写进代码注释）**：
- **FTP 相对路径会叠加（2026-12-07 实测踩到，custom.11 修）**：`basic-ftp` 的
  `ensureDir()` 实现是逐级 `MKD` + `cd`，**调用后工作目录已切进目标目录**。
  原先用相对路径 `musicfree/backup.json` 写文件，实际变成
  `/musicfree/musicfree/backup.json` → 服务端回 `550 The system cannot find the path`。
  表现为「连接成功、但右上角弹 550，歌单没传上去」。
  修法：抽 `pathUtil.joinRemotePath()`，FTP / SFTP 一律用**绝对路径**，
  `mkdir` 后再 `cd('/')` 复位；`isMissingPathError` 补上 Windows FTP 服务端的
  `cannot find the path` 措辞；错误提示翻译成「远端目录不存在或当前账号没有写权限」。
  单测 `pathUtil.test.ts` 6 条守住"必须绝对、不能双斜杠"。
- FTP 被动模式下 NAS 在 NAT 后需服务端「PASV 报告外部 IP」+ 路由器放行被动端口段，
  否则能登录却列不出目录
- FTPS 证书域名必须与连接地址一致，用 IP 连会报证书不匹配
- SFTP 需 NAS 开启 SSH；部分机型只允许密钥 / keyboard-interactive

**本期范围**：手动同步 + 三种分支 + 冲突选择。

**内容校验（custom.12 补）**：原先只要「本地有歌 + 云端有备份」就弹窗，两边都是 1785 首也问，
且「合并」没说清会同时覆盖两边 —— 主人指出后改掉。
- `playlist` 新增 `getPlaylistKeys(id)`：只读 `platform / music_id` 两列（不 LEFT JOIN
  `music_items`、不解析 `raw`）。实测 1785 首 **0.94ms**；若沿用完整曲目要 `JSON.parse` 1816 次，**5.23ms**
- `syncLogic.compareSheets()` 纯函数：逐歌单求差集 + 比顺序，输出
  `identical / cloudAhead / localAhead / diverged`
- `decideBranch()` 接第三个参数 `comparison`：一致 → `identical`（不写库）；
  单边领先 → 自动补齐（不会丢数据，不打扰用户）；真冲突 → `ask`
- 实测：逐项比对一致 **0.058ms**、有差异短路 **0.002ms**、Set 差集 **0.296ms**；
  首次连接含 DB 冷启动约 15ms，一次性
- 弹窗文案写死：合并说明「取并集、云端在前、结果同时写本地和云端」；
  覆盖说明「本地独有的 X 首会丢失」
- 顺序不同（集合相同）也归为 `diverged`，不悄悄改用户排好的顺序

**删除墓碑（三次迭代后的最终形态）**

问题：用户在本地删歌，重连时系统只看到「云端有、本地没有」，无法区分
「用户删的」和「还没同步到的」，于是按「云端领先」补齐 → 删掉的歌又回来了。

- 数据库 v7：`cloud_sync_tombstone(platform, music_id, deleted_at)`
- 数据库 v8：`cloud_sync_sheet_tombstone(sheet_id, deleted_at)`
- 写入点：从歌单移除、从所有歌单移除（删本地文件）、**清空歌单**、**删除整个歌单**
- **换源替换不写墓碑**（是替换不是删除）
- 重新加入同一首歌 / 同 id 歌单重建 → **清墓碑**
- `compareSheets(cloud, local, songTombstones, sheetTombstones)`：
  云端有、本地无、有墓碑 → 计入 `deletedLocally`，不算 `cloudOnly`
- 整单被删：该歌单全部曲目计入待推删除
- `applyTombstones(sheets, songTombstones, sheetTombstones)`：从云端数据里剔除
- 分支 `pushDeletes`：用过滤后的云端数据重写 `backup.json`，并把墓碑写进 `sync-meta.json`
- 墓碑 30 天过期（`TOMBSTONE_RETENTION_MS`）

**自动同步（`cloudSync/main/autoSync.ts` 的 `AutoSyncScheduler`）**

- `playlist.broadcastPlaylistEvent` 只在 `origin === 'user'` 时回调 `onChanged`
  → `main/index.ts` 注入 `cloudSync.notifyLocalChange()`
- **防抖 15 秒**（`AUTO_UPLOAD_DEBOUNCE_MS`）：连续操作只上传一次
- 上传前先 probe，只在 `upload / pushDeletes` 时动；`download / ask / identical` 不自动写
- **定时拉取**每 30 分钟（`cloud.syncIntervalMinutes`），只在 `download / pushDeletes` 时动
- 真冲突一律不自动处理，避免覆盖另一台设备刚加的歌
- `sync()` 带 `isSyncing` 互斥锁，上传与拉取不会同时跑
- 配置：`cloud.autoSync`（默认 true）、`cloud.syncIntervalMinutes`（默认 30）

**启动自动连接与状态刷新**

- `cloud.autoConnect`（默认 true）：启动 1.5 秒后静默尝试连接，失败后 8 秒重试一次
- 失败不弹 toast，只在弹窗里显示「连接不可用：原因」
- `IPC.STATUS_CHANGED` 广播：自动连接完成 / 断开时，已打开的弹窗实时更新
- 打开弹窗时若已连接 → 后台 `refresh()` 一次，避免显示过期摘要
- 「刷新」按钮：重新探测；网络断了会断开并说明原因，不留过期信息

**歌单按内容配对（跨端 id 不一致时）**

问题：手机端与桌面端给自建歌单生成的 id 各端随机，只按 id 对齐会把同一个歌单当成两个，
合并后出现两个同名歌单各带一半歌曲。

改法（`cloudSync/main/sheetMatch.ts`）——**只看内容，不看 id 也不看名字**：

- `SHEET_OVERLAP_THRESHOLD = 0.5`，重叠率按**较小一方**计算
- 先让 id 相同的直接对应（「我喜欢」两端都是 `favorite`）
- 剩下的按重叠率**贪心配对**，一个歌单只配一次
- 配对后按关系合并：
  - `cloudSuperset`（本地是子集）→ 只用云端曲目
  - `localSuperset`（云端是子集）→ 只用本地曲目
  - `overlap`（互有对方没有的）→ 取并集，云端在前
- 名字相同但重叠 < 阈值 → 记为 `conflicts`，界面逐组让用户选
- 名字不同且不重合 → 各自保留，不打扰用户

`compareSheets(..., match?)` 用 `localAlias` 把本地 id 归一化到云端 id，
配对成功的歌单不会再被算成「各有一份」。有冲突时 `decideBranch` 直接返回 `ask`。

冲突三选一（`ConflictPicker.tsx`）：

| 选择 | 结果 |
|---|---|
| 留本地 | 云端那份丢弃 |
| 留云端 | 本地那份丢弃 |
| 两个都留 | 云端那份用 `uniqueTitle()` 改名（「（云端）」后缀，重名加序号） |

**踩的坑**：`mergePlaylists` 里 `consumedLocal` 标记
- 最初「留云端」没标记本地已消费 → 本地那份被重复追加，多出一个歌单
- 补上后又导致「两个都留」只剩一份 → 最终只有 `decision === 'cloud'` 才标记

**结构（为满足单文件 600 行上限而拆分）**

| 文件 | 职责 |
|---|---|
| `main/index.ts` | 连接管理、IPC、同步编排（539 行） |
| `main/probe.ts` | `probeSnapshot / compareWithLocal / localSummary` |
| `main/syncLogic.ts` | 纯函数：分支判定、内容比对、合并、墓碑过滤 |
| `main/sheetMatch.ts` | 歌单按内容配对（子集/重叠/冲突判定） |
| `main/autoSync.ts` | 防抖上传 + 定时拉取调度 |
| `main/envelope.ts` | v1 信封的读写 |
| `main/credentials.ts` | 密码的 DPAPI 加密存取 |
| `main/errors.ts` | 错误翻译 |

**验证**：`tsc` / `eslint` 通过；`npm test` **234/234**（新增 10 条：4 条分支 + 6 条合并）。

---

## 调试钩子（只在 `http://` 下暴露，打包产物不暴露）

| 钩子 | 位置 |
|---|---|
| `window.__trackPlayer` | `core/trackPlayer/index.ts` |
| `window.__pluginManager` | `infra/pluginManager/renderer/index.ts` |
| `window.__changeSource` | `core/changeSource/index.ts` |
| `window.__sourceLineage` / `__recordLineage` | `core/trackPlayer/sourceLineage.ts` |
| `window.__neteaseDaily` | `infra/neteaseDaily/renderer.ts` |

---

## 构建 / 部署规则

- 开发：本仓库根目录（`npm run package` 出 `out/MusicFree-win32-x64`）
- 日常使用：把 `out/MusicFree-win32-x64` 拷到单独的安装目录，双击那里的 `MusicFree.exe`
- 部署脚本（不随仓库分发）：只覆盖程序文件，**排除 `portable\userData`**（歌单库 + 登录态 + 主题包）
  - 覆盖前自动备份 `musicfree.db.bak-<时间戳>`
  - 目标 exe 被占用时拒绝执行（`--force` 才强杀）
  - **Git Bash 下 robocopy 必须带 `MSYS_NO_PATHCONV=1`**，否则 `/E` 被当路径转换 → exit 16
- 启动时必须清掉代理环境变量，否则插件请求被劫持返回 400：
  ```bash
  env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy ./MusicFree.exe
  ```

## 发版规则（每次改动都要发）

**版本号规则（2026-12-10 定）**

| 改动性质 | 版本号 | 例子 |
|---|---|---|
| 新功能 / 大型更新 | 开新主版本 | `14` → `v1.0.0-custom.14` |
| 修 bug | 当前主版本下加小数 | `13.1`、`13.2` → `v1.0.0-custom.13.1` |

发版脚本直接传这个号：`bash release-musicfree.sh 13.1`（字符串拼接，无需改脚本）。

**流程**：tag 打在 main 的 HEAD 上。

1. `npm run package`（打包前先把 `.webpack` 和旧 `out/MusicFree-win32-x64` 改名移走，
   否则 prePackage 的 `rm -rf` 会被本机 safe-delete 守卫拦下）
2. 在 `out/MusicFree-win32-x64/` 下建 `portable/` 目录，放一个说明 txt 当**便携模式标记**。
   **绝不能把本地 `portable/userData` 打进去**（歌单、cookie、登录态）
3. 压缩：`Compress-Archive -Path out/MusicFree-win32-x64 -DestinationPath <zip> -CompressionLevel Optimal`
   （391 MB → 164 MB，约 18 秒；PowerShell 的 `Add-Type` 被安全策略禁用，不要用它）
4. 建 Release：`POST /repos/KanzakiD/MusicFree-Desktop-Custom/releases`
   （`tag_name` = `v1.0.0-custom.N`、`target_commitish` = `main`）
5. 上传附件：`POST https://uploads.github.com/repos/KanzakiD/MusicFree-Desktop-Custom/releases/{id}/assets?name=<文件名>`
6. 校验：`GET /releases/tags/<tag>` 看 `assets[].size` 与本地字节数一致、`state` = `uploaded`

Release 说明里必须写清：本版新增了什么、怎么开、有什么限制。
