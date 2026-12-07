/**
 * cloudSync — 歌单配对
 *
 * 手机端与桌面端给自建歌单生成 id 的规则不同（各端随机），
 * 只按 id 对齐会把同一个歌单当成两个。这里改成**只看内容**：
 *
 * - 重叠率（按较小一方计）≥ 50% → 认为是同一个歌单
 * - 一方是另一方子集 → 采用曲目多的那份（就是「B 新增了很多曲子」的情况）
 * - 互相都有对方没有的 → 取并集
 * - 名字相同但内容几乎不重叠 → 真冲突，交给用户选
 * - 名字不同且内容不重合 → 本来就是两个歌单，各自保留
 */

import type { ISheetKeys } from './syncLogic';

/** 认为「同一个歌单」的最低重叠率 */
export const SHEET_OVERLAP_THRESHOLD = 0.5;

/** 配对后的关系 */
export type SheetRelation =
    /** 云端包含本地全部曲目（云端更新） */
    | 'cloudSuperset'
    /** 本地包含云端全部曲目（本地更新） */
    | 'localSuperset'
    /** 互相都有对方没有的 */
    | 'overlap';

export interface ISheetMatch {
    cloudId: string;
    localId: string;
    relation: SheetRelation;
    /** 共同曲目数 */
    inter: number;
    /** inter / min(两边曲目数) */
    overlap: number;
}

export interface ISheetConflict {
    cloudId: string;
    localId: string;
    title: string;
    cloudCount: number;
    localCount: number;
    inter: number;
}

export interface IMatchResult {
    matches: ISheetMatch[];
    conflicts: ISheetConflict[];
    /** 本地 id → 云端 id，比对时用它归一化 */
    localAlias: Map<string, string>;
}

/** 集合交集的元素个数 */
function intersect(a: Set<string>, b: Set<string>): number {
    let n = 0;
    for (const key of a) if (b.has(key)) n++;
    return n;
}

/**
 * 给两边的歌单配对。
 *
 * 先让 id 相同的直接对应（各端「我喜欢」都是 favorite，走这条路），
 * 剩下的再按内容重叠率贪心配对。
 */
export function matchSheets(cloud: ISheetKeys[], local: ISheetKeys[]): IMatchResult {
    const localIds = new Set(local.map((s) => s.id));
    const cloudIds = new Set(cloud.map((s) => s.id));

    const restCloud = cloud.filter((s) => !localIds.has(s.id));
    const restLocal = local.filter((s) => !cloudIds.has(s.id));

    // 所有候选对的重叠度
    const candidates: Array<{
        c: ISheetKeys;
        l: ISheetKeys;
        inter: number;
        overlap: number;
        cSize: number;
        lSize: number;
    }> = [];

    for (const c of restCloud) {
        const cSet = new Set(c.keys);
        for (const l of restLocal) {
            const lSet = new Set(l.keys);
            const inter = intersect(cSet, lSet);
            const min = Math.min(cSet.size, lSet.size);
            candidates.push({
                c,
                l,
                inter,
                overlap: min > 0 ? inter / min : 0,
                cSize: cSet.size,
                lSize: lSet.size,
            });
        }
    }

    // 重叠度高的先配，一个歌单只能用一次
    candidates.sort((a, b) => b.overlap - a.overlap || b.inter - a.inter);

    const usedCloud = new Set<string>();
    const usedLocal = new Set<string>();
    const matches: ISheetMatch[] = [];
    const localAlias = new Map<string, string>();

    for (const cand of candidates) {
        if (usedCloud.has(cand.c.id) || usedLocal.has(cand.l.id)) continue;
        if (cand.overlap < SHEET_OVERLAP_THRESHOLD) continue;

        usedCloud.add(cand.c.id);
        usedLocal.add(cand.l.id);

        let relation: SheetRelation;
        if (cand.inter === cand.lSize && cand.lSize < cand.cSize) {
            // 本地所有曲目云端也有，且云端更多 → 用云端
            relation = 'cloudSuperset';
        } else if (cand.inter === cand.cSize && cand.cSize < cand.lSize) {
            // 云端所有曲目本地也有，且本地更多 → 用本地
            relation = 'localSuperset';
        } else {
            relation = 'overlap';
        }

        matches.push({
            cloudId: cand.c.id,
            localId: cand.l.id,
            relation,
            inter: cand.inter,
            overlap: cand.overlap,
        });
        localAlias.set(cand.l.id, cand.c.id);
    }

    // 剩下的：名字相同但内容对不上 → 冲突；名字不同就当两个歌单各自保留
    const conflicts: ISheetConflict[] = [];
    for (const c of restCloud) {
        if (usedCloud.has(c.id)) continue;
        const title = c.title.trim();
        if (!title) continue;
        const sameName = restLocal.find(
            (l) => !usedLocal.has(l.id) && l.title.trim() === title,
        );
        if (!sameName) continue;

        const inter = intersect(new Set(c.keys), new Set(sameName.keys));
        // 内容有一定重合的已在上面配对；这里剩的是几乎对不上的
        conflicts.push({
            cloudId: c.id,
            localId: sameName.id,
            title,
            cloudCount: new Set(c.keys).size,
            localCount: new Set(sameName.keys).size,
            inter,
        });
        usedLocal.add(sameName.id); // 同一对只报一次
    }

    return { matches, conflicts, localAlias };
}
