/**
 * cloudSync — 纯逻辑：分支判定与歌单合并
 *
 * 抽成纯函数便于单测，不依赖 Electron / 网络 / 数据库。
 */

import { compositeKey } from '@common/mediaKey';
import type { IBackupPlaylist } from '@appTypes/infra/backup';

/** 首次连接该走哪条路 */
export type IBranch = 'upload' | 'download' | 'identical' | 'ask';

/** 一边歌单的比对输入：id + 有序的曲目标识序列 */
export interface ISheetKeys {
    id: string;
    keys: string[];
}

/** 内容比对结果 */
export interface ICompareResult {
    state: ICloudSync.ContentState;
    /** 云端有、本地没有的曲目数 */
    cloudOnly: number;
    /** 本地有、云端没有的曲目数 */
    localOnly: number;
    /** 两边曲目集合相同，只是顺序不同 */
    orderDiffers: boolean;
}

/**
 * 比对两边内容（不读取完整曲目，只比 platform\0id 序列）。
 *
 * 规则：
 * - 逐歌单求差集；歌单 id 只在一侧出现时，该歌单的曲目全部计入独有
 * - 无差异且顺序一致 → identical
 * - 无差异但顺序不同 → 仍报 divergent（顺序是数据的一部分，交给用户决定）
 * - 只有云端有新增 → cloudAhead（本地是云端子集，下载不会丢数据）
 * - 只有本地有新增 → localAhead（云端是本地子集，上传不会丢数据）
 * - 两边各有对方没有的 → diverged（真冲突，必须让用户选）
 */
export function compareSheets(cloud: ISheetKeys[], local: ISheetKeys[]): ICompareResult {
    const cloudById = new Map(cloud.map((sheet) => [sheet.id, sheet.keys]));
    const localById = new Map(local.map((sheet) => [sheet.id, sheet.keys]));

    let cloudOnly = 0;
    let localOnly = 0;
    /** 集合一致但顺序不同 */
    let orderDiffers = false;

    // 两边的歌单 id 并集，逐个算差集
    const ids = new Set([...cloudById.keys(), ...localById.keys()]);
    for (const id of ids) {
        const cloudKeys = cloudById.get(id) ?? [];
        const localKeys = localById.get(id) ?? [];

        const cloudSet = new Set(cloudKeys);
        const localSet = new Set(localKeys);

        for (const key of cloudSet) if (!localSet.has(key)) cloudOnly++;
        for (const key of localSet) if (!cloudSet.has(key)) localOnly++;

        // 只在一侧存在的歌单：曲目已全部计入独有，不再比顺序
        if (!cloudById.has(id) || !localById.has(id)) continue;

        if (!orderDiffers && cloudSet.size === localSet.size) {
            // 集合大小相同且没有差集时才会走到这里，逐项比顺序
            for (let i = 0; i < cloudKeys.length; i++) {
                if (cloudKeys[i] !== localKeys[i]) {
                    orderDiffers = true;
                    break;
                }
            }
        }
    }

    let state: ICloudSync.ContentState;
    if (cloudOnly === 0 && localOnly === 0 && !orderDiffers) {
        state = 'identical';
    } else if (cloudOnly === 0 && localOnly === 0) {
        // 数据相同、顺序不同：按冲突处理，避免悄悄改掉用户排好的顺序
        state = 'diverged';
    } else if (localOnly === 0) {
        state = 'cloudAhead';
    } else if (cloudOnly === 0) {
        state = 'localAhead';
    } else {
        state = 'diverged';
    }

    return { state, cloudOnly, localOnly, orderDiffers };
}

/**
 * 首次连接该走哪条路：
 * - 远端没目录 / 空目录 → 全量上传
 * - 远端有备份、本地一首歌都没有 → 云端覆盖本地
 * - 内容一致 → 什么都不做
 * - 一方是另一方的超集 → 自动补齐（不会丢数据，不必打扰用户）
 * - 真冲突 → 交给用户选
 */
export function decideBranch(
    remoteState: ICloudSync.RemoteState,
    localSongs: number,
    comparison?: ICompareResult | null,
): IBranch {
    if (remoteState === 'noDir' || remoteState === 'empty') return 'upload';
    if (localSongs <= 0) return 'download';
    if (!comparison) return 'ask';

    switch (comparison.state) {
        case 'identical':
            return 'identical';
        case 'cloudAhead':
            return 'download';
        case 'localAhead':
            return 'upload';
        default:
            return 'ask';
    }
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
