# MusicFree 桌面版 · 本地改动版（非官方）

> 这是[**maotoumao/MusicFreeDesktop**](https://github.com/maotoumao/MusicFreeDesktop) 的**个人改动版**，
> 基于上游 **v1.0.1** 源码修改（在 v1.0.0 定制版之上融合了官方 1.0.1），
> 仅供本人存档与自用，**不是官方版本**。
>
> - 上游仓库：https://github.com/maotoumao/MusicFreeDesktop
> - 上游原始说明（本仓库保留副本）：[README.upstream.md](./README.upstream.md)
> - 本仓库所有改动明细：[CUSTOM_CHANGES.md](./CUSTOM_CHANGES.md)
> - **下载（Windows x64）**：[Releases](https://github.com/KanzakiD/musicfree-desktop-custom/releases)
>   —— 解压即用，**不要删掉 `portable/` 目录**，歌单存在里面

凡是这份代码里出现的问题，请**不要**提到上游仓库的 issue 里——它们来自我自己的改动，与原作者无关。

---

## 这个版本加了什么

全部改动集中在播放体验、网易云集成和歌单备份上，播放核心（插件系统、音源解析、播放队列调度）沿用上游设计。
此外已融合官方 1.0.1 的歌词增强、歌单排序修复等特性（见下方「已融合的上游 1.0.1 特性」）。

| # | 功能 | 一句话说明 |
|---|---|---|
| C1 | 主题壁纸遮罩 | 主题广场新增「背景亮度」和「毛玻璃强度」两个滑块，壁纸再亮也不会糊住字 |
| C2 | VIP / 试听自动换源 | 播到 30 秒试听或音源失效时，自动在其它插件里找完整版续播，并把歌单里那条记录原地换成新音源 |
| C3 | 手动换源 | 右键任意歌曲 →「换源」，弹窗按音源分页列出候选，可试听、可替换 |
| C4 | 播放高亮 + 跳动音柱 | 歌单里正在播放的那行高亮，序号位置换成跳动的三段音柱 |
| C5 | 换源血缘 | 换源后「每日推荐 / 排行榜 / 搜索结果」里的那一行高亮不会消失（列表数据不跟着变，靠血缘表认亲） |
| C6 | 播放 / 暂停淡入淡出 | 起播 280ms 淡入、暂停 220ms 淡出，不再硬切爆音 |
| C7 | 网易云每日推荐 | 侧栏「在线」新增入口，含网页扫码/密码登录窗口，每日 6:00 更新 |
| C8 | 历史推荐 | 每日推荐页顶部可按日期回看，本地归档保留近 5 天，缺的从网易云补 |
| C9 | 云存档（Cloudflare R2） | 歌单备份到自己的 Cloudflare R2 存储桶，可保留多版本、按时间回滚；三道闸锁死 10 GB 免费额度 |
| C11 | 老插件逐字歌词 | 插件只给普通 LRC 时自动补出逐字时间，歌词跟着唱逐字亮；插件以后适配官方协议会自动让路 |
| C12 | 复制曲名 | 歌曲右键菜单第一项，单击复制歌名；多选时按列表顺序逐行复制所有曲名 |
| C13 | 云账号（FTP 类同步） | 侧栏「云账号」：FTP / FTPS / SFTP 任选，把歌单同步到自己的服务器；首次连接自动判断空目录、仅云端有、两边都有三种情况 |

（C10 是基础设施修复，不是用户功能，见 CUSTOM_CHANGES.md）

---

## 插件源推荐

播放器本身不内置音源，下面几个社区插件源可以按需订阅。**各家侧重点不一样，不用全装**，挑一两个就够：

| 插件源 | 特点 | 适合谁 |
|---|---|---|
| [声库 · hebijunge](https://hebijunge.github.io/musicfree-plugins/) | 一站式分发站，同一个站点覆盖 MusicFree 订阅、洛雪 LX 音源、澜音 Ceru、Baka V2 四个生态；全量清单 55+ 插件，提供离线包和加速线路。常用平台有单独的 `sub/padao/main.json` 订阅（QQ / 酷我 / 酷狗 / 咪咕 / 网易云 / 汽水 / B站） | 想一次覆盖主流平台、又嫌 GitHub 直连慢的人 |
| [lukaizj 双源合集](https://github.com/lukaizj/musicfree-plugins/tree/main) | 只做 QQ 音乐 + 网易云音乐两家，主打官方排行榜（QQ 全量榜单、网易云 64 个榜单）和热门歌单聚合；单文件、零多余权限、无广告 | 只听这两家、特别看重榜单和歌单的人 |
| [imwzh 音源清单](https://www.imwzh.com/musicfree/) | 31 个音源的清单站，DJ / 串烧 / 轻音乐 / 网络电台类特别全（CCTV听音、荔枝FM、街声、华为音乐等）；表头复选框可全选，批量生成订阅地址一键导入 | 找 DJ、电台、轻音乐这类冷门内容的人 |
| [qwerwhr 订阅源](https://github.com/qwerwhr/musicfree-plugins) | 76 个插件，覆盖面最广——5sing、Navidrome、WebDAV、YouTube、bilibili、suno、udio、喜马拉雅、歌词千寻等长尾平台都有；订阅地址有 Gist / jsDelivr / GitHub Pages / Gitee / GitCode / GitLab 多条线路 | 想要插件齐全、尤其是长尾平台的人 |
| [Z 系列 · martin65536](https://github.com/martin65536/z-music-plugins) | 14 个插件分三系列：Z 系列（喜马拉雅 / 酷狗 / 酷我 / QQ / 网易云 / B站）、元力菌 SVIP 音源、云云音乐，都是反编译后人工重写、逐行注释的**非混淆版本**；三条订阅清单分开提供 | 想用可读、可改的插件源码，或需要喜马拉雅有声书、B站分P/收藏夹这类特殊能力的人 |

**几点提醒**

- 订阅地址都是 `.json` 结尾：设置 → 插件设置 → 订阅 → `+` → 粘贴 → 保存 → 刷新插件列表
- 插件开得多会拖慢搜索和换源。本仓库已把插件搜索改成并行，但仍建议只启用自己用得到的源
- 社区源质量参差、随时可能失效；某个源播不了就换别的，别指望一家通吃
- Z 系列仓库作者自测：Z 系列六个主流平台搜索/播放/歌词都正常，但**元力菌系列多数播放 404、云云音乐后端连不上**；只建议订阅 `manifest.json`（Z 系列）那一条
- 本仓库不内置、不分发任何音源，上面链接只是导航

（以上信息整理于 2026-12-06，各站点会更新，以原站说明为准。）

### 已融合的上游 1.0.1 特性

2026-12-06 把官方 [v1.0.1](https://github.com/maotoumao/MusicFreeDesktop/releases/tag/v1.0.1) 融合进来，
以下都是**上游原生功能**，不是本仓库的自定义改动，C1~C9 全部保留、逐条核对过：

| 特性 | 怎么用 |
|---|---|
| 歌词逐字高亮 | 全屏播放器歌词面板、桌面歌词窗口自动生效；桌面歌词可单独设「未播放颜色」（当前行还没唱到的字） |
| 歌词音译 | 插件提供音译时，设置里打开开关，显示在原文上方；全屏与桌面歌词各有独立开关，默认关闭 |
| 伴唱（和声）行 | 全屏歌词面板自动以更小、更淡的字显示，无需设置 |
| 歌单排序修复 | 从 1.0.0 迁移过来的歌单顺序颠倒，启动时一次性自动修正；歌单与下载页「已完成」会记住排序方式，「#」列可倒序 |
| 减少视觉特效 | 设置 → 常规 →「减少视觉特效」，关掉背景模糊（毛玻璃）以降低 GPU 负载 |
| 本地插件多选安装 | 安装本地插件 / 添加扫描文件夹时支持多选，也可一次拖入多个插件文件，结果汇总成一条提示 |
| 插件升级不再丢配置 | 更新或覆盖安装同一插件后，插件排序、用户变量、保存的数据都会保留 |
| 结构化歌词插件协议 | 插件可通过 `env.capabilities.structuredLyric` 判断客户端是否支持 |

**关于更新提示**：融合后应用内版本就是 `1.0.1`，与官方最新一致，所以**不会再弹更新提示**。
想彻底关掉检查（连以后官方出新版本也不弹）：设置 → 常规 → 关闭「自动检查更新」。

### 老插件也能逐字高亮（C11）

官方 1.0.1 的逐字高亮要求插件提供结构化歌词；普通 LRC 只有行级时间，原本会退回整行高亮。
本仓库在取词时统一补了一层逐字时间（按字数均分，英文按词），**不用开任何开关，打开歌词就生效**。

- 插件以后适配了官方协议，这一层会自动让路，绝不覆盖插件给的真逐字数据
- 估算只作用于本次返回，不写缓存、不落库；插件文件一个都没改
- 时间是估算的，长音和拖拍处不会与演唱完全对齐

### 云账号（FTP / FTPS / SFTP 歌单同步，C13）

除了 R2 云存档，还能把歌单同步到自己的服务器（群晖、威联通等 NAS，或任意 FTP / SFTP 空间）。

**怎么用**

1. 左侧栏底部点 **云账号**（云朵图标）
2. 选协议 **FTP / FTPS / SFTP**——端口会跟着变（FTP、FTPS 是 21，SFTP 是 22），可手动改
3. 填服务器地址、账号、密码（密码用系统 DPAPI 加密存在本机，不进 `config.json`）
4. 点 **测试连接** → 成功后点 **连接**

**首次连接会自动判断三种情况**

| 远端状态 | 自动做什么 |
|---|---|
| 没有 `musicfree` 目录 / 目录为空 | 新建目录，把本地歌单全量上传 |
| 有备份、本地一首歌都没有 | 用云端覆盖本地 |
| 两边都有歌单 | 弹窗让你选：**合并（云端曲目在前）** 或 **用云端覆盖本地** |

**说明**

- 只同步**用户歌单**（「我喜欢」等），不传插件、cookie、登录态、主题包
- 序列化复用备份的 v1 信封（`musicSheets`），与 R2 存档同一种格式，云端文件叫 `backup.json`
- 合并时按 `platform + id` 去重，重复项保留字段更全的元数据
- FTPS 的证书和域名对不上时，勾「接受自签名证书」再连
- 断线期间的新增、自动补同步、删除墓碑留到下一阶段（本期只做手动同步）

### 云存档（Cloudflare R2）

上游只有「本地文件」和「WebDAV」两种备份，而且都只能留一份（WebDAV 每次覆盖同一个文件）。
这里加了第三种：存到自己的 Cloudflare R2 桶，能留多个版本、按时间回滚，同时把免费额度锁死。

**先拿四个值**（Cloudflare 控制台）：

1. **建桶**：R2 → Create bucket，名字随意（例如 `musicfree`）
2. **建令牌**：R2 → Manage API Tokens → Create API token，权限选 **Object Read & Write**，只授权给上面那个桶
3. 抄下 **Access Key ID** 和 **Secret Access Key**（Secret 只显示一次，关掉就没了）
4. **端点**形如 `https://<账号ID>.r2.cloudflarestorage.com`，在 R2 概览页右侧

设置 → 备份与恢复 → 备份模式选「云存档（Cloudflare R2）」→ 填端点/桶/AK →
点「保存密钥」（Secret 用系统 DPAPI 加密后落盘，**不进 config.json**）→ 点「测试连接」。

**行为约定**

- 只存歌单（复用上游 v1 备份信封），**不存插件、不存 cookie / 登录态 / 密码**
- 每次上传写两份：`backup/MusicFreeBackup-<时间>.json` + `backup/latest.json`（恢复默认读它），
  另存一个 `backup/manifest.json` 放摘要
- **三道闸**：占用超上限拒绝上传、单对象 > 200 MB 拒绝、超出保留版本数的旧存档自动删
- 上传 / 恢复都要手动点，**没有自动同步**

一个坑：`safeStorage` 加密的密钥绑定当前应用实例，换安装目录或换版本后可能读不出来，重存一次即可。

### 与上游的差异，重点在「上游删掉了什么」

上游 1.0.0 相对旧版删掉了整块换源能力，本仓库重新实现了它们，**以后合并上游版本时最容易丢的就是这几处**：

- `src/renderer/mainWindow/core/changeSource/` 整个目录
- `trackPlayer` 的 `tryAutoChangeSource` / `replaceWith`
- `playQueue.replaceAt`
- 右键菜单的「换源」入口与 `ChangeSourceModal`
- 配置项 `playMusic.autoChangeSource`

清单和每个坑的成因都写在 [CUSTOM_CHANGES.md](./CUSTOM_CHANGES.md)，合并前请先读它。
2026-12-06 融合 1.0.1 时已据此逐条核对，上述 5 处**全部保留**；冲突处理细节见该文件的「合版记录」。

### 差异规模（可自行复现）

**对账基线已随融合改成上游 `v1.0.1`**（tag `v1.0.1`，从 upstream fetch 得到）。
老的 `upstream-v1.0.0` tag 仍保留，但再拿它对比会把官方 1.0.1 的近百个文件也算进"我的改动"，口径失真。

```bash
git diff --shortstat v1.0.1 HEAD                 # 79 文件，+14930 / −7423
git diff --shortstat v1.0.1 HEAD -- src res          # 只看代码：71 文件，+7258 / −36
git diff --name-status v1.0.1 HEAD                  # 逐文件状态
```

其中**新增 31 个文件**：换源核心、换源弹窗、每日推荐、历史推荐、血缘表、壁纸遮罩面板、R2 客户端、逐字歌词兜底、云账号同步（三协议）等。

以后上游再发新版，先 `git fetch upstream --tags`，用新 tag 作基线重新 diff，就能分清"我改的"和"上游又动过的"。
本次融合的做法与 6 个冲突文件的处理，记在 [CUSTOM_CHANGES.md](./CUSTOM_CHANGES.md) 的「合版记录」。

---

## 构建

需要 Node.js（≥ 20）与 pnpm。

```bash
pnpm install
pnpm start        # 开发调试
npm run package   # 打包（产物在 out/）
```

两个容易踩的点：

1. **pnpm 10 会拦掉 electron / better-sqlite3 / sharp 的构建脚本**，需要在 `package.json` 的
   `pnpm.onlyBuiltDependencies` 里放行，否则 `pnpm install` 后跑不起来。
2. **启动时最好清掉代理环境变量**。如果 shell 里注入了 `HTTP_PROXY`，Electron 子进程会继承它，
   插件的 axios 请求会被劫持返回 400，表现为「所有音源都挂了」：

   ```bash
   env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy pnpm start
   ```

`better-sqlite3` 自带 N-API 预编译产物，`forge.config.ts` 里已配置跳过重编译。

## 运行数据

便携模式下数据在 `<安装目录>/portable/userData/`：

| 文件 / 目录 | 内容 |
|---|---|
| `musicfree.db` | 歌单库 |
| `config.json` | 设置 |
| `netease-daily.json` | 网易云登录态 + 每日推荐缓存 + 近 5 天归档 |
| `musicfree-plugins/` | 插件 |
| `musicfree-themepacks/` | 主题包 |
| `Partitions/` | 网易云登录态（Chromium 分区） |
| `backup-r2.secret` | Cloudflare R2 的 Secret Access Key（系统 DPAPI 加密，换实例可能失效） |

这些运行数据**不入库**（见 `.gitignore`），里面含有登录 cookie，请不要提交。

---

## 许可

本项目沿用上游许可证：**AGPL-3.0-only**（见 [LICENSE](./LICENSE)）。

按 AGPL 的要求：

- 这是**修改版**，修改内容已在 [CUSTOM_CHANGES.md](./CUSTOM_CHANGES.md) 中逐项注明
- 衍生作品同样以 AGPL-3.0 分发，源码随仓库提供
- 原著作权归 [maotoumao](https://github.com/maotoumao) 及 MusicFreeDesktop 贡献者所有

## 免责声明

本项目仅供个人学习与自用。音乐内容来自第三方插件，本仓库不内置、不分发任何音源或版权内容。
使用本软件产生的一切后果由使用者自行承担。
