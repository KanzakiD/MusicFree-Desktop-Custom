/**
 * cloudSync — 类型定义
 *
 * 通过 FTP / FTPS / SFTP 把 user 类型歌单同步到自己的服务器。
 * 序列化复用 backup 模块的 v1 信封（musicSheets），不另造格式。
 */

declare namespace ICloudSync {
    /** 支持的协议 */
    export type Protocol = 'ftp' | 'ftps' | 'sftp';

    /** 连接配置（密码不在这里，单独经 safeStorage 加密落盘） */
    export interface IConfig {
        protocol: Protocol;
        host: string;
        port: number;
        username: string;
        /** 远端根目录名，默认 musicfree */
        remoteDir: string;
        /** 是否接受自签名 / 域名不匹配的证书（FTPS、SFTP 用） */
        allowSelfSigned: boolean;
    }

    /** 远端目录的三种状态 */
    export type RemoteState = 'noDir' | 'empty' | 'hasBackup';

    /**
     * 两边内容的比对结论：
     * - identical   完全一致（含顺序）
     * - cloudAhead  云端有新增、本地没有独有的（下载补齐不会丢数据）
     * - localAhead  本地有新增、云端没有独有的（上传补齐不会丢数据）
     * - diverged    两边各有对方没有的（真冲突），或仅顺序不同
     */
    export type ContentState = 'identical' | 'cloudAhead' | 'localAhead' | 'diverged';

    /** 差异明细 */
    export interface IContentDiff {
        /** 云端有、本地没有的曲目数 */
        cloudOnly: number;
        /** 本地有、云端没有的曲目数 */
        localOnly: number;
        /** 曲目集合相同、只是顺序不同 */
        orderDiffers: boolean;
    }

    /** 本地歌单摘要 */
    export interface ILocalSummary {
        sheetsCount: number;
        songsCount: number;
    }

    /** 远端备份摘要 */
    export interface IRemoteSummary {
        sheetsCount: number;
        songsCount: number;
        /** 备份文件的生成时间（信封 createdAt） */
        createdAt: number;
        /** 备份文件字节数 */
        size: number;
    }

    /** 测试连接 / 连接的结果 */
    export interface IConnectResult {
        success: boolean;
        /** 失败原因（原始错误信息，用于弹窗展示） */
        error?: string;
        remoteState?: RemoteState;
        remote?: IRemoteSummary;
        local?: ILocalSummary;
        /** 主进程给出的首次连接分支（判定的唯一来源） */
        branch?: 'upload' | 'download' | 'identical' | 'ask';
        /** 两边内容比对结论 */
        contentState?: ContentState;
        /** 差异明细，用于在弹窗里写清「会丢多少首」 */
        diff?: IContentDiff;
    }

    /** 同步方式 */
    export type SyncMode = 'upload' | 'download' | 'merge';

    /** 一次同步的结果 */
    export interface ISyncResult {
        success: boolean;
        error?: string;
        mode?: SyncMode;
        sheetsCount?: number;
        songsCount?: number;
        /** 合并时：云端带来多少首、本地独有多少首 */
        addedFromCloud?: number;
        addedFromLocal?: number;
    }

    /** 已保存的凭据状态 */
    export interface ICredentialState {
        hasPassword: boolean;
        /** safeStorage 是否可用（不可用时无法保存密码） */
        encryptionAvailable: boolean;
    }

    /** 主进程向渲染层暴露的接口 */
    export interface ICloudSyncModule {
        /** 读取当前配置（不含密码） */
        getConfig(): Promise<IConfig>;
        /** 保存配置；password 传 null 表示不改动已保存的密码 */
        saveConfig(config: IConfig, password: string | null): Promise<ICredentialState>;
        /** 已保存凭据状态 */
        getCredentialState(): Promise<ICredentialState>;
        /** 清除已保存的密码 */
        clearPassword(): Promise<ICredentialState>;
        /** 测试连接（不建立持久连接，也不做同步） */
        testConnection(config: IConfig, password: string | null): Promise<IConnectResult>;
        /** 建立连接并探测远端 / 本地状态 */
        connect(): Promise<IConnectResult>;
        /** 断开当前连接 */
        disconnect(): Promise<void>;
        /** 查询当前是否已连接 */
        isConnected(): Promise<boolean>;
        /** 执行一次同步 */
        sync(mode: SyncMode): Promise<ISyncResult>;
    }
}
