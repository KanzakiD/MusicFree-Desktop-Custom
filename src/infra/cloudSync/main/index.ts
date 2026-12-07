/**
 * cloudSync — 主进程层
 *
 * 职责：
 *  1. 保存连接配置与加密密码（safeStorage / DPAPI）
 *  2. 建立 / 断开三种协议的连接（统一走 cloudStorage 接口）
 *  3. 探测远端目录状态、编排「上传 / 下载 / 合并」三种同步
 *  4. 通过 IPC 向渲染层暴露操作
 *
 * 序列化复用 backup 的 v1 信封（version / createdAt / origin / musicSheets），
 * 不另造格式；R2 的代码完全不动。
 */

import { app, ipcMain, safeStorage } from 'electron';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { IWindowManager } from '@appTypes/main/windowManager';
import type { IAppConfig, IAppConfigReader, ConfigSource } from '@appTypes/infra/appConfig';
import type { IBackupPlaylist, IBackupProvider } from '@appTypes/infra/backup';
import {
    CLOUD_PASSWORD_FILE,
    DEFAULT_PORTS,
    DEFAULT_REMOTE_DIR,
    IPC,
    MAX_BACKUP_BYTES,
    REMOTE_BACKUP_FILE,
    REMOTE_META_FILE,
} from '../common/constant';
import type { ICloudAuth, ICloudStorage } from './cloudStorage';
import { FtpStorage } from './ftpStorage';
import { SftpStorage } from './sftpStorage';
import { compositeKey } from '@common/mediaKey';
import {
    compareSheets,
    decideBranch,
    mergePlaylists,
    type ICompareResult,
    type ISheetKeys,
} from './syncLogic';

/** appConfig 的读写合集（主进程实例同时具备这两组能力） */
type IAppConfigAccess = IAppConfigReader & {
    setConfig(data: IAppConfig, patchMode?: boolean, source?: ConfigSource): Promise<void>;
};

/**
 * 本机安装标识：与 backup 模块共用同一个文件（userData/installation-id），
 * 保证两边写出的 origin.installationId 一致。
 */
let cachedInstallationId: string | null = null;
function getInstallationId(): string {
    if (cachedInstallationId) return cachedInstallationId;
    const file = path.join(app.getPath('userData'), 'installation-id');
    try {
        cachedInstallationId = fs.readFileSync(file, 'utf8').trim() || null;
    } catch {
        cachedInstallationId = null;
    }
    if (!cachedInstallationId) {
        cachedInstallationId = randomUUID();
        try {
            fs.writeFileSync(file, cachedInstallationId, 'utf8');
        } catch {
            // 写不进去也不影响本次运行
        }
    }
    return cachedInstallationId;
}

/** 把底层错误翻译成用户能看懂的提示 */
function describeError(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    const code = (error as { code?: string | number } | null)?.code;
    if (/not_connected/.test(raw)) return '尚未连接服务器';
    if (/ECONNREFUSED/i.test(raw) || code === 'ECONNREFUSED') return '服务器拒绝连接，请检查地址和端口';
    if (/ENOTFOUND|EAI_AGAIN/i.test(raw) || code === 'ENOTFOUND') return '服务器地址无法解析';
    if (/ETIMEDOUT|timeout|timed out/i.test(raw) || code === 'ETIMEDOUT')
        return '服务器连接超时';
    if (/authentication|login|530|auth/i.test(raw)) return '账号或密码不正确';
    if (/certificate|self.signed|depth zero/i.test(raw))
        return '服务器证书校验失败，可在下方允许自签名证书后重试';
    if (/ECONNRESET/i.test(raw)) return '连接被服务器中断';
    if (/550|cannot find the path|no such file/i.test(raw))
        return '远端目录不存在或当前账号没有写权限（检查远端目录名与账号权限）';
    return raw || '服务器连接失败';
}

export class CloudSyncManager {
    private isSetup = false;
    private windowManager!: IWindowManager;
    private appConfig!: IAppConfigAccess;
    private backupProvider!: IBackupProvider;

    /** 当前连接（断开后置空） */
    private storage: ICloudStorage | null = null;
    private activeAuth: ICloudAuth | null = null;

    public setup(deps: {
        windowManager: IWindowManager;
        appConfig: IAppConfigAccess;
        backupProvider: IBackupProvider;
    }) {
        if (this.isSetup) return;
        this.isSetup = true;
        this.windowManager = deps.windowManager;
        this.appConfig = deps.appConfig;
        this.backupProvider = deps.backupProvider;

        this.registerIpc();
    }

    public dispose() {
        void this.disconnectStorage();
    }

    // ─── IPC 注册 ───

    private registerIpc() {
        ipcMain.handle(IPC.GET_CONFIG, () => this.getConfig());

        ipcMain.handle(
            IPC.SAVE_CONFIG,
            (_evt, config: ICloudSync.IConfig, password: string | null) =>
                this.saveConfig(config, password),
        );

        ipcMain.handle(IPC.CREDENTIAL_STATE, () => this.getCredentialState());

        ipcMain.handle(IPC.CLEAR_PASSWORD, () => {
            this.clearPassword();
            return this.getCredentialState();
        });

        ipcMain.handle(
            IPC.TEST_CONNECTION,
            (_evt, config: ICloudSync.IConfig, password: string | null) =>
                this.testConnection(config, password),
        );

        ipcMain.handle(IPC.CONNECT, () => this.connect());

        ipcMain.handle(IPC.DISCONNECT, async () => {
            await this.disconnectStorage();
        });

        ipcMain.handle(IPC.IS_CONNECTED, () => this.storage !== null);

        ipcMain.handle(IPC.SYNC, (_evt, mode: ICloudSync.SyncMode) => this.sync(mode));
    }

    // ─── 配置与凭据 ───

    private getConfig(): ICloudSync.IConfig {
        const protocol = (this.appConfig.getConfigByKey('cloud.protocol') ??
            'ftp') as ICloudSync.Protocol;
        return {
            protocol,
            host: this.appConfig.getConfigByKey('cloud.host') ?? '',
            port:
                this.appConfig.getConfigByKey('cloud.port') ?? DEFAULT_PORTS[protocol] ?? 21,
            username: this.appConfig.getConfigByKey('cloud.username') ?? '',
            remoteDir: this.appConfig.getConfigByKey('cloud.remoteDir') || DEFAULT_REMOTE_DIR,
            allowSelfSigned: this.appConfig.getConfigByKey('cloud.allowSelfSigned') ?? false,
        };
    }

    private saveConfig(
        config: ICloudSync.IConfig,
        password: string | null,
    ): ICloudSync.ICredentialState {
        // setConfig 只接受整对象（patchMode 合并），一次写完六个键
        void this.appConfig.setConfig({
            'cloud.protocol': config.protocol,
            'cloud.host': config.host.trim(),
            'cloud.port': Number(config.port) || DEFAULT_PORTS[config.protocol],
            'cloud.username': config.username.trim(),
            'cloud.remoteDir': config.remoteDir.trim() || DEFAULT_REMOTE_DIR,
            'cloud.allowSelfSigned': !!config.allowSelfSigned,
        });

        // 密码只在用户真的输入了新值时才更新，避免「只改端口」把密码清空
        if (password !== null && password !== '') {
            this.writePassword(password);
        }
        return this.getCredentialState();
    }

    private passwordPath(): string {
        return path.join(app.getPath('userData'), CLOUD_PASSWORD_FILE);
    }

    private writePassword(password: string) {
        if (!safeStorage.isEncryptionAvailable()) {
            throw new Error('当前系统不支持加密存储，无法保存密码');
        }
        fs.writeFileSync(this.passwordPath(), safeStorage.encryptString(password));
    }

    private readPassword(): string {
        try {
            const buf = fs.readFileSync(this.passwordPath());
            return safeStorage.decryptString(buf);
        } catch {
            return '';
        }
    }

    private getCredentialState(): ICloudSync.ICredentialState {
        return {
            hasPassword: fs.existsSync(this.passwordPath()),
            encryptionAvailable: safeStorage.isEncryptionAvailable(),
        };
    }

    private clearPassword() {
        try {
            fs.unlinkSync(this.passwordPath());
        } catch {
            // 不存在时忽略
        }
    }

    // ─── 连接 ───

    private buildAuth(config: ICloudSync.IConfig, password: string): ICloudAuth {
        return {
            protocol: config.protocol,
            host: config.host.trim(),
            port: Number(config.port) || DEFAULT_PORTS[config.protocol],
            username: config.username.trim(),
            password,
            remoteDir: config.remoteDir.trim() || DEFAULT_REMOTE_DIR,
            allowSelfSigned: !!config.allowSelfSigned,
        };
    }

    private createStorage(auth: ICloudAuth): ICloudStorage {
        return auth.protocol === 'sftp' ? new SftpStorage(auth) : new FtpStorage(auth);
    }

    /** 测试连接：单独建连、探测，然后立刻断开，不影响当前会话 */
    private async testConnection(
        config: ICloudSync.IConfig,
        password: string | null,
    ): Promise<ICloudSync.IConnectResult> {
        const effectivePassword = password !== null && password !== '' ? password : this.readPassword();
        if (!config.host.trim()) return { success: false, error: '请先填写服务器地址' };
        if (!effectivePassword) return { success: false, error: '请先填写密码' };

        const storage = this.createStorage(this.buildAuth(config, effectivePassword));
        try {
            await storage.connect();
            const snapshot = await this.snapshot(storage, config);
            return { success: true, ...snapshot };
        } catch (e) {
            return { success: false, error: describeError(e) };
        } finally {
            await storage.disconnect();
        }
    }

    /** 建立并保留连接 */
    private async connect(): Promise<ICloudSync.IConnectResult> {
        const config = this.getConfig();
        if (!config.host.trim()) return { success: false, error: '请先填写服务器地址' };
        const password = this.readPassword();
        if (!password) return { success: false, error: '请先填写密码' };

        await this.disconnectStorage();

        const auth = this.buildAuth(config, password);
        const storage = this.createStorage(auth);
        try {
            await storage.connect();
            this.storage = storage;
            this.activeAuth = auth;
            const snapshot = await this.snapshot(storage, config);
            return { success: true, ...snapshot };
        } catch (e) {
            await storage.disconnect();
            return { success: false, error: describeError(e) };
        }
    }

    private async disconnectStorage() {
        const storage = this.storage;
        this.storage = null;
        this.activeAuth = null;
        if (storage) await storage.disconnect();
    }

    // ─── 探测远端 / 本地 ───

    private async snapshot(
        storage: ICloudStorage,
        config: ICloudSync.IConfig,
    ): Promise<
        Pick<
            ICloudSync.IConnectResult,
            'remoteState' | 'remote' | 'local' | 'branch' | 'contentState' | 'diff'
        >
    > {
        const remoteDir = config.remoteDir.trim() || DEFAULT_REMOTE_DIR;
        const entries = await storage.list(remoteDir);

        const local = this.localSummary();

        if (!entries) {
            return { remoteState: 'noDir', branch: decideBranch('noDir', local.songsCount), local };
        }

        const backupStat = await storage.stat(`${remoteDir}/${REMOTE_BACKUP_FILE}`);
        if (!backupStat) {
            return {
                remoteState: 'empty',
                branch: decideBranch('empty', local.songsCount),
                local,
            };
        }

        const raw = await storage.read(`${remoteDir}/${REMOTE_BACKUP_FILE}`);
        const parsed = raw ? this.parseEnvelope(raw) : null;

        // 内容比对：只比 platform\0id 的有序序列，不解析完整曲目（1785 首约 1ms）
        const comparison = parsed ? this.compareWithLocal(parsed.musicSheets) : null;
        const branch = decideBranch('hasBackup', local.songsCount, comparison);

        return {
            remoteState: 'hasBackup',
            branch,
            contentState: comparison?.state,
            diff: comparison
                ? {
                      cloudOnly: comparison.cloudOnly,
                      localOnly: comparison.localOnly,
                      orderDiffers: comparison.orderDiffers,
                  }
                : undefined,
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

    /** 用轻量 key 序列比对云端与本地内容 */
    private compareWithLocal(cloudSheets: IBackupPlaylist[]): ICompareResult {
        const cloud: ISheetKeys[] = cloudSheets.map((sheet) => ({
            id: sheet.id,
            keys: sheet.musicList.map((item) => compositeKey(item.platform, String(item.id))),
        }));

        const local: ISheetKeys[] = this.backupProvider
            .getExportablePlaylists()
            .map((sheet) => ({
                id: sheet.id,
                keys: this.backupProvider.getPlaylistKeys(sheet.id),
            }));

        return compareSheets(cloud, local);
    }

    private localSummary(): ICloudSync.ILocalSummary {
        const sheets = this.backupProvider.getExportablePlaylists();
        const songs = sheets.reduce(
            (sum, sheet) => sum + this.backupProvider.getPlaylistMusicRaw(sheet.id).length,
            0,
        );
        return { sheetsCount: sheets.length, songsCount: songs };
    }

    // ─── 信封序列化（与 backup 的 v1 完全一致） ───

    private buildEnvelope(): string {
        const sheets = this.backupProvider.getExportablePlaylists();
        const data = {
            version: 1 as const,
            createdAt: Date.now(),
            origin: {
                platform: 'desktop',
                appVersion: app.getVersion(),
                installationId: getInstallationId(),
            },
            musicSheets: sheets.map((sheet) => ({
                id: sheet.id,
                title: sheet.title,
                musicList: this.backupProvider.getPlaylistMusicRaw(sheet.id),
            })),
        };
        return JSON.stringify(data);
    }

    /** 解析 v1 信封；结构不对时抛错，避免把空数据写进歌单库 */
    private parseEnvelope(raw: string): {
        createdAt: number;
        musicSheets: IBackupPlaylist[];
    } {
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

    private localEnvelope(): { createdAt: number; musicSheets: IBackupPlaylist[] } {
        const sheets = this.backupProvider.getExportablePlaylists();
        return {
            createdAt: Date.now(),
            musicSheets: sheets.map((sheet) => ({
                id: sheet.id,
                title: sheet.title,
                musicList: this.backupProvider.getPlaylistMusicRaw(sheet.id),
            })),
        };
    }

    // ─── 同步 ───

    private async sync(mode: ICloudSync.SyncMode): Promise<ICloudSync.ISyncResult> {
        const storage = this.storage;
        const auth = this.activeAuth;
        if (!storage || !auth) return { success: false, error: '尚未连接服务器' };

        const dir = auth.remoteDir;
        try {
            // 远端目录不存在时先建（空目录分支也要能写进去）
            await storage.mkdir(dir);

            if (mode === 'upload') {
                return await this.upload(storage, dir);
            }

            // 下载 / 合并都要先取云端数据
            const raw = await storage.read(`${dir}/${REMOTE_BACKUP_FILE}`);
            if (!raw) return { success: false, error: '云端没有找到备份文件' };
            const cloud = this.parseEnvelope(raw);

            if (mode === 'download') {
                const result = this.backupProvider.importPlaylists(
                    cloud.musicSheets,
                    'overwrite',
                    undefined,
                    { preserveIds: true },
                );
                await this.writeMeta(storage, dir, 'download');
                return {
                    success: true,
                    mode,
                    sheetsCount: result.sheetsCount,
                    songsCount: result.songsCount,
                };
            }

            // merge：云端在前，本地独有追加在后，整体覆盖写入本地，再把结果传回云端
            const local = this.localEnvelope();
            const { sheets, stats } = mergePlaylists(cloud.musicSheets, local.musicSheets);
            const result = this.backupProvider.importPlaylists(sheets, 'overwrite', undefined, {
                preserveIds: true,
            });
            const uploadResult = await this.upload(storage, dir);
            if (!uploadResult.success) return uploadResult;

            return {
                success: true,
                mode,
                sheetsCount: result.sheetsCount,
                songsCount: result.songsCount,
                addedFromCloud: stats.fromCloud,
                addedFromLocal: stats.fromLocal,
            };
        } catch (e) {
            return { success: false, error: describeError(e) };
        }
    }

    private async upload(
        storage: ICloudStorage,
        dir: string,
    ): Promise<ICloudSync.ISyncResult> {
        // 上传前再取一次，保证与本地库当场一致
        const envelope = this.buildEnvelope();
        await storage.write(`${dir}/${REMOTE_BACKUP_FILE}`, envelope);
        await this.writeMeta(storage, dir, 'upload');

        const parsed = JSON.parse(envelope);
        return {
            success: true,
            mode: 'upload',
            sheetsCount: parsed.musicSheets.length,
            songsCount: parsed.musicSheets.reduce(
                (sum: number, sheet: any) => sum + sheet.musicList.length,
                0,
            ),
        };
    }

    /** 同步元数据骨架（P2 会填 songs / tombstones） */
    private async writeMeta(
        storage: ICloudStorage,
        dir: string,
        mode: ICloudSync.SyncMode,
    ) {
        const meta = {
            revision: Date.now(),
            deviceId: getInstallationId(),
            lastSyncAt: Date.now(),
            lastMode: mode,
        };
        await storage.write(`${dir}/${REMOTE_META_FILE}`, JSON.stringify(meta));
    }
}

const cloudSync = new CloudSyncManager();
export default cloudSync;
