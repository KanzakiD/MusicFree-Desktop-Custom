# MusicFree 桌面版 · 本地改动版（非官方）

> 这是 [**maotoumao/MusicFreeDesktop**](https://github.com/maotoumao/MusicFreeDesktop) 的**个人改动版**，
> 基于上游 **v1.0.0** 源码修改，仅供本人存档与自用，**不是官方版本**。
>
> - 上游仓库：https://github.com/maotoumao/MusicFreeDesktop
> - 上游原始说明（本仓库保留副本）：[README.upstream.md](./README.upstream.md)
> - 本仓库所有改动明细：[CUSTOM_CHANGES.md](./CUSTOM_CHANGES.md)

凡是这份代码里出现的问题，请**不要**提到上游仓库的 issue 里——它们来自我自己的改动，与原作者无关。

---

## 这个版本加了什么

全部改动都在播放体验和网易云集成上，播放核心（插件系统、音源解析、播放队列调度）沿用上游设计。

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

### 与上游的差异，重点在「上游删掉了什么」

上游 1.0.0 相对旧版删掉了整块换源能力，本仓库重新实现了它们，**以后合并上游版本时最容易丢的就是这几处**：

- `src/renderer/mainWindow/core/changeSource/` 整个目录
- `trackPlayer` 的 `tryAutoChangeSource` / `replaceWith`
- `playQueue.replaceAt`
- 右键菜单的「换源」入口与 `ChangeSourceModal`
- 配置项 `playMusic.autoChangeSource`

清单和每个坑的成因都写在 [CUSTOM_CHANGES.md](./CUSTOM_CHANGES.md)，合并前请先读它。

### 差异规模（可自行复现）

仓库里已经把上游 `v1.0.0` 拉成了 tag **`upstream-v1.0.0`**，随时可以核对：

```bash
git diff --shortstat upstream-v1.0.0 HEAD        # 51 文件，+4365 / −606
git diff --shortstat upstream-v1.0.0 HEAD -- src res   # 只看代码：44 文件，+3538 / −24
git diff --name-status upstream-v1.0.0 HEAD      # 逐文件状态
```

其中**新增 14 个文件**：换源核心、换源弹窗、每日推荐、历史推荐、血缘表、壁纸遮罩面板等。

以后上游发新版，`git fetch upstream --tags` 之后 diff 一次，就能分清"我改的"和"上游又动过的"。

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
