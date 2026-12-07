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

import { app, ipcMain } from 'electron';
import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { IWindowManager } from '@appTypes/main/windowManager';
import type { IAppConfig, IAppConfigReader, ConfigSource } from '@appTypes/infra/appConfig';
import type { IBackupPlaylist, IBackupProvider } from '@appTypes/infra/backup';
import {
    DEFAULT_PORTS,
    DEFAULT_REMOTE_DIR,
    IPC,
    REMOTE_BACKUP_FILE,
    REMOTE_META_FILE,
    TOMBSTONE_RETENTION_MS,
} from '../common/constant';
import type { ICloudAuth, ICloudStorage } from './cloudStorage';
import { FtpStorage } from './ftpStorage';
import { SftpStorage } from './sftpStorage';
import { describeError } from './errors';
import { AutoSyncScheduler } from './autoSync';
import { probeSnapshot } from './probe';
import { clearPassword, credentialState, readPassword, writePassword } from './credentials';
import {
    buildEnvelope,
    localEnvelope,
    parseEnvelope,
} from './envelope';
import {
    applyTombstones,
    mergePlaylists,
    type ISheetKeys,
    type ITombstoneKey,
} from './syncLogic';
import { matchSheets } from './sheetMatch';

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


export class CloudSyncManager {
    private isSetup = false;
    private windowManager!: IWindowManager;
    private appConfig!: IAppConfigAccess;
    private backupProvider!: IBackupProvider;

    /** 当前连接（断开后置空） */
    private storage: ICloudStorage | null = null;
    private activeAuth: ICloudAuth | null = null;
    /** 上次连接成功时的探测结果，弹窗重开时用它恢复界面 */
    private lastSnapshot: Omit<ICloudSync.IConnectResult, 'success'> | null = null;
    /** 启动时自动连接的定时器 */
    private autoConnectTimer: ReturnType<typeof setTimeout> | null = null;
    /** 上次自动连接失败的原因（静默记录，界面里提示，不弹 toast） */
    private autoConnectError: string | null = null;
    /** 自动同步调度（防抖上传 + 定时拉取） */
    private autoSync!: AutoSyncScheduler;
    /** 同步互斥锁：上传和拉取不能同时跑 */
    private isSyncing = false;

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

        this.autoSync = new AutoSyncScheduler({
            isConnected: () => this.storage !== null,
            isEnabled: () => this.appConfig.getConfigByKey('cloud.autoSync') ?? true,
            intervalMinutes: () => {
                const n = Number(this.appConfig.getConfigByKey('cloud.syncIntervalMinutes'));
                return Number.isFinite(n) && n > 0 ? n : 30;
            },
            isBusy: () => this.isSyncing,
            probe: async () => {
                const result = await this.refreshStatus();
                return { success: result.success, branch: result.branch };
            },
            run: (mode) => this.sync(mode),
        });

        this.registerIpc();
        this.scheduleAutoConnect();
        this.autoSync.restartPullLoop();
    }

    /** 本地歌单有变更时由 playlist 模块调用 */
    public notifyLocalChange(): void {
        this.autoSync?.notifyLocalChange();
    }


    public dispose() {
        if (this.autoConnectTimer) {
            clearTimeout(this.autoConnectTimer);
            this.autoConnectTimer = null;
        }
        this.autoSync?.dispose();
        void this.disconnectStorage();
    }

    /**
     * 启动时静默尝试连接。
     * 延迟 3 秒等窗口就绪；失败不弹任何提示，只记下原因留给「云账号」弹窗展示——
     * 开机连不上 NAS 是很常见的事，不该每次启动都糊用户一脸错误。
     */
    private scheduleAutoConnect() {
        if (this.autoConnectTimer) clearTimeout(this.autoConnectTimer);
        // 等窗口先出来再连，但不是干等：1.5 秒足够主窗口就绪
        this.autoConnectTimer = setTimeout(() => {
            this.autoConnectTimer = null;
            void this.runAutoConnect();
        }, 1500);
    }

    /** 当前连接状态的快照（IPC 与广播共用） */
    private statusPayload(): ICloudSync.IStatus {
        return {
            connected: this.storage !== null,
            snapshot: this.storage ? this.lastSnapshot : null,
            autoConnectError: this.storage ? null : this.autoConnectError,
        };
    }

    /** 把最新状态推给界面：自动连接成功时，已打开的弹窗也要立刻变「已连接」 */
    private broadcastStatus() {
        try {
            this.windowManager.sendTo('main', IPC.STATUS_CHANGED, this.statusPayload());
        } catch {
            // 窗口还没就绪时忽略
        }
    }

    private async runAutoConnect(): Promise<void> {
        const config = this.getConfig();
        // 没配过地址 / 关了开关 / 没存过密码，都不尝试
        if (!config.host) return;
        if (!this.appConfig.getConfigByKey('cloud.autoConnect')) return;
        if (!readPassword()) return;
        if (this.storage) return; // 已经连上了（比如用户手动先连了）

        const result = await this.connect();
        this.autoConnectError = result.success ? null : (result.error ?? '服务器连接失败');
        this.broadcastStatus();

        // 启动阶段网络可能还没通，失败后 8 秒再试一次；两次都失败就静默放着
        if (!result.success) {
            if (this.autoConnectTimer) clearTimeout(this.autoConnectTimer);
            this.autoConnectTimer = setTimeout(() => {
                this.autoConnectTimer = null;
                void this.retryAutoConnect();
            }, 8000);
        }
    }

    private async retryAutoConnect(): Promise<void> {
        if (this.storage) return;
        const config = this.getConfig();
        if (!config.host || !readPassword()) return;
        const result = await this.connect();
        this.autoConnectError = result.success ? null : (result.error ?? '服务器连接失败');
        this.broadcastStatus();
    }


    // ─── IPC 注册 ───

    private registerIpc() {
        ipcMain.handle(IPC.GET_CONFIG, () => this.getConfig());

        ipcMain.handle(
            IPC.SAVE_CONFIG,
            (_evt, config: ICloudSync.IConfig, password: string | null) =>
                this.saveConfig(config, password),
        );

        ipcMain.handle(IPC.CREDENTIAL_STATE, () => credentialState());

        ipcMain.handle(IPC.CLEAR_PASSWORD, () => {
            clearPassword();
            return credentialState();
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

        ipcMain.handle(
            IPC.GET_STATUS,
            (): ICloudSync.IStatus => this.statusPayload(),
        );

        ipcMain.handle(
            IPC.SYNC,
            (_evt, mode: ICloudSync.SyncMode, resolutions?: Record<string, ICloudSync.ConflictResolution>) =>
                this.sync(mode, resolutions),
        );

        ipcMain.handle(IPC.REFRESH, () => this.refreshStatus());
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
            autoConnect: this.appConfig.getConfigByKey('cloud.autoConnect') ?? true,
            autoSync: this.appConfig.getConfigByKey('cloud.autoSync') ?? true,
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
            'cloud.autoConnect': config.autoConnect !== false,
            'cloud.autoSync': config.autoSync !== false,
        });

        // 密码只在用户真的输入了新值时才更新，避免「只改端口」把密码清空
        if (password !== null && password !== '') {
            writePassword(password);
        }
        return credentialState();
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
        const effectivePassword = password !== null && password !== '' ? password : readPassword();
        if (!config.host.trim()) return { success: false, error: '请先填写服务器地址' };
        if (!effectivePassword) return { success: false, error: '请先填写密码' };

        const storage = this.createStorage(this.buildAuth(config, effectivePassword));
        try {
            await storage.connect();
            const snapshot = await probeSnapshot(storage, config.remoteDir, this.backupProvider);
            return { success: true, ...snapshot };
        } catch (e) {
            return { success: false, error: describeError(e) };
        } finally {
            await storage.disconnect();
        }
    }

    /** 建立并保留连接 */
    /**
     * 重新探测一次（已连接时）。
     * 网络中途断了就断开连接并返回原因 —— 宁可显示「未连接」，
     * 也不能让界面上挂着过期的「云端 X 个歌单」被当成真的。
     */
    private async refreshStatus(): Promise<ICloudSync.IConnectResult> {
        const storage = this.storage;
        if (!storage) return { success: false, error: '尚未连接服务器' };
        const config = this.getConfig();
        try {
            const snapshot = await probeSnapshot(storage, config.remoteDir, this.backupProvider);
            this.lastSnapshot = snapshot;
            this.broadcastStatus();
            return { success: true, ...snapshot };
        } catch (e) {
            const error = describeError(e);
            this.autoConnectError = error;
            await this.disconnectStorage();
            return { success: false, error };
        }
    }

    private async connect(): Promise<ICloudSync.IConnectResult> {
        const config = this.getConfig();
        if (!config.host.trim()) return { success: false, error: '请先填写服务器地址' };
        const password = readPassword();
        if (!password) return { success: false, error: '请先填写密码' };

        await this.disconnectStorage();

        const auth = this.buildAuth(config, password);
        const storage = this.createStorage(auth);
        try {
            await storage.connect();
            this.storage = storage;
            this.activeAuth = auth;
            const snapshot = await probeSnapshot(storage, config.remoteDir, this.backupProvider);
            // 记下来：弹窗关掉再打开时靠它恢复「已连接 + 远端摘要」
            this.lastSnapshot = snapshot;
            this.autoConnectError = null;
            this.broadcastStatus();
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
        this.lastSnapshot = null;
        if (storage) await storage.disconnect();
        this.broadcastStatus();
    }

    // ─── 探测远端 / 本地 ───




    // ─── 同步 ───

    private async sync(
        mode: ICloudSync.SyncMode,
        resolutions?: Record<string, ICloudSync.ConflictResolution>,
    ): Promise<ICloudSync.ISyncResult> {
        const storage = this.storage;
        const auth = this.activeAuth;
        if (!storage || !auth) return { success: false, error: '尚未连接服务器' };
        // 上传和拉取不能同时跑，否则两边互相覆盖
        if (this.isSyncing) return { success: false, error: '正在同步中，请稍候' };
        this.isSyncing = true;

        const dir = auth.remoteDir;
        try {
            // 远端目录不存在时先建（空目录分支也要能写进去）
            await storage.mkdir(dir);

            // 清掉过期墓碑：超过保留期的认为同步早已完成
            this.backupProvider.cleanExpiredTombstones(Date.now() - TOMBSTONE_RETENTION_MS);
            const tombstones = this.backupProvider.getTombstones();

            if (mode === 'upload') {
                return await this.upload(storage, dir);
            }

            // 下载 / 合并 / 推删除都要先取云端数据
            const raw = await storage.read(`${dir}/${REMOTE_BACKUP_FILE}`);
            if (!raw) return { success: false, error: '云端没有找到备份文件' };
            const cloudRaw = parseEnvelope(raw);
            // 云端数据里剔除「本地已删」的歌，避免删掉的歌被当成云端新增
            const cloud = {
                ...cloudRaw,
                musicSheets: applyTombstones(
                    cloudRaw.musicSheets,
                    tombstones,
                    this.backupProvider.getSheetTombstones().map((t) => t.sheetId),
                ),
            };

            if (mode === 'pushDeletes') {
                // 只把删除推到云端：用过滤后的数据重写云端备份，再写墓碑清单
                await storage.write(`${dir}/${REMOTE_BACKUP_FILE}`, JSON.stringify({
                    version: 1,
                    createdAt: Date.now(),
                    origin: {
                        platform: 'desktop',
                        appVersion: app.getVersion(),
                        installationId: getInstallationId(),
                    },
                    musicSheets: cloud.musicSheets,
                }));
                await this.writeMeta(storage, dir, 'pushDeletes', tombstones);
                return {
                    success: true,
                    mode,
                    sheetsCount: cloud.musicSheets.length,
                    songsCount: cloud.musicSheets.reduce(
                        (sum, sheet) => sum + sheet.musicList.length,
                        0,
                    ),
                    deletedCount: tombstones.length,
                };
            }

            if (mode === 'download') {
                const result = this.backupProvider.importPlaylists(
                    cloud.musicSheets,
                    'overwrite',
                    undefined,
                    { preserveIds: true },
                );
                await this.writeMeta(storage, dir, 'download', this.backupProvider.getTombstones());
                return {
                    success: true,
                    mode,
                    sheetsCount: result.sheetsCount,
                    songsCount: result.songsCount,
                };
            }

            // merge：云端在前，本地独有追加在后，整体覆盖写入本地，再把结果传回云端
            const local = localEnvelope(this.backupProvider);
            // 配对一次：id 不同但内容相关的歌单要对齐，再按关系合并
            const match = matchSheets(
                cloud.musicSheets.map(toSheetKeys),
                local.musicSheets.map(toSheetKeys),
            );
            const { sheets, stats } = mergePlaylists(cloud.musicSheets, local.musicSheets, {
                match,
                resolutions,
            });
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
        } finally {
            this.isSyncing = false;
        }
    }

    private async upload(
        storage: ICloudStorage,
        dir: string,
    ): Promise<ICloudSync.ISyncResult> {
        // 上传前再取一次，保证与本地库当场一致
        const envelope = buildEnvelope(this.backupProvider, getInstallationId());
        await storage.write(`${dir}/${REMOTE_BACKUP_FILE}`, envelope);
        await this.writeMeta(storage, dir, 'upload', this.backupProvider.getTombstones());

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
        tombstones: ITombstoneKey[] = [],
    ) {
        const meta = {
            revision: Date.now(),
            deviceId: getInstallationId(),
            lastSyncAt: Date.now(),
            lastMode: mode,
            // 墓碑随同上传，另一台设备拉到后照着删（P2 起）
            tombstones: Object.fromEntries(
                tombstones.map((t) => [`${t.platform}\u0000${t.musicId}`, Date.now()]),
            ),
        };
        await storage.write(`${dir}/${REMOTE_META_FILE}`, JSON.stringify(meta));
    }
}

const cloudSync = new CloudSyncManager();
export default cloudSync;

/** 把歌单转成比对用的轻量结构 */
function toSheetKeys(sheet: IBackupPlaylist): ISheetKeys {
    return {
        id: sheet.id,
        title: sheet.title,
        keys: sheet.musicList.map((item) => `${item.platform}\u0000${String(item.id)}`),
    };
}
