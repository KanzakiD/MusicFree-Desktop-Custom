/** contextBridge key */
export const CONTEXT_BRIDGE_KEY = '@infra/backup';

/** WebDAV 固定远端备份路径 */
export const WEBDAV_BACKUP_PATH = '/MusicFree/MusicFreeBackup.json';

// ─── Cloudflare R2 云存档 ───

/** 云端备份目录前缀（所有对象都在这个前缀下，便于统计与清理） */
export const R2_BACKUP_PREFIX = 'backup/';

/** 最近一次备份的固定副本，恢复默认读它 */
export const R2_LATEST_KEY = 'backup/latest.json';

/** 元信息（体积小），用于快速展示"云端最新存档是哪天" */
export const R2_MANIFEST_KEY = 'backup/manifest.json';

/** Secret Access Key 的落盘文件名（内容经 DPAPI 加密，不进 config.json） */
export const R2_SECRET_FILE_NAME = 'backup-r2.secret';

/** 单次上传体积上限（防止异常数据把桶塞满） */
export const R2_MAX_OBJECT_BYTES = 200 * 1024 * 1024;

/** 生成某次备份的对象键：backup/MusicFreeBackup-20261206-041500.json */
export function r2VersionKey(timestamp: number): string {
    const d = new Date(timestamp);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${R2_BACKUP_PREFIX}MusicFreeBackup-${d.getFullYear()}${p(d.getMonth() + 1)}${p(
        d.getDate(),
    )}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.json`;
}

/** IPC 通道 */
export const IPC = {
    /** invoke: 备份到指定本地文件路径 */
    BACKUP_TO_FILE: '@infra/backup/backup-to-file',
    /** invoke: 从指定本地文件路径恢复 */
    RESTORE_FROM_FILE: '@infra/backup/restore-from-file',
    /** invoke: 备份到 WebDAV */
    BACKUP_TO_WEBDAV: '@infra/backup/backup-to-webdav',
    /** invoke: 从 WebDAV 恢复 */
    RESTORE_FROM_WEBDAV: '@infra/backup/restore-from-webdav',
    /** invoke: 测试 WebDAV 连通性 */
    TEST_WEBDAV: '@infra/backup/test-webdav',
    /** invoke: 测试 R2 连通性（顺带返回占用） */
    TEST_R2: '@infra/backup/test-r2',
    /** invoke: 云端存档摘要（最新时间、歌单数、占用） */
    R2_SUMMARY: '@infra/backup/r2-summary',
    /** invoke: 上传当前歌单到 R2 */
    R2_UPLOAD: '@infra/backup/r2-upload',
    /** invoke: 从 R2 恢复 */
    R2_RESTORE: '@infra/backup/r2-restore',
    /** invoke: 设置 Secret Access Key（主进程加密后落盘） */
    R2_SET_SECRET: '@infra/backup/r2-set-secret',
    /** invoke: 查询是否已保存密钥 */
    R2_SECRET_STATE: '@infra/backup/r2-secret-state',
    /** invoke: 清除已保存的密钥 */
    R2_CLEAR_SECRET: '@infra/backup/r2-clear-secret',
    /** broadcast: 进度事件 */
    PROGRESS: '@infra/backup/progress',
} as const;
