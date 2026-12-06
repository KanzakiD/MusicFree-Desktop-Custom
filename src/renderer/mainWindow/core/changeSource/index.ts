/**
 * changeSource — 换源核心逻辑
 *
 * 移植自 beta.4：
 * - 搜索同名歌，按「标题 + 歌手」匹配度打分，原曲优先、翻唱/无关歌沉底
 * - VIP 歌曲识别（标签字段 + 试听时长特征）
 * - 自动换源筛选：非 VIP 可播放优先，VIP 兜底
 * - 播放地址探测
 */

import pluginManager from '@infra/pluginManager/renderer';
import { LOCAL_PLUGIN_NAME } from '@common/constant';

// ─── 常量 ───

/**
 * VIP 试听片段时长上限（秒）。
 * 网易云 VIP 试听最常见 ~30s，还有 ~43s / 45s / 60s 等变体，统一放宽到 60s。
 * 正式发行的完整歌曲几乎不会短于 60s。
 */
export const TRIAL_DURATION_MAX = 60;

/** 搜索词构造时的最大候选数（每个插件） */
const MAX_CANDIDATES_PER_PLUGIN = 10;

/** 非原曲标记：命中后降权（翻唱版、伴奏、片段等，通常不是用户想听的） */
const COVER_MARKERS = /翻唱|原唱|cover|伴奏|纯音乐|instrumental|karaoke|dj\s*版|remix|片段|铃声|改编/i;

// ─── 类型 ───

export interface IChangeSourceGroup {
    pluginHash: string;
    platform: string;
    items: IMusic.IMusicItem[];
}

export interface IMatchScore {
    /** 标题匹配分：100 完全一致 / 60 相互包含 / 0 不匹配 */
    titleScore: number;
    /** 歌手匹配分：50 完全一致 / 30 相互包含 / 0 不匹配 */
    artistScore: number;
    /** 总分 */
    total: number;
}

// ─── 文本归一化 & 匹配打分 ───

/**
 * 归一化标题/歌手，用于做「是不是原曲」的比对。
 * - 统一小写、去掉空白
 * - 去掉括号里的版本标注（Live / Cover / 伴奏 / 翻唱 / Remix …）
 * - 去掉其余标点，只保留字母数字和汉字
 */
function normalizeText(text: string | null | undefined): string {
    return (text ?? '')
        .toLowerCase()
        .replace(/\s+/g, '')
        .replace(/[（(【[].*?[)）】\]]/g, '')
        .replace(/[^\w\u4e00-\u9fff]/g, '');
}

/**
 * 给「候选歌曲」与「原始歌曲」打分，判断是否原曲 / 同名歌 / 无关歌。
 * total 越高越接近原曲：150 = 标题+歌手都完全一致。
 */
export function scoreMatch(
    candidate: IMusic.IMusicItem,
    original: IMusic.IMusicItem,
): IMatchScore {
    const titleA = normalizeText(original?.title);
    const titleB = normalizeText(candidate?.title);
    const artistA = normalizeText(original?.artist);
    const artistB = normalizeText(candidate?.artist);

    let titleScore = 0;
    if (titleA && titleB) {
        if (titleA === titleB) {
            titleScore = 100;
        } else if (titleA.includes(titleB) || titleB.includes(titleA)) {
            titleScore = 60;
        }
    }

    let artistScore = 0;
    if (artistA && artistB) {
        if (artistA === artistB) {
            artistScore = 50;
        } else if (artistA.includes(artistB) || artistB.includes(artistA)) {
            artistScore = 30;
        }
    }

    // 扣分项：翻唱/伴奏/片段 以及「视频标题党」式超长标题
    let penalty = 0;
    const rawTitleB = candidate?.title ?? '';
    if (COVER_MARKERS.test(rawTitleB)) {
        penalty -= 40;
    }
    const lenA = titleA.length;
    const lenB = titleB.length;
    if (lenA > 0 && lenB > lenA * 1.5) {
        // 标题比原曲长一倍半以上（多为 B 站投稿标题），最多扣 30 分
        penalty -= Math.min(30, Math.round((lenB / lenA - 1.5) * 20));
    }

    return {
        titleScore,
        artistScore,
        total: Math.max(0, titleScore + artistScore + penalty),
    };
}

// ─── VIP 判定 ───

/**
 * 判断音乐项是否被标记为 VIP / 付费（「标签是 VIP」判定）。
 * 宽松匹配，覆盖网易云 fee 字段以及其它插件常见的 vip 标记字段。
 */
export function isVipMarkedMusicItem(
    musicItem: IMusic.IMusicItem | null | undefined,
): boolean {
    if (!musicItem) {
        return false;
    }

    // 网易云 fee：0=免费 1=VIP 4=购买专辑 8=低音质免费（>0 都视为需要换源）
    const fee = musicItem.fee;
    if (typeof fee === 'number' && fee > 0) {
        return true;
    }
    if (typeof fee === 'string' && fee !== '' && fee !== '0') {
        return true;
    }

    const vipFlags = ['vip', 'isVip', 'isVIP', 'payPlay', 'needVip', 'needPay', 'onlyVip'];
    for (const key of vipFlags) {
        const val = musicItem[key];
        if (
            val === true ||
            val === 1 ||
            val === '1' ||
            val === 'true' ||
            val === 'vip' ||
            val === 'VIP'
        ) {
            return true;
        }
    }

    // 网易云 privilege 对象：fee>0 或 pl>0（播放需付费）
    const privilege = musicItem.privilege;
    if (privilege && typeof privilege === 'object') {
        if (Number(privilege.fee) > 0 || Number(privilege.pl) > 0) {
            return true;
        }
    }

    return false;
}

/**
 * 判断实际音频时长是否命中「VIP 试听片段」特征。
 * 只看媒体实际时长（audio.duration）：试听片段音频文件本身就是被截断的。
 */
export function isTrialDuration(realDuration: number | null | undefined): boolean {
    if (realDuration == null || !isFinite(realDuration) || realDuration <= 0) {
        return false;
    }
    return realDuration <= TRIAL_DURATION_MAX;
}

/** 综合判断一首歌是否是 VIP / 试听（用于触发自动换源） */
export function isVipOrTrial(
    musicItem: IMusic.IMusicItem | null | undefined,
    realDuration?: number | null,
    /** 元数据里的时长（搜索返回的完整时长），用于区分「被截断的试听」与「真实短曲」 */
    metaDuration?: number | null,
): boolean {
    if (isVipMarkedMusicItem(musicItem)) return true;
    if (realDuration == null || !isTrialDuration(realDuration)) return false;

    // 实际时长 <= 60s：元数据明显更长 → 确实是被截断的试听片段
    if (metaDuration != null && isFinite(metaDuration) && metaDuration > 0) {
        return metaDuration - realDuration > 5;
    }
    // 没有元数据时长可对比，只能按试听特征兜底
    return true;
}

// ─── 搜索词 & 插件过滤 ───

/** 构造搜索词：歌曲名 + 歌手（歌手与歌名不同时才拼接） */
export function buildChangeSourceQuery(musicItem: IMusic.IMusicItem): string {
    const title = musicItem?.title?.trim() ?? '';
    const artist = musicItem?.artist?.trim() ?? '';
    if (artist && artist !== title) {
        return `${title} ${artist}`.trim();
    }
    return title;
}

/** 拿到可用于换源的插件（排除本地音源和当前音源本身） */
function getChangeSourcePlugins(excludePlatform?: string) {
    return pluginManager.getSortedSearchablePlugins('music').filter(
        (plugin) =>
            plugin.platform !== LOCAL_PLUGIN_NAME &&
            (!excludePlatform || plugin.platform !== excludePlatform),
    );
}

// ─── 搜索同名歌 ───

/**
 * 按音源分组搜索同名歌。
 * 每组内按匹配分排序：原曲靠前、无关歌沉底。
 */
export async function searchSameMusic(
    musicItem: IMusic.IMusicItem,
): Promise<IChangeSourceGroup[]> {
    const query = buildChangeSourceQuery(musicItem);
    const plugins = getChangeSourcePlugins(musicItem?.platform);

    const results = await Promise.all(
        plugins.map(async (plugin) => {
            try {
                const result = await pluginManager.callPluginMethod({
                    hash: plugin.hash,
                    method: 'search',
                    args: [query, 1, 'music'],
                });
                const items = (result?.data ?? []) as IMusic.IMusicItem[];
                const scored = items
                    .map((item) => ({ item, score: scoreMatch(item, musicItem) }))
                    .sort((a, b) => {
                        // 标题完全不匹配的沉底
                        const aZero = a.score.titleScore === 0 ? 1 : 0;
                        const bZero = b.score.titleScore === 0 ? 1 : 0;
                        if (aZero !== bZero) {
                            return aZero - bZero;
                        }
                        return b.score.total - a.score.total;
                    })
                    .map((s) => s.item);
                return {
                    pluginHash: plugin.hash,
                    platform: plugin.platform,
                    items: scored,
                } as IChangeSourceGroup;
            } catch {
                return {
                    pluginHash: plugin.hash,
                    platform: plugin.platform,
                    items: [],
                } as IChangeSourceGroup;
            }
        }),
    );

    return results.filter((group) => group.items.length > 0);
}

// ─── 播放地址探测 ───

/** 试取某首歌的播放地址，成功返回 true，失败返回 false */
async function hasPlayableUrl(musicItem: IMusic.IMusicItem): Promise<boolean> {
    try {
        const result = await pluginManager.adapters.getMediaSource({
            hash: pluginManager.getPluginByPlatform(musicItem.platform)?.hash ?? '',
            musicItem,
            quality: 'standard',
            qualityOrder: ['standard', 'high', 'super', 'low'],
            qualityFallbackOrder: 'lower',
        });
        return !!result?.url;
    } catch {
        return false;
    }
}

/** 取某首歌的可播放 MediaSource（用于试听/替换） */
export async function getPlayableSource(
    musicItem: IMusic.IMusicItem,
): Promise<IPlugin.IMediaSourceResult | null> {
    try {
        return await pluginManager.adapters.getMediaSource({
            hash: pluginManager.getPluginByPlatform(musicItem.platform)?.hash ?? '',
            musicItem,
            quality: 'standard',
            qualityOrder: ['standard', 'high', 'super', 'low'],
            qualityFallbackOrder: 'lower',
        });
    } catch {
        return null;
    }
}

// ─── 自动换源筛选 ───

/**
 * 找一个能播放的替代源（自动换源用）。
 * 筛选策略：
 * 1. 标题完全不匹配的（翻唱/无关歌）直接排除；
 * 2. 匹配分越高的（越接近原曲）优先试；
 * 3. 优先返回「非 VIP」的可播放歌曲；
 * 4. 若所有候选都是 VIP，退回第一个能拿到播放地址的（兜底）。
 */
export async function findPlayableReplacement(
    musicItem: IMusic.IMusicItem,
    /** 已经试过并失败的候选（同一次播放内累积），用于换下一个源 */
    exclude?: Set<string>,
): Promise<IMusic.IMusicItem | null> {
    const query = buildChangeSourceQuery(musicItem);
    const plugins = getChangeSourcePlugins(musicItem?.platform);

    interface ICandidate {
        item: IMusic.IMusicItem;
        score: IMatchScore;
    }

    // 1. 并行搜索所有插件（串行时 7 个插件要 10s+，用户等不起），再统一打分
    const searches = await Promise.all(
        plugins.map(async (plugin) => {
            try {
                const result = await pluginManager.callPluginMethod({
                    hash: plugin.hash,
                    method: 'search',
                    args: [query, 1, 'music'],
                });
                return ((result?.data ?? []) as IMusic.IMusicItem[]).slice(
                    0,
                    MAX_CANDIDATES_PER_PLUGIN,
                );
            } catch {
                // 单个音源失败，不影响其它音源
                return [] as IMusic.IMusicItem[];
            }
        }),
    );

    const candidates: ICandidate[] = [];
    for (const items of searches) {
        for (const item of items) {
            const score = scoreMatch(item, musicItem);
            if (score.titleScore === 0) {
                continue; // 标题不匹配 → 排除
            }
            if (exclude?.has(`${item.platform}|${String(item.id)}`)) {
                continue; // 这条已经试过且没能播起来
            }
            candidates.push({ item, score });
        }
    }

    // 2. 匹配分高的（越接近原曲）优先
    candidates.sort((a, b) => b.score.total - a.score.total);

    // 3. 按分数从高到低试播放地址，优先非 VIP；VIP 兜底
    let fallback: IMusic.IMusicItem | null = null;
    for (const candidate of candidates) {
        const playable = await hasPlayableUrl(candidate.item);
        if (!playable) {
            continue;
        }
        if (isVipMarkedMusicItem(candidate.item)) {
            if (!fallback) {
                fallback = candidate.item;
            }
            continue;
        }
        return candidate.item;
    }

    // 兜底：全部候选都是 VIP 时，返回最好的那个（可能也是试听，由调用方验证时长）
    return fallback;
}

// 调试钩子：开发服务器（http://）下暴露判定函数，便于自动化验证（打包产物不暴露）
if (typeof window !== 'undefined' && typeof location !== 'undefined' && location.protocol === 'http:') {
    (window as any).__changeSource = {
        isVipOrTrial,
        isVipMarkedMusicItem,
        isTrialDuration,
        scoreMatch,
    };
}
