/**
 * backup — 渲染进程层
 *
 * 无状态，仅封装 preload 暴露的 API 为类型安全的函数。
 */
import type {
    RestoreMode,
    IBackupResult,
    IBackupProgress,
    IR2Summary,
} from '@appTypes/infra/backup';
import { CONTEXT_BRIDGE_KEY } from './common/constant';

interface IMod {
    backupToFile(filePath: string): Promise<IBackupResult>;
    restoreFromFile(filePath: string, mode: RestoreMode): Promise<IBackupResult>;
    backupToWebDAV(): Promise<IBackupResult>;
    restoreFromWebDAV(mode: RestoreMode): Promise<IBackupResult>;
    testWebDAV(): Promise<IBackupResult>;
    testR2(): Promise<IBackupResult & { usedBytes?: number; objectCount?: number }>;
    getR2Summary(): Promise<IR2Summary>;
    uploadToR2(): Promise<IBackupResult>;
    restoreFromR2(mode: RestoreMode): Promise<IBackupResult>;
    setR2Secret(secret: string): Promise<{ success: boolean; error?: string }>;
    getR2SecretState(): Promise<{ hasSecret: boolean }>;
    clearR2Secret(): Promise<{ success: boolean }>;
    onProgress(cb: (progress: IBackupProgress) => void): () => void;
}

const mod = window[CONTEXT_BRIDGE_KEY as any] as unknown as IMod;

const backup = {
    backupToFile: mod.backupToFile.bind(mod),
    restoreFromFile: mod.restoreFromFile.bind(mod),
    backupToWebDAV: mod.backupToWebDAV.bind(mod),
    restoreFromWebDAV: mod.restoreFromWebDAV.bind(mod),
    testWebDAV: mod.testWebDAV.bind(mod),
    testR2: mod.testR2.bind(mod),
    getR2Summary: mod.getR2Summary.bind(mod),
    uploadToR2: mod.uploadToR2.bind(mod),
    restoreFromR2: mod.restoreFromR2.bind(mod),
    setR2Secret: mod.setR2Secret.bind(mod),
    getR2SecretState: mod.getR2SecretState.bind(mod),
    clearR2Secret: mod.clearR2Secret.bind(mod),
    onProgress: mod.onProgress.bind(mod),
};

export default backup;
