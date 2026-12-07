/**
 * cloudSync — Preload 层
 *
 * 通过 contextBridge 暴露云账号的配置与同步接口。
 * 暴露名称: '@infra/cloud-sync'
 */

import { contextBridge, ipcRenderer } from 'electron';
import { IPC, CONTEXT_BRIDGE_KEY } from '../common/constant';

const mod = {
    getConfig: (): Promise<ICloudSync.IConfig> => ipcRenderer.invoke(IPC.GET_CONFIG),

    saveConfig: (
        config: ICloudSync.IConfig,
        password: string | null,
    ): Promise<ICloudSync.ICredentialState> =>
        ipcRenderer.invoke(IPC.SAVE_CONFIG, config, password),

    getCredentialState: (): Promise<ICloudSync.ICredentialState> =>
        ipcRenderer.invoke(IPC.CREDENTIAL_STATE),

    clearPassword: (): Promise<ICloudSync.ICredentialState> =>
        ipcRenderer.invoke(IPC.CLEAR_PASSWORD),

    testConnection: (
        config: ICloudSync.IConfig,
        password: string | null,
    ): Promise<ICloudSync.IConnectResult> =>
        ipcRenderer.invoke(IPC.TEST_CONNECTION, config, password),

    connect: (): Promise<ICloudSync.IConnectResult> => ipcRenderer.invoke(IPC.CONNECT),

    disconnect: (): Promise<void> => ipcRenderer.invoke(IPC.DISCONNECT),

    isConnected: (): Promise<boolean> => ipcRenderer.invoke(IPC.IS_CONNECTED),

    getStatus: (): Promise<ICloudSync.IStatus> => ipcRenderer.invoke(IPC.GET_STATUS),

    onStatusChanged: (cb: (status: ICloudSync.IStatus) => void): (() => void) => {
        const handler = (_evt: Electron.IpcRendererEvent, status: ICloudSync.IStatus) =>
            cb(status);
        ipcRenderer.on(IPC.STATUS_CHANGED, handler);
        return () => {
            ipcRenderer.removeListener(IPC.STATUS_CHANGED, handler);
        };
    },

    sync: (
        mode: ICloudSync.SyncMode,
        resolutions?: Record<string, ICloudSync.ConflictResolution>,
    ): Promise<ICloudSync.ISyncResult> => ipcRenderer.invoke(IPC.SYNC, mode, resolutions),

    refresh: (): Promise<ICloudSync.IConnectResult> => ipcRenderer.invoke(IPC.REFRESH),
};

contextBridge.exposeInMainWorld(CONTEXT_BRIDGE_KEY, mod);
