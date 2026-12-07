/**
 * cloudSync — 远端 / 本地状态探测
 *
 * 连接或刷新时做一次：看远端目录状态、读云端摘要、和本地比对内容。
 * 抽出来是为了让主进程只管编排，不堆这些细节。
 */

import type { IBackupPlaylist, IBackupProvider } from '@appTypes/infra/backup';
import { compositeKey } from '@common/mediaKey';
import { DEFAULT_REMOTE_DIR, REMOTE_BACKUP_FILE } from '../common/constant';
import type { ICloudStorage } from './cloudStorage';
import { parseEnvelope } from './envelope';
import { compareSheets, decideBranch, type ICompareResult, type ISheetKeys } from './syncLogic';
import { matchSheets } from './sheetMatch';

/** 探测结果（不含 success，由调用方补） */
export type IProbeResult = Pick<
    ICloudSync.IConnectResult,
    'remoteState' | 'remote' | 'local' | 'branch' | 'contentState' | 'diff' | 'conflicts'
>;

/** 本地可导出歌单的统计 */
export function localSummary(provider: IBackupProvider): ICloudSync.ILocalSummary {
    const sheets = provider.getExportablePlaylists();
    const songs = sheets.reduce(
        (sum, sheet) => sum + provider.getPlaylistKeys(sheet.id).length,
        0,
    );
    return { sheetsCount: sheets.length, songsCount: songs };
}

/** 用轻量 key 序列比对云端与本地内容（含歌曲墓碑与整单墓碑） */
export function compareWithLocal(
    provider: IBackupProvider,
    cloudSheets: IBackupPlaylist[],
): ICompareResult {
    const cloud: ISheetKeys[] = cloudSheets.map((sheet) => ({
        id: sheet.id,
        title: sheet.title,
        keys: sheet.musicList.map((item) => compositeKey(item.platform, String(item.id))),
    }));

    const local: ISheetKeys[] = provider.getExportablePlaylists().map((sheet) => ({
        id: sheet.id,
        title: sheet.title,
        keys: provider.getPlaylistKeys(sheet.id),
    }));

    // 先配对：id 不同但内容相关的歌单（例如手机端传来的）要对齐，否则会被当成两个
    const match = matchSheets(cloud, local);

    return compareSheets(
        cloud,
        local,
        provider.getTombstones(),
        provider.getSheetTombstones().map((t) => t.sheetId),
        match,
    );
}

/** 探测远端目录状态并算出该走哪条分支 */
export async function probeSnapshot(
    storage: ICloudStorage,
    remoteDir: string,
    provider: IBackupProvider,
): Promise<IProbeResult> {
    const dir = remoteDir.trim() || DEFAULT_REMOTE_DIR;
    const entries = await storage.list(dir);
    const local = localSummary(provider);

    if (!entries) {
        return { remoteState: 'noDir', branch: decideBranch('noDir', local.songsCount), local };
    }

    const backupStat = await storage.stat(`${dir}/${REMOTE_BACKUP_FILE}`);
    if (!backupStat) {
        return {
            remoteState: 'empty',
            branch: decideBranch('empty', local.songsCount),
            local,
        };
    }

    const raw = await storage.read(`${dir}/${REMOTE_BACKUP_FILE}`);
    const parsed = raw ? parseEnvelope(raw) : null;
    const comparison = parsed ? compareWithLocal(provider, parsed.musicSheets) : null;

    return {
        remoteState: 'hasBackup',
        branch: decideBranch('hasBackup', local.songsCount, comparison),
        contentState: comparison?.state,
        diff: comparison
            ? {
                  cloudOnly: comparison.cloudOnly,
                  localOnly: comparison.localOnly,
                  orderDiffers: comparison.orderDiffers,
              }
            : undefined,
        conflicts: comparison?.conflicts ?? [],
        remote: parsed
            ? {
                  sheetsCount: parsed.musicSheets.length,
                  songsCount: parsed.musicSheets.reduce(
                      (sum, sheet) => sum + sheet.musicList.length,
                      0,
                  ),
                  createdAt: parsed.createdAt,
                  size: backupStat.size,
              }
            : undefined,
        local,
    };
}
