/**
 * neteaseDaily — 挑一个「能播网易云单曲」的插件
 *
 * 背景：每日推荐的歌曲 ID 是网易云内部 ID，只有网易云系插件能按 ID 取音源。
 * 但各插件的 platform 命名五花八门：
 *
 *   Z·网易云 / netease / 网易云音乐 / 网易云 ……
 *
 * 还有叫「网易云电台」的，那是电台插件，播不了单曲，必须排除。
 *
 * 这个模块只做一件事：从已安装插件里按可靠度排序，挑最合适的那个。
 * 纯函数，便于单测；不依赖 Electron。
 */

/** 判断用得到的插件信息（.plugin-cache.json 里的字段） */
export interface IInstalledPlugin {
    platform: string;
    name?: string;
}

/** 明确不能当单曲音源的关键词（电台、歌词、MV 之类） */
const EXCLUDE_PATTERN = /电台|radio|歌词|lyric|\bmv\b|视频|video/i;

/**
 * 给一个插件打「像不像网易云单曲源」的分。
 * 返回 -1 表示不是候选。
 *
 * 用户指定的优先级：`Z·网易云` > `netease` > 其它网易云命名。
 */
export function scoreNeteasePlugin(plugin: IInstalledPlugin): number {
    const platform = (plugin.platform ?? '').trim();
    const name = (plugin.name ?? '').trim();
    if (!platform) return -1;

    // 电台 / 歌词 / MV 插件不是单曲音源
    if (EXCLUDE_PATTERN.test(platform) || EXCLUDE_PATTERN.test(name)) return -1;

    // ─── 精确命中（用户指定的两个优先） ───
    if (platform === 'Z·网易云') return 100;
    if (platform === 'netease') return 96;
    if (platform === '网易云音乐') return 92;
    if (platform === '网易云') return 90;

    const platformLower = platform.toLowerCase();
    const nameLower = name.toLowerCase();

    // ─── platform 里带网易云特征 ───
    if (/网易云音乐/.test(platform)) return 85;
    if (/网易云/.test(platform)) return 80;
    if (/netease|cloudmusic|163music|music\.163/.test(platformLower)) return 75;

    // ─── name 里带网易云特征（platform 可能是混淆值或英文缩写） ───
    if (/网易云音乐/.test(name)) return 65;
    if (/网易云/.test(name)) return 60;
    if (/netease|cloudmusic|163music/.test(nameLower)) return 55;

    return -1;
}

/**
 * 从已安装插件里挑一个可播网易云单曲的 platform。
 *
 * @param plugins 已安装插件列表（来自 .plugin-cache.json）
 * @param fallback 一个都认不出时的兜底值
 */
export function pickNeteasePlatform(
    plugins: IInstalledPlugin[],
    fallback = 'netease',
): string {
    let best: { platform: string; score: number } | null = null;

    for (const plugin of plugins ?? []) {
        const score = scoreNeteasePlugin(plugin);
        if (score < 0) continue;
        if (!best || score > best.score) {
            best = { platform: plugin.platform.trim(), score };
        }
    }

    return best?.platform ?? fallback;
}

/** 列出所有可用候选（按分数从高到低），供「首选播不了就换下一个」的场景用 */
export function listNeteasePlatforms(plugins: IInstalledPlugin[]): string[] {
    return (plugins ?? [])
        .map((plugin) => ({ platform: plugin.platform?.trim() ?? '', score: scoreNeteasePlugin(plugin) }))
        .filter((item) => item.score > 0 && item.platform)
        .sort((a, b) => b.score - a.score)
        .map((item) => item.platform);
}
