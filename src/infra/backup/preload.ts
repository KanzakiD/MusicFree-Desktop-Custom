/**
 * backup — Preload 层
 *
 * 职责：纯桥接，通过 contextBridge 暴露备份与恢复接口。
 *
 * 暴露名称：'@infra/backup'
 */
import { contextBridge, ipcRenderer } from 'electron';
import type {
    RestoreMode,
    IBackupResult,
    IBackupProgress,
    IR2Summary,
} from '@appTypes/infra/backup';
import { IPC, CONTEXT_BRIDGE_KEY } from './common/constant';

const mod = {
    backupToFile: (filePath: string): Promise<IBackupResult> =>
        ipcRenderer.invoke(IPC.BACKUP_TO_FILE, filePath),

    restoreFromFile: (filePath: string, mode: RestoreMode): Promise<IBackupResult> =>
        ipcRenderer.invoke(IPC.RESTORE_FROM_FILE, filePath, mode),

    backupToWebDAV: (): Promise<IBackupResult> => ipcRenderer.invoke(IPC.BACKUP_TO_WEBDAV),

    restoreFromWebDAV: (mode: RestoreMode): Promise<IBackupResult> =>
        ipcRenderer.invoke(IPC.RESTORE_FROM_WEBDAV, mode),

    testWebDAV: (): Promise<IBackupResult> => ipcRenderer.invoke(IPC.TEST_WEBDAV),

    // ─── Cloudflare R2 云存档 ───

    testR2: (): Promise<IBackupResult & { usedBytes?: number; objectCount?: number }> =>
        ipcRenderer.invoke(IPC.TEST_R2),

    getR2Summary: (): Promise<IR2Summary> => ipcRenderer.invoke(IPC.R2_SUMMARY),

    uploadToR2: (): Promise<IBackupResult> => ipcRenderer.invoke(IPC.R2_UPLOAD),

    restoreFromR2: (mode: RestoreMode): Promise<IBackupResult> =>
        ipcRenderer.invoke(IPC.R2_RESTORE, mode),

    setR2Secret: (secret: string): Promise<{ success: boolean; error?: string }> =>
        ipcRenderer.invoke(IPC.R2_SET_SECRET, secret),

    getR2SecretState: (): Promise<{ hasSecret: boolean }> =>
        ipcRenderer.invoke(IPC.R2_SECRET_STATE),

    clearR2Secret: (): Promise<{ success: boolean }> => ipcRenderer.invoke(IPC.R2_CLEAR_SECRET),

    onProgress: (cb: (progress: IBackupProgress) => void): (() => void) => {
        const handler = (_ipcEvt: unknown, progress: IBackupProgress) => cb(progress);
        ipcRenderer.on(IPC.PROGRESS, handler);
        return () => {
            ipcRenderer.removeListener(IPC.PROGRESS, handler);
        };
    },
};

contextBridge.exposeInMainWorld(CONTEXT_BRIDGE_KEY, mod);
