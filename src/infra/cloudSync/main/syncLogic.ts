/**
 * cloudSync — 纯逻辑：分支判定与歌单合并
 *
 * 抽成纯函数便于单测，不依赖 Electron / 网络 / 数据库。
 */

import { compositeKey } from '@common/mediaKey';
import type { IBackupPlaylist } from '@appTypes/infra/backup';

/** 首次连接该走哪条路 */
export type IBranch = 'upload' | 'download' | 'ask';

/**
 * 三种分支判定：
 * - 远端没目录 / 空目录 → 全量上传
 * - 远端有备份、本地没有任何歌单曲目 → 云端覆盖本地
 * - 两边都有 → 交给用户选（合并 / 云端覆盖）
 */
export function decideBranch(
    remoteState: ICloudSync.RemoteState,
    localSongs: number,
): IBranch {
    if (remoteState === 'noDir' || remoteState === 'empty') return 'upload';
    if (localSongs <= 0) return 'download';
    return 'ask';
}

/** 合并结果统计 */
export interface IMergeStats {
    /** 云端曲目数（合并后在前） */
    fromCloud: number;
    /** 本地独有、追加在后的曲目数 */
    fromLocal: number;
}

export interface IMergeResult {
    sheets: IBackupPlaylist[];
    stats: IMergeStats;
}

/**
 * 合并云端与本地歌单：云端曲目排前面。
 *
 * 规则：
 * - 歌单按 id 对应；只有云端有的歌单原样带过来；只有本地有的歌单排在后面
 * - 曲目按 platform + id 去重
 * - 重复项：保留字段更全的那份元数据（云端/本地择优），不重复插入
 * - 顺序：云端顺序在前，本地独有的按本地原顺序追加
 */
export function mergePlaylists(
    cloud: IBackupPlaylist[],
    local: IBackupPlaylist[],
): IMergeResult {
    const localById = new Map(local.map((sheet) => [sheet.id, sheet]));
    const cloudIds = new Set(cloud.map((sheet) => sheet.id));

    let fromCloud = 0;
    let fromLocal = 0;

    const merged: IBackupPlaylist[] = cloud.map((cloudSheet) => {
        const localSheet = localById.get(cloudSheet.id);
        const localItems = localSheet?.musicList ?? [];

        const cloudKeys = new Set(cloudSheet.musicList.map(keyOf));
        const seen = new Set<string>();
        const list: IMusic.IMusicItem[] = [];

        for (const item of cloudSheet.musicList) {
            const key = keyOf(item);
            if (seen.has(key)) continue; // 云端自身重复也要去重
            seen.add(key);
            // 同名同源时用本地那份更完整的元数据（本地是显示权威）
            const localItem = localItems.find((candidate) => keyOf(candidate) === key);
            list.push(pickRicher(item, localItem));
            fromCloud++;
        }

        for (const item of localItems) {
            const key = keyOf(item);
            if (cloudKeys.has(key) || seen.has(key)) continue;
            seen.add(key);
            list.push(item);
            fromLocal++;
        }

        return { id: cloudSheet.id, title: cloudSheet.title || localSheet?.title || '', musicList: list };
    });

    // 只有本地有的歌单：追加在云端歌单后面，保持本地顺序
    for (const localSheet of local) {
        if (cloudIds.has(localSheet.id)) continue;
        const list = dedupe(localSheet.musicList);
        fromLocal += list.length;
        merged.push({ id: localSheet.id, title: localSheet.title, musicList: list });
    }

    return { sheets: merged, stats: { fromCloud, fromLocal } };
}

/** 以 platform + id 作为去重键 */
function keyOf(item: IMedia.IMediaBase | IMusic.IMusicItem): string {
    return compositeKey(item.platform, String(item.id));
}

/** 本地优先取更完整的字段；两边都没有就保留云端 */
function pickRicher(
    cloudItem: IMusic.IMusicItem,
    localItem?: IMusic.IMusicItem,
): IMusic.IMusicItem {
    if (!localItem) return cloudItem;
    return {
        ...cloudItem,
        title: localItem.title || cloudItem.title,
        artist: localItem.artist || cloudItem.artist,
        album: localItem.album || cloudItem.album,
        artwork: localItem.artwork || cloudItem.artwork,
        duration: localItem.duration || cloudItem.duration,
    };
}

/** 单个歌单内部去重，保留首次出现的位置与数据 */
function dedupe(items: IMusic.IMusicItem[]): IMusic.IMusicItem[] {
    const seen = new Set<string>();
    const result: IMusic.IMusicItem[] = [];
    for (const item of items) {
        const key = keyOf(item);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(item);
    }
    return result;
}
