/**
 * cloudSync — Renderer 层
 *
 * 只做一层薄封装，把 preload 暴露的方法转成类方法。
 * 不持有连接状态：连接在主进程，renderer 每次问 isConnected()，
 * 避免两个窗口（主窗口 / 歌词窗）各自维护状态导致不一致。
 */

import { CONTEXT_BRIDGE_KEY } from '../common/constant';

const mod = window[CONTEXT_BRIDGE_KEY as any] as unknown as ICloudSync.ICloudSyncModule;

class CloudSyncRenderer implements ICloudSync.ICloudSyncModule {
    public getConfig(): Promise<ICloudSync.IConfig> {
        return mod.getConfig();
    }

    public saveConfig(
        config: ICloudSync.IConfig,
        password: string | null,
    ): Promise<ICloudSync.ICredentialState> {
        return mod.saveConfig(config, password);
    }

    public getCredentialState(): Promise<ICloudSync.ICredentialState> {
        return mod.getCredentialState();
    }

    public clearPassword(): Promise<ICloudSync.ICredentialState> {
        return mod.clearPassword();
    }

    public testConnection(
        config: ICloudSync.IConfig,
        password: string | null,
    ): Promise<ICloudSync.IConnectResult> {
        return mod.testConnection(config, password);
    }

    public connect(): Promise<ICloudSync.IConnectResult> {
        return mod.connect();
    }

    public disconnect(): Promise<void> {
        return mod.disconnect();
    }

    public isConnected(): Promise<boolean> {
        return mod.isConnected();
    }

    public getStatus(): Promise<ICloudSync.IStatus> {
        return mod.getStatus();
    }

    public onStatusChanged(cb: (status: ICloudSync.IStatus) => void): () => void {
        return mod.onStatusChanged(cb);
    }

    public sync(
        mode: ICloudSync.SyncMode,
        resolutions?: Record<string, ICloudSync.ConflictResolution>,
    ): Promise<ICloudSync.ISyncResult> {
        return mod.sync(mode, resolutions);
    }

    public refresh(): Promise<ICloudSync.IConnectResult> {
        return mod.refresh();
    }
}

const cloudSync = new CloudSyncRenderer();
export default cloudSync;
