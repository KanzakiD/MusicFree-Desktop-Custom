/**
 * sourceLineage — 换源血缘
 *
 * 问题背景：换源会把播放队列里的歌换成另一个平台的条目（platform + id 都变），
 * 但「每日推荐 / 排行榜 / 搜索结果」这类实时列表的数据不会跟着变，
 * 播放高亮靠 platform + id 比对，于是换源后高亮就消失了。
 *
 * 解法：换源成功时记一条「新源键 → 最初原歌键」，列表行判定高亮时，
 * 除了直接比对，再查一次这张表——当前播放的是换来的源，但它认的原歌在这一行，也算高亮。
 *
 * 数据量很小（一首歌一条），持久化在 localStorage，重启后播放恢复的新源仍能对上原歌。
 */

import { atom, getDefaultStore } from 'jotai';
import { syncKV } from '@renderer/common/kvStore';
import { compositeKey, isSameMedia } from '@common/mediaKey';

export interface ILineageEntry {
    /** 换源后的条目键：platform|id */
    newKey: string;
    /** 最初的原歌键：platform|id */
    originKey: string;
}

/** 最多保留多少条，超出丢最早的（防 localStorage 无限增长） */
const MAX_ENTRIES = 300;

const store = getDefaultStore();

const keyOf = (item: { platform: string; id: string | number }) =>
    compositeKey(item.platform, String(item.id));

/** 当前血缘表（数组，按插入顺序，便于裁剪） */
export const sourceLineageAtom = atom<ILineageEntry[]>(
    syncKV.get('player.sourceLineage') ?? [],
);

function commit(next: ILineageEntry[]): void {
    store.set(sourceLineageAtom, next);
    syncKV.set('player.sourceLineage', next);
}

/**
 * 记录一次换源：original → replacement。
 *
 * - 链式换源（A→B，之后 B→C）会归到最初的原歌 A，避免血缘断裂
 * - 换回最初的原歌时（C→A），清掉这条链，不然会留下无用的映射
 */
export function recordLineage(
    original: { platform: string; id: string | number },
    replacement: { platform: string; id: string | number },
): void {
    const oldKey = keyOf(original);
    const newKey = keyOf(replacement);
    if (oldKey === newKey) return;

    const prev = store.get(sourceLineageAtom);
    // original 本身也是换来的 → 往上追到最初的原歌
    const base = prev.find((e) => e.newKey === oldKey)?.originKey ?? oldKey;

    if (base === newKey) {
        // 换回了最初的原歌：整条链作废
        commit(prev.filter((e) => e.newKey !== newKey && e.newKey !== oldKey));
        return;
    }

    const next = prev.filter((e) => e.newKey !== newKey);
    next.push({ newKey, originKey: base });
    while (next.length > MAX_ENTRIES) next.shift();
    commit(next);
}

/** 取某个条目键对应的最初原歌键（不是换来的条目时返回 null） */
export function getOriginKey(
    item: { platform: string; id: string | number } | null | undefined,
    lineage: ILineageEntry[],
): string | null {
    if (!item || lineage.length === 0) return null;
    const key = keyOf(item);
    return lineage.find((e) => e.newKey === key)?.originKey ?? null;
}

/**
 * 列表行是否应高亮为「正在播放」。
 * 命中条件：就是当前歌曲，或者当前歌曲是从这一行换源得来的。
 */
export function isActiveMedia(
    rowItem: { platform: string; id: string | number } | null | undefined,
    currentMusic: { platform: string; id: string | number } | null | undefined,
    lineage: ILineageEntry[],
): boolean {
    if (!rowItem || !currentMusic) return false;
    if (isSameMedia(rowItem as any, currentMusic as any)) return true;
    const originKey = getOriginKey(currentMusic, lineage);
    return originKey !== null && originKey === keyOf(rowItem);
}

// 调试钩子：开发服务器（http://）下暴露血缘表，便于自动化验证（打包产物不暴露）
if (typeof window !== 'undefined' && typeof location !== 'undefined' && location.protocol === 'http:') {
    (window as any).__sourceLineage = () => store.get(sourceLineageAtom);
    (window as any).__recordLineage = recordLineage;
}
