/**
 * cloudSync — 纯逻辑：分支判定与歌单合并
 *
 * 抽成纯函数便于单测，不依赖 Electron / 网络 / 数据库。
 */

import { compositeKey } from '@common/mediaKey';
import type { IBackupPlaylist } from '@appTypes/infra/backup';
import { type IMatchResult, type ISheetConflict, type SheetRelation } from './sheetMatch';

/** 首次连接该走哪条路 */
export type IBranch = 'upload' | 'download' | 'identical' | 'pushDeletes' | 'ask';

/** 一边歌单的比对输入：id + 标题 + 有序的曲目标识序列 */
export interface ISheetKeys {
    id: string;
    title: string;
    keys: string[];
}

/** 内容比对结果 */
export interface ICompareResult {
    state: ICloudSync.ContentState;
    /** 云端有、本地没有、且本地没删过的曲目数（真正需要下载的） */
    cloudOnly: number;
    /** 本地有、云端没有的曲目数 */
    localOnly: number;
    /** 两边曲目集合相同，只是顺序不同 */
    orderDiffers: boolean;
    /** 本地删过、云端还留着的曲目数（要把删除推到云端） */
    deletedLocally: number;
    /** 上述曲目的标识，用于从云端备份里剔除 */
    deletedKeys: string[];
    /** 同名但内容对不上的歌单，需要用户决定怎么处理 */
    conflicts: ISheetConflict[];
}

/** 墓碑输入：只需要 platform + musicId */
export interface ITombstoneKey {
    platform: string;
    musicId: string;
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
export function compareSheets(
    cloud: ISheetKeys[],
    local: ISheetKeys[],
    tombstones: ITombstoneKey[] = [],
    sheetTombstones: string[] = [],
    /** 歌单配对结果：id 不同但内容相关的歌单会被对齐，避免当成两个 */
    match?: IMatchResult,
): ICompareResult {
    const alias = match?.localAlias ?? new Map<string, string>();
    // 整个歌单被删过：云端还留着不算「云端领先」，要推删除
    const deadSheets = new Set(sheetTombstones);
    // 本地墓碑：这些歌是用户主动删的，云端还留着不代表「云端领先」
    const tombstoneKeys = new Set(tombstones.map((t) => `${t.platform}\u0000${t.musicId}`));
    const deletedKeys: string[] = [];
    const cloudById = new Map(cloud.map((sheet) => [sheet.id, sheet.keys]));
    const localById = new Map(
        local.map((sheet) => [alias.get(sheet.id) ?? sheet.id, sheet.keys]),
    );

    let cloudOnly = 0;
    let localOnly = 0;
    /** 集合一致但顺序不同 */
    let orderDiffers = false;

    // 两边的歌单 id 并集，逐个算差集
    const ids = new Set([...cloudById.keys(), ...localById.keys()]);
    for (const id of ids) {
        const cloudKeys = cloudById.get(id) ?? [];
        const localKeys = localById.get(id) ?? [];

        // 整单被用户删掉、云端还留着：整单曲目计入待推删除，不算云端新增
        if (deadSheets.has(id) && !localById.has(id)) {
            deletedKeys.push(...cloudKeys);
            continue;
        }

        const cloudSet = new Set(cloudKeys);
        const localSet = new Set(localKeys);

        for (const key of cloudSet) {
            if (localSet.has(key)) continue;
            if (tombstoneKeys.has(key)) {
                // 本地删过 → 记为待推删除，不算云端新增
                deletedKeys.push(key);
            } else {
                cloudOnly++;
            }
        }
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

    return {
        state,
        cloudOnly,
        localOnly,
        orderDiffers,
        deletedLocally: deletedKeys.length,
        deletedKeys,
        conflicts: match?.conflicts ?? [],
    };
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

    if (!comparison) return localSongs <= 0 ? 'download' : 'ask';

    // 同名歌单内容对不上：必须让用户决定留哪边
    if (comparison.conflicts.length > 0) return 'ask';

    // 本地删过、云端还留着：先把删除推上去。
    // 放在「本地为空 → download」之前，否则「用户删光了所有歌」会被当成「全新安装」全量拉回来
    if (comparison.deletedLocally > 0) return 'pushDeletes';

    if (localSongs <= 0) return 'download';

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

/**
 * 从云端歌单里剔除「本地已删」的歌。
 * 云端还留着、本地已经删过，说明删除还没推上去，不能当成云端新增。
 * 歌单本身保留（可能只是被清空，歌单还要在）。
 */
export function applyTombstones(
    sheets: IBackupPlaylist[],
    tombstones: ITombstoneKey[],
    sheetTombstones: string[] = [],
): IBackupPlaylist[] {
    if (tombstones.length === 0 && sheetTombstones.length === 0) return sheets;
    const dead = new Set(tombstones.map((t) => `${t.platform}\u0000${t.musicId}`));
    const deadSheets = new Set(sheetTombstones);
    return sheets
        .filter((sheet) => !deadSheets.has(sheet.id)) // 整个歌单被删：直接不出现
        .map((sheet) => ({
            ...sheet,
            musicList: sheet.musicList.filter(
                (item) => !dead.has(`${item.platform}\u0000${String(item.id)}`),
            ),
        }));
}

/** 冲突处理方式：留本地 / 留云端 / 两个都留（云端那份改名） */
export type ConflictResolution = 'local' | 'cloud' | 'both';

/** 合并结果统计 */
export interface IMergeStats {
    /** 云端曲目数（合并后在前） */
    fromCloud: number;
    /** 本地独有、追加在后的曲目数 */
    fromLocal: number;
    /** 处理掉的同名冲突数 */
    conflictsResolved: number;
}

export interface IMergeResult {
    sheets: IBackupPlaylist[];
    stats: IMergeStats;
}

export interface IMergeOptions {
    /** 歌单配对结果（id 不同但内容相关的会被对齐） */
    match?: IMatchResult;
    /** 同名冲突的决策，key = `${cloudId}|${localId}` */
    resolutions?: Record<string, ConflictResolution>;
}

/**
 * 合并云端与本地歌单。
 *
 * - id 相同或已配对的歌单合成一个，曲目按配对关系走：
 *   cloudSuperset → 只取云端；localSuperset → 只取本地；overlap → 取并集（云端在前）
 * - 同名冲突按用户决策处理；没给决策时默认两个都留（云端那份改名）
 * - 只有一边有的歌单：云端在前、本地在后
 */
export function mergePlaylists(
    cloud: IBackupPlaylist[],
    local: IBackupPlaylist[],
    options: IMergeOptions = {},
): IMergeResult {
    const { match, resolutions = {} } = options;
    const alias = match?.localAlias ?? new Map<string, string>();

    // 本地按别名归一化到云端 id
    const localByAlias = new Map<string, IBackupPlaylist>();
    for (const sheet of local) {
        localByAlias.set(alias.get(sheet.id) ?? sheet.id, sheet);
    }

    const relationOf = new Map<string, SheetRelation>();
    for (const m of match?.matches ?? []) relationOf.set(m.cloudId, m.relation);

    const conflictOf = new Map<string, ISheetConflict>();
    for (const c of match?.conflicts ?? []) conflictOf.set(c.cloudId, c);

    /** 已被云端那份吸收的本地歌单 id（不能再单独追加） */
    const consumedLocal = new Set<string>();

    const merged: IBackupPlaylist[] = [];
    const takenTitles = new Set<string>();
    let fromCloud = 0;
    let fromLocal = 0;
    let conflictsResolved = 0;

    for (const cloudSheet of cloud) {
        const conflict = conflictOf.get(cloudSheet.id);
        const decision: ConflictResolution = conflict
            ? (resolutions[`${conflict.cloudId}|${conflict.localId}`] ?? 'both')
            : 'both';

        // 冲突且选择留本地：云端这份整个不要，本地那份在后面追加
        if (conflict && decision === 'local') {
            // 留本地：云端这份丢弃，本地那份在下面单独追加
            conflictsResolved++;
            continue;
        }
        if (conflict) {
            conflictsResolved++;
            // 只有「留云端」才丢弃本地那份；「两个都留」本地那份还要在后面追加
            if (decision === 'cloud') consumedLocal.add(conflict.localId);
        }

        const localSheet = localByAlias.get(cloudSheet.id);
        if (localSheet) consumedLocal.add(localSheet.id);

        const relation = relationOf.get(cloudSheet.id);
        const { list, cloudCount, localCount } = mergeSheetItems(
            cloudSheet,
            localSheet,
            relation,
        );
        fromCloud += cloudCount;
        fromLocal += localCount;

        // 冲突选「两个都留」时，云端这份改名避免重名
        const title =
            conflict && decision === 'both'
                ? uniqueTitle(cloudSheet.title || localSheet?.title || '', takenTitles, '（云端）')
                : cloudSheet.title || localSheet?.title || '';
        takenTitles.add(title);

        merged.push({ id: cloudSheet.id, title, musicList: list });
    }

    // 本地独有（含「冲突选留本地」的那份）追加在后面
    for (const localSheet of local) {
        if (consumedLocal.has(localSheet.id)) continue;
        const list = dedupe(localSheet.musicList);
        fromLocal += list.length;
        const title = uniqueTitle(localSheet.title, takenTitles, '');
        takenTitles.add(title);
        merged.push({ id: localSheet.id, title, musicList: list });
    }

    return { sheets: merged, stats: { fromCloud, fromLocal, conflictsResolved } };
}

/** 按配对关系合成单个歌单的曲目 */
function mergeSheetItems(
    cloudSheet: IBackupPlaylist,
    localSheet: IBackupPlaylist | undefined,
    relation: SheetRelation | undefined,
): { list: IMusic.IMusicItem[]; cloudCount: number; localCount: number } {
    const localItems = localSheet?.musicList ?? [];

    // 云端是超集（本地是旧的）：只用云端曲目
    if (relation === 'cloudSuperset') {
        const list = dedupe(cloudSheet.musicList);
        return { list, cloudCount: list.length, localCount: 0 };
    }

    // 本地是超集（本地更新的）：只用本地曲目
    if (relation === 'localSuperset') {
        const list = dedupe(localItems);
        return { list, cloudCount: 0, localCount: list.length };
    }

    // 并集：云端在前，本地独有的追加在后
    const cloudKeys = new Set(cloudSheet.musicList.map(keyOf));
    const seen = new Set<string>();
    const list: IMusic.IMusicItem[] = [];
    let cloudCount = 0;
    let localCount = 0;

    for (const item of cloudSheet.musicList) {
        const key = keyOf(item);
        if (seen.has(key)) continue;
        seen.add(key);
        const localItem = localItems.find((candidate) => keyOf(candidate) === key);
        list.push(pickRicher(item, localItem));
        cloudCount++;
    }
    for (const item of localItems) {
        const key = keyOf(item);
        if (cloudKeys.has(key) || seen.has(key)) continue;
        seen.add(key);
        list.push(item);
        localCount++;
    }

    return { list, cloudCount, localCount };
}

/** 标题重名时加后缀（再重名就加序号） */
export function uniqueTitle(title: string, taken: Set<string>, suffix: string): string {
    const base = title || '未命名歌单';
    const first = suffix ? `${base}${suffix}` : base;
    if (!taken.has(first)) return first;
    for (let i = 2; i < 1000; i++) {
        const candidate = `${first} (${i})`;
        if (!taken.has(candidate)) return candidate;
    }
    return `${first} (${Date.now()})`;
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
