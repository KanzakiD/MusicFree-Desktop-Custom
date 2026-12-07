/**
 * cloudSync — 备份信封的读写
 *
 * 序列化格式与 backup 模块的 v1 信封完全一致（version / createdAt / origin / musicSheets），
 * 这样云端 `backup.json` 与 R2 存档、本地备份互相能认。
 * 单独成文件，避免主进程里堆积样板代码。
 */

import { app } from 'electron';
import type { IBackupPlaylist, IBackupProvider } from '@appTypes/infra/backup';
import { MAX_BACKUP_BYTES } from '../common/constant';

/** 解析结果 / 本地产出的最小信封 */
export interface IEnvelope {
    createdAt: number;
    musicSheets: IBackupPlaylist[];
}

/** 从 provider 收集歌单（不含时间戳，供需要自定时间的场景用） */
export function collectSheets(provider: IBackupProvider): IBackupPlaylist[] {
    return provider.getExportablePlaylists().map((sheet) => ({
        id: sheet.id,
        title: sheet.title,
        musicList: provider.getPlaylistMusicRaw(sheet.id),
    }));
}

/** 组成本地信封（带当前时间，不含 origin） */
export function localEnvelope(provider: IBackupProvider): IEnvelope {
    return { createdAt: Date.now(), musicSheets: collectSheets(provider) };
}

/** 组装可上传的完整 v1 信封文本 */
export function buildEnvelope(provider: IBackupProvider, installationId: string): string {
    return JSON.stringify({
        version: 1 as const,
        createdAt: Date.now(),
        origin: {
            platform: 'desktop',
            appVersion: app.getVersion(),
            installationId,
        },
        musicSheets: collectSheets(provider),
    });
}

/** 解析 v1 信封；结构不对时抛错，避免把空数据写进歌单库 */
export function parseEnvelope(raw: string): IEnvelope {
    if (raw.length > MAX_BACKUP_BYTES) throw new Error('云端备份文件过大');
    const data = JSON.parse(raw);
    if (!Array.isArray(data?.musicSheets)) throw new Error('云端备份格式无法识别');

    const musicSheets: IBackupPlaylist[] = data.musicSheets
        .filter((sheet: any) => sheet && Array.isArray(sheet.musicList))
        .map((sheet: any) => ({
            id: typeof sheet.id === 'string' ? sheet.id : '',
            title: typeof sheet.title === 'string' ? sheet.title : '',
            musicList: sheet.musicList.filter(
                (item: any) => item && typeof item.platform === 'string' && item.id != null,
            ),
        }));

    return {
        createdAt: typeof data.createdAt === 'number' ? data.createdAt : Date.now(),
        musicSheets,
    };
}
