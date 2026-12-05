/**
 * backup — 主进程层
 *
 * 职责:
 *  1. 编排导出/导入流程（文件 + WebDAV）
 *  2. 文件 I/O（读写备份 JSON）
 *  3. WebDAV 客户端（备份/恢复/测试连接）
 *  4. 进度上报（通过 webContents.send 推送到 renderer）
 *
 * 数据操作全部在主进程闭环完成，renderer 不经手原始歌单数据。
 */
import { app, ipcMain, safeStorage } from 'electron';
import { randomUUID } from 'crypto';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { createClient, type WebDAVClient, AuthType } from 'webdav';
import type { IWindowManager } from '@appTypes/main/windowManager';
import type { IAppConfigReader } from '@appTypes/infra/appConfig';
import type {
    IBackupData,
    IBackupOrigin,
    IBackupProvider,
    IBackupResult,
    IBackupPlaylist,
    RestoreMode,
    IBackupProgress,
    IR2Summary,
} from '@appTypes/infra/backup';
import { LOCAL_PLUGIN_NAME } from '@common/constant';
import {
    IPC,
    R2_BACKUP_PREFIX,
    R2_LATEST_KEY,
    R2_MANIFEST_KEY,
    R2_MAX_OBJECT_BYTES,
    R2_SECRET_FILE_NAME,
    WEBDAV_BACKUP_PATH,
    r2VersionKey,
} from './common/constant';
import { R2Client, type IR2Credentials, type IR2Object } from './r2Client';

class BackupManager {
    private isSetup = false;
    private windowManager!: IWindowManager;
    private appConfig!: IAppConfigReader;
    private backupProvider!: IBackupProvider;

    public setup(deps: {
        windowManager: IWindowManager;
        appConfig: IAppConfigReader;
        backupProvider: IBackupProvider;
    }) {
        if (this.isSetup) return;

        this.windowManager = deps.windowManager;
        this.appConfig = deps.appConfig;
        this.backupProvider = deps.backupProvider;

        this.registerIpcHandlers();
        this.registerR2IpcHandlers();

        this.isSetup = true;
    }

    // ─── 内部方法 ───

    private registerIpcHandlers(): void {
        // ─── 备份到文件 ───

        ipcMain.handle(
            IPC.BACKUP_TO_FILE,
            async (_evt, filePath: string): Promise<IBackupResult> => {
                try {
                    const data = this.buildBackupData();
                    await fsp.writeFile(filePath, JSON.stringify(data), 'utf-8');
                    const songsCount = data.musicSheets.reduce(
                        (sum, s) => sum + s.musicList.length,
                        0,
                    );
                    return {
                        success: true,
                        sheetsCount: data.musicSheets.length,
                        songsCount,
                    };
                } catch (e) {
                    return {
                        success: false,
                        error: e instanceof Error ? e.message : String(e),
                    };
                }
            },
        );

        // ─── 从文件恢复 ───

        ipcMain.handle(
            IPC.RESTORE_FROM_FILE,
            async (_evt, filePath: string, mode: RestoreMode): Promise<IBackupResult> => {
                try {
                    const raw = await fsp.readFile(filePath, 'utf-8');
                    const { musicSheets, localIgnored } = gateLocalSongs(parseBackupData(raw));

                    const importResult = this.backupProvider.importPlaylists(
                        musicSheets,
                        mode,
                        (current, total, playlistTitle) => {
                            this.sendProgress({ current, total, sheetTitle: playlistTitle });
                        },
                    );

                    return {
                        success: true,
                        sheetsCount: importResult.sheetsCount,
                        songsCount: importResult.songsCount,
                        localIgnored,
                    };
                } catch (e) {
                    return {
                        success: false,
                        error: e instanceof Error ? e.message : String(e),
                    };
                }
            },
        );

        // ─── 备份到 WebDAV ───

        ipcMain.handle(IPC.BACKUP_TO_WEBDAV, async (): Promise<IBackupResult> => {
            try {
                const client = this.createWebDAVClient();
                const data = this.buildBackupData();
                const json = JSON.stringify(data);

                // 确保目录存在
                const dirExists = await client.exists('/MusicFree');
                if (!dirExists) {
                    await client.createDirectory('/MusicFree');
                }

                await client.putFileContents(WEBDAV_BACKUP_PATH, json, {
                    overwrite: true,
                    contentLength: Buffer.byteLength(json, 'utf-8'),
                });

                const songsCount = data.musicSheets.reduce((sum, s) => sum + s.musicList.length, 0);
                return {
                    success: true,
                    sheetsCount: data.musicSheets.length,
                    songsCount,
                };
            } catch (e) {
                return {
                    success: false,
                    error: e instanceof Error ? e.message : String(e),
                };
            }
        });

        // ─── 从 WebDAV 恢复 ───

        ipcMain.handle(
            IPC.RESTORE_FROM_WEBDAV,
            async (_evt, mode: RestoreMode): Promise<IBackupResult> => {
                try {
                    const client = this.createWebDAVClient();

                    const exists = await client.exists(WEBDAV_BACKUP_PATH);
                    if (!exists) {
                        return { success: false, error: 'webdav_backup_file_not_exist' };
                    }

                    const raw = (await client.getFileContents(WEBDAV_BACKUP_PATH, {
                        format: 'text',
                    })) as string;
                    const { musicSheets, localIgnored } = gateLocalSongs(parseBackupData(raw));

                    const importResult = this.backupProvider.importPlaylists(
                        musicSheets,
                        mode,
                        (current, total, playlistTitle) => {
                            this.sendProgress({ current, total, sheetTitle: playlistTitle });
                        },
                    );

                    return {
                        success: true,
                        sheetsCount: importResult.sheetsCount,
                        songsCount: importResult.songsCount,
                        localIgnored,
                    };
                } catch (e) {
                    return {
                        success: false,
                        error: e instanceof Error ? e.message : String(e),
                    };
                }
            },
        );

        // ─── 测试 WebDAV 连通性 ───

        ipcMain.handle(IPC.TEST_WEBDAV, async (): Promise<IBackupResult> => {
            try {
                const client = this.createWebDAVClient();
                await client.getDirectoryContents('/');
                return { success: true };
            } catch (e) {
                return {
                    success: false,
                    error: e instanceof Error ? e.message : String(e),
                };
            }
        });
    }

    // ─── Cloudflare R2 云存档 ───

    private registerR2IpcHandlers(): void {
        ipcMain.handle(IPC.TEST_R2, async () => this.testR2());
        ipcMain.handle(IPC.R2_SUMMARY, async () => this.getR2Summary());
        ipcMain.handle(IPC.R2_UPLOAD, async () => this.uploadToR2());
        ipcMain.handle(IPC.R2_RESTORE, async (_evt, mode: RestoreMode) => this.restoreFromR2(mode));
        ipcMain.handle(IPC.R2_SET_SECRET, async (_evt, secret: string) => this.saveR2Secret(secret));
        ipcMain.handle(IPC.R2_SECRET_STATE, async () => ({ hasSecret: this.hasR2Secret() }));
        ipcMain.handle(IPC.R2_CLEAR_SECRET, async () => {
            this.clearR2Secret();
            return { success: true };
        });
    }

    // ─── R2 密钥（DPAPI 加密落盘，不进 config.json） ───

    private get r2SecretPath(): string {
        return path.join(app.getPath('userData'), R2_SECRET_FILE_NAME);
    }

    private hasR2Secret(): boolean {
        try {
            return fs.existsSync(this.r2SecretPath);
        } catch {
            return false;
        }
    }

    private saveR2Secret(secret: string): { success: boolean; error?: string } {
        try {
            const trimmed = (secret ?? '').trim();
            if (!trimmed) return { success: false, error: 'r2_secret_empty' };
            if (!safeStorage.isEncryptionAvailable()) {
                return { success: false, error: 'r2_secret_unavailable' };
            }
            const encrypted = safeStorage.encryptString(trimmed);
            fs.writeFileSync(this.r2SecretPath, encrypted);
            return { success: true };
        } catch (e) {
            return { success: false, error: e instanceof Error ? e.message : String(e) };
        }
    }

    private clearR2Secret(): void {
        try {
            if (fs.existsSync(this.r2SecretPath)) fs.unlinkSync(this.r2SecretPath);
        } catch {
            // 忽略
        }
    }

    private readR2Secret(): string | null {
        try {
            if (!fs.existsSync(this.r2SecretPath)) return null;
            const buf = fs.readFileSync(this.r2SecretPath);
            if (!safeStorage.isEncryptionAvailable()) return null;
            return safeStorage.decryptString(buf);
        } catch {
            return null;
        }
    }

    private getR2Credentials(): IR2Credentials | null {
        const endpoint = (this.appConfig.getConfigByKey('backup.r2.endpoint') ?? '').trim();
        const bucket = (this.appConfig.getConfigByKey('backup.r2.bucket') ?? '').trim();
        const accessKeyId = (this.appConfig.getConfigByKey('backup.r2.accessKeyId') ?? '').trim();
        const secretAccessKey = this.readR2Secret();
        if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) return null;
        return { endpoint, bucket, accessKeyId, secretAccessKey };
    }

    private createR2Client(): R2Client {
        const cred = this.getR2Credentials();
        if (!cred) throw new Error('r2_not_configured');
        return new R2Client(cred);
    }

    private getR2LimitBytes(): number {
        const gb = Number(this.appConfig.getConfigByKey('backup.r2.limitGB'));
        const safeGb = Number.isFinite(gb) && gb > 0 ? gb : 8;
        return Math.max(0.1, Math.min(safeGb, 10)) * 1024 * 1024 * 1024;
    }

    private getR2KeepVersions(): number {
        const n = Number(this.appConfig.getConfigByKey('backup.r2.keepVersions'));
        return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 100) : 10;
    }

    // ─── R2 操作 ───

    /** 测试连通性：列一次桶，顺带算占用 */
    private async testR2(): Promise<IBackupResult & { usedBytes?: number; objectCount?: number }> {
        try {
            const client = this.createR2Client();
            const objects = await client.listObjects('');
            return {
                success: true,
                objectCount: objects.length,
                usedBytes: objects.reduce((sum, o) => sum + o.size, 0),
            };
        } catch (e) {
            return { success: false, error: e instanceof Error ? e.message : String(e) };
        }
    }

    /** 云端摘要：最新存档时间 / 歌单数 / 占用 */
    private async getR2Summary(): Promise<IR2Summary> {
        const configured = !!this.getR2Credentials();
        const limitBytes = this.getR2LimitBytes();
        if (!configured) {
            return {
                configured: false,
                reachable: false,
                versions: 0,
                usedBytes: 0,
                limitBytes,
                objectCount: 0,
            };
        }

        const client = this.createR2Client();
        let objects: IR2Object[];
        try {
            objects = await client.listObjects('');
        } catch (e) {
            return {
                configured: true,
                reachable: false,
                error: e instanceof Error ? e.message : String(e),
                versions: 0,
                usedBytes: 0,
                limitBytes,
                objectCount: 0,
            };
        }

        const versionObjects = objects
            .filter((o) => o.key.startsWith(R2_BACKUP_PREFIX + 'MusicFreeBackup-'))
            .sort((a, b) => b.key.localeCompare(a.key));

        let latest: IR2Summary['latest'];
        try {
            const manifest = JSON.parse(await client.getObjectText(R2_MANIFEST_KEY));
            latest = {
                key: manifest.versionKey ?? R2_LATEST_KEY,
                createdAt: Number(manifest.createdAt) || 0,
                sheetsCount: Number(manifest.sheetsCount) || 0,
                songsCount: Number(manifest.songsCount) || 0,
                size: Number(manifest.size) || 0,
                appVersion: manifest.appVersion,
                platform: manifest.platform,
            };
        } catch {
            // manifest 丢了就退回按版本文件推断（只少一个精确时间）
            const newest = versionObjects[0];
            if (newest) {
                latest = {
                    key: newest.key,
                    createdAt: newest.lastModified ? Date.parse(newest.lastModified) : 0,
                    sheetsCount: 0,
                    songsCount: 0,
                    size: newest.size,
                };
            }
        }

        return {
            configured: true,
            reachable: true,
            latest,
            versions: versionObjects.length,
            usedBytes: objects.reduce((sum, o) => sum + o.size, 0),
            limitBytes,
            objectCount: objects.length,
        };
    }

    /** 上传当前歌单到 R2（含配额守卫与版本清理） */
    private async uploadToR2(): Promise<IBackupResult> {
        try {
            const client = this.createR2Client();
            const data = this.buildBackupData();
            const json = JSON.stringify(data);
            const bytes = Buffer.byteLength(json, 'utf8');

            if (bytes > R2_MAX_OBJECT_BYTES) {
                return { success: false, error: 'r2_object_too_large' };
            }

            // 配额守卫：整个桶已用 + 本次两份（版本 + latest）+ 元信息
            const objects = await client.listObjects('');
            const used = objects.reduce((sum, o) => sum + o.size, 0);
            const limit = this.getR2LimitBytes();
            const need = used + bytes * 2 + 4096;
            if (need > limit) {
                const usedMb = (used / 1024 / 1024).toFixed(1);
                const limitMb = (limit / 1024 / 1024).toFixed(0);
                return {
                    success: false,
                    error: `r2_quota_exceeded|${usedMb}|${limitMb}`,
                };
            }

            const songsCount = data.musicSheets.reduce((sum, s) => sum + s.musicList.length, 0);
            const versionKey = r2VersionKey(data.createdAt);

            await client.putObject(versionKey, json, 'application/json');
            await client.putObject(R2_LATEST_KEY, json, 'application/json');
            await client.putObject(
                R2_MANIFEST_KEY,
                JSON.stringify({
                    createdAt: data.createdAt,
                    sheetsCount: data.musicSheets.length,
                    songsCount,
                    size: bytes,
                    versionKey,
                    appVersion: data.origin?.appVersion,
                    platform: data.origin?.platform,
                }),
                'application/json',
            );

            // 只保留最近 N 个版本
            const keep = this.getR2KeepVersions();
            const stale = objects
                .filter((o) => o.key.startsWith(R2_BACKUP_PREFIX + 'MusicFreeBackup-'))
                .concat({ key: versionKey, size: bytes })
                .filter((o, i, arr) => arr.findIndex((x) => x.key === o.key) === i)
                .sort((a, b) => b.key.localeCompare(a.key))
                .slice(keep);
            for (const o of stale) {
                try {
                    await client.deleteObject(o.key);
                } catch {
                    // 单个删除失败不影响本次上传结果
                }
            }

            return { success: true, sheetsCount: data.musicSheets.length, songsCount };
        } catch (e) {
            return { success: false, error: e instanceof Error ? e.message : String(e) };
        }
    }

    /** 从 R2 恢复（latest → 最新版本文件兜底） */
    private async restoreFromR2(mode: RestoreMode): Promise<IBackupResult> {
        try {
            const client = this.createR2Client();

            let raw: string;
            try {
                raw = await client.getObjectText(R2_LATEST_KEY);
            } catch {
                const objects = await client.listObjects(R2_BACKUP_PREFIX);
                const newest = objects
                    .filter((o) => o.key.startsWith(R2_BACKUP_PREFIX + 'MusicFreeBackup-'))
                    .sort((a, b) => b.key.localeCompare(a.key))[0];
                if (!newest) return { success: false, error: 'r2_backup_not_found' };
                raw = await client.getObjectText(newest.key);
            }

            const { musicSheets, localIgnored } = gateLocalSongs(parseBackupData(raw));
            const importResult = this.backupProvider.importPlaylists(
                musicSheets,
                mode,
                (current, total, playlistTitle) => {
                    this.sendProgress({ current, total, sheetTitle: playlistTitle });
                },
            );

            return {
                success: true,
                sheetsCount: importResult.sheetsCount,
                songsCount: importResult.songsCount,
                localIgnored,
            };
        } catch (e) {
            return { success: false, error: e instanceof Error ? e.message : String(e) };
        }
    }

    /** 组装备份数据（主进程内直接调用 provider，不经 IPC） */
    private buildBackupData(): IBackupData {
        const playlists = this.backupProvider.getExportablePlaylists();
        return {
            version: 1,
            createdAt: Date.now(),
            origin: {
                platform: 'desktop',
                appVersion: globalContext.appVersion,
                installationId: getInstallationId(),
            },
            musicSheets: playlists.map((playlist) => ({
                id: playlist.id,
                title: playlist.title,
                musicList: this.backupProvider
                    .getPlaylistMusicRaw(playlist.id)
                    .map(withoutEmbeddedCover),
            })),
        };
    }

    /** 从 appConfig 读取 WebDAV 配置并创建客户端 */
    private createWebDAVClient(): WebDAVClient {
        const url = this.appConfig.getConfigByKey('backup.webdav.url');
        const username = this.appConfig.getConfigByKey('backup.webdav.username');
        const password = this.appConfig.getConfigByKey('backup.webdav.password');

        if (!url || !username || !password) {
            throw new Error('webdav_data_not_complete');
        }

        return createClient(url, {
            authType: AuthType.Password,
            username,
            password,
        });
    }

    /** 向主窗口发送进度事件 */
    private sendProgress(progress: IBackupProgress) {
        this.windowManager.sendTo('main', IPC.PROGRESS, progress);
    }
}

/**
 * 去掉本地歌曲内嵌的 data URL 封面：播放时会从文件重新读取，留在备份里只会让文件变大。
 * 在线歌曲的字段（含插件给的 data URL 封面）原样保留。
 */
function withoutEmbeddedCover(item: IMusic.IMusicItem): IMusic.IMusicItem {
    if (
        item.platform !== LOCAL_PLUGIN_NAME ||
        typeof item.artwork !== 'string' ||
        !item.artwork.startsWith('data:')
    ) {
        return item;
    }
    const { artwork: _artwork, ...rest } = item;
    return rest as IMusic.IMusicItem;
}

/** 安装标识文件，位于用户数据目录：随应用升级保留，清除数据后重新生成 */
const INSTALLATION_ID_FILE = 'installation-id';
let installationId: string | null = null;

/** 本机安装标识（跨端备份协议 origin.installationId），首次使用时生成 */
function getInstallationId(): string {
    if (installationId) return installationId;
    const file = path.join(globalContext.appPath.userData, INSTALLATION_ID_FILE);
    try {
        installationId = fs.readFileSync(file, 'utf8').trim() || null;
    } catch {
        installationId = null;
    }
    if (!installationId) {
        installationId = randomUUID();
        fs.writeFileSync(file, installationId, 'utf8');
    }
    return installationId;
}

/**
 * 本地歌曲只恢复本机能播放的：
 * - 备份带安装标识：仅同一安装产出的备份恢复本地歌曲
 * - 旧备份没有标识：文件在本机存在才恢复
 * 跳过的歌按 platform + id 去重计数。
 */
function gateLocalSongs(data: IBackupData): {
    musicSheets: IBackupData['musicSheets'];
    localIgnored: number;
} {
    const backupInstallationId = data.origin?.installationId;
    const sameInstallation =
        typeof backupInstallationId === 'string' &&
        backupInstallationId !== '' &&
        backupInstallationId === getInstallationId();
    const ignored = new Set<string>();
    const musicSheets = data.musicSheets.map((playlist) => ({
        ...playlist,
        musicList: playlist.musicList.filter((item) => {
            if (item?.platform !== LOCAL_PLUGIN_NAME || sameInstallation) return true;
            const keep = !backupInstallationId && localFileExists(item);
            if (!keep) ignored.add(String(item.id));
            return keep;
        }),
    }));
    return { musicSheets, localIgnored: ignored.size };
}

/** 本地歌曲对应的文件在本机是否存在（优先 localPath，其次 file:// 地址） */
function localFileExists(item: IMusic.IMusicItem): boolean {
    let filePath = typeof item.localPath === 'string' ? item.localPath : null;
    if (!filePath && typeof item.url === 'string' && item.url.startsWith('file:')) {
        try {
            filePath = fileURLToPath(item.url);
        } catch {
            filePath = null;
        }
    }
    if (!filePath) return false;
    try {
        return fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

/** 手机端 1.0 起的备份信封标识 */
const BACKUP_ENVELOPE_FORMAT = 'musicfree-backup';
/** 「我喜欢」歌单 id：跨端备份协议冻结的 wire 值 */
const FAVORITE_PLAYLIST_ID = 'favorite';

/** 解析备份数据（兼容旧版无 version 字段的格式与手机端 v2 信封） */
function parseBackupData(raw: string): IBackupData {
    const data = JSON.parse(raw);

    // 旧版格式：无 version 字段，直接有 musicSheets 数组
    if (!data.version && Array.isArray(data.musicSheets)) {
        return {
            version: 1,
            createdAt: Date.now(),
            musicSheets: normalizePlaylists(data.musicSheets),
        };
    }

    if (data.version === 1 && Array.isArray(data.musicSheets)) {
        return {
            ...(data as IBackupData),
            origin: parseOrigin(data.origin),
            musicSheets: normalizePlaylists(data.musicSheets),
        };
    }

    // 更高版本按跨端备份协议尽力读取已知段
    if (
        data.format === BACKUP_ENVELOPE_FORMAT &&
        Number.isInteger(data.version) &&
        data.version >= 2
    ) {
        return parseEnvelopeV2(data);
    }

    throw new Error('unsupported_backup_format');
}

/**
 * 手机端 v2 备份（规则见手机端仓库 docs/跨端备份协议.md），桌面端只恢复 sections.musicSheets：
 * - 歌单段须恰有一个「我喜欢」，否则按缺段处理；缺段时报错而不是按空歌单导入，否则覆盖模式会清空现有歌单
 * - 歌单与曲目按 normalizePlaylists 的规则检查
 * - 本地歌曲与其他格式一样，由 gateLocalSongs 按安装标识决定是否恢复
 */
function parseEnvelopeV2(data: any): IBackupData {
    const playlists = data.sections?.musicSheets;
    if (
        !Array.isArray(playlists) ||
        playlists.filter((playlist) => playlist?.id === FAVORITE_PLAYLIST_ID).length !== 1
    ) {
        throw new Error('no_playlists_in_backup');
    }

    return {
        version: 1,
        createdAt: typeof data.createdAt === 'number' ? data.createdAt : Date.now(),
        origin: parseOrigin(data.origin),
        // 先检查全部歌单的结构，再按协议跳过 id 不是文本的歌单
        musicSheets: normalizePlaylists(playlists).filter(
            (_, i) => typeof playlists[i].id === 'string',
        ),
    };
}

/**
 * 备份里的歌单结构必须完整：任一歌单不是对象或曲目列表不是数组时按格式错误处理，
 * 避免覆盖恢复先清空现有歌单、再恢复不出内容。缺 platform / id 的曲目无法入库，丢弃；
 * 其余字段在写库时处理（见 playlist 的 mergeRestoredItem）。
 */
function normalizePlaylists(playlists: any[]): IBackupPlaylist[] {
    if (!playlists.every((playlist) => Array.isArray(playlist?.musicList))) {
        throw new Error('unsupported_backup_format');
    }
    return playlists.map((playlist) => ({
        id: typeof playlist.id === 'string' ? playlist.id : '',
        title: toText(playlist.title),
        musicList: playlist.musicList.filter(isImportableMusicItem).map((item: any) => ({
            ...item,
            id: String(item.id),
        })),
    }));
}

function toText(value: unknown): string {
    if (typeof value === 'string') return value;
    return Number.isFinite(value) ? String(value) : '';
}

function isImportableMusicItem(item: any): boolean {
    const hasId = (typeof item?.id === 'string' && item.id !== '') || Number.isFinite(item?.id);
    return typeof item?.platform === 'string' && item.platform !== '' && hasId;
}

/** 只取 origin 中类型正确的字段 */
function parseOrigin(origin: any): IBackupOrigin | undefined {
    if (!origin || typeof origin !== 'object') return undefined;
    const pick = (value: unknown) => (typeof value === 'string' ? value : undefined);
    return {
        platform: pick(origin.platform),
        appVersion: pick(origin.appVersion),
        installationId: pick(origin.installationId),
    };
}

const backup = new BackupManager();
export default backup;
