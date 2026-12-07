/**
 * cloudSync — 常量与 IPC 通道
 */

/** contextBridge key */
export const CONTEXT_BRIDGE_KEY = '@infra/cloud-sync';

/** 远端根目录名（用户可在界面改，这里只是默认值） */
export const DEFAULT_REMOTE_DIR = 'musicfree';

/** 远端备份文件（v1 信封，与 R2 同款结构） */
export const REMOTE_BACKUP_FILE = 'backup.json';

/** 远端同步元数据（P2 用；P1 先写入 revision/lastSyncAt 骨架） */
export const REMOTE_META_FILE = 'sync-meta.json';

/** 密码落盘文件名（内容经 DPAPI 加密，不进 config.json） */
export const CLOUD_PASSWORD_FILE = 'cloud-sync.secret';

/** 各协议默认端口：换协议时界面自动跟着变，用户可改 */
export const DEFAULT_PORTS: Record<ICloudSync.Protocol, number> = {
    ftp: 21,
    ftps: 21,
    sftp: 22,
};

/** 连接与命令超时（毫秒）。NAS 在公网时握手偏慢，给足时间但不至于无限等 */
export const CONNECT_TIMEOUT_MS = 15_000;

/** 本地变更后的防抖时间：连续操作只上传一次 */
export const AUTO_UPLOAD_DEBOUNCE_MS = 15_000;

/** 墓碑保留期：超过这个时间的删除记录认为同步早已完成，可以清理 */
export const TOMBSTONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** 单次读写的体积上限，防止异常数据把内存打爆 */
export const MAX_BACKUP_BYTES = 64 * 1024 * 1024;

/** IPC 通道 */
export const IPC = {
    GET_CONFIG: '@infra/cloud-sync/get-config',
    SAVE_CONFIG: '@infra/cloud-sync/save-config',
    CREDENTIAL_STATE: '@infra/cloud-sync/credential-state',
    CLEAR_PASSWORD: '@infra/cloud-sync/clear-password',
    TEST_CONNECTION: '@infra/cloud-sync/test-connection',
    CONNECT: '@infra/cloud-sync/connect',
    DISCONNECT: '@infra/cloud-sync/disconnect',
    IS_CONNECTED: '@infra/cloud-sync/is-connected',
    GET_STATUS: '@infra/cloud-sync/get-status',
    SYNC: '@infra/cloud-sync/sync',
    REFRESH: '@infra/cloud-sync/refresh',
    /** broadcast: 连接状态变化（自动连接成功 / 断开时推给界面） */
    STATUS_CHANGED: '@infra/cloud-sync/status-changed',
} as const;
