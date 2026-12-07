/** 备份文件完整结构 */
export interface IBackupData {
    version: 1;
    createdAt: number;
    /** 产出端信息（跨端备份协议 origin 字段）；旧备份没有 */
    origin?: IBackupOrigin;
    musicSheets: IBackupPlaylist[];
}

/** 备份产出端信息 */
export interface IBackupOrigin {
    /** 'android' | 'ios' | 'desktop' */
    platform?: string;
    appVersion?: string;
    /** 产出端的安装标识，用于判断本地歌曲能否在本机恢复 */
    installationId?: string;
}

/** 备份中的单个歌单 */
export interface IBackupPlaylist {
    id: string;
    title: string;
    musicList: IMusic.IMusicItem[];
}

/** 恢复模式 */
export type RestoreMode = 'append' | 'overwrite';

/** 恢复进度事件 */
export interface IBackupProgress {
    /** 当前处理到第几个歌单（1-based） */
    current: number;
    /** 歌单总数 */
    total: number;
    /** 当前歌单标题 */
    sheetTitle?: string;
}

/** 操作结果 */
export interface IBackupResult {
    success: boolean;
    error?: string;
    sheetsCount?: number;
    songsCount?: number;
    /** 恢复时跳过的本地歌曲数（来自其他安装，或文件在本机不存在） */
    localIgnored?: number;
}

/** 云端存档摘要（用于展示「云端最新是哪天的」） */
export interface IR2Summary {
    /** 端点 / 桶 / 密钥是否都填了 */
    configured: boolean;
    /** 是否已成功连上（false 时 error 有原因） */
    reachable: boolean;
    error?: string;
    /** 云端最新一次存档的信息 */
    latest?: {
        /** 对象键 */
        key: string;
        /** 存档生成时间 */
        createdAt: number;
        sheetsCount: number;
        songsCount: number;
        /** 该存档的 JSON 字节数 */
        size: number;
        appVersion?: string;
        platform?: string;
    };
    /** 云端保留的版本数（不含 latest/manifest） */
    versions: number;
    /** 桶内已用字节 */
    usedBytes: number;
    /** 本软件设定的上限字节 */
    limitBytes: number;
    /** 桶内对象总数 */
    objectCount: number;
}

/**
 * playlist 模块向 backup 模块提供的 DI 适配器。
 * 封装了歌单导出和导入操作，主进程内直接调用，不经 IPC。
 */
export interface IBackupProvider {
    /** 获取所有可导出歌单的元数据（排除 system 类型） */
    getExportablePlaylists(): Array<{ id: string; title: string }>;
    /**
     * 获取指定歌单的曲目标识序列（`platform\0id`，按 sort_order 排序）。
     * 云同步比对用：只读两列，不解析 raw，1785 首约 1ms。
     */
    getPlaylistKeys(playlistId: string): string[];

    /**
     * 云同步用：读取全部删除墓碑。
     * 同步时据此区分「用户主动删除」与「另一端新增」，避免删掉的歌被补回来。
     */
    getTombstones(): Array<{ platform: string; musicId: string; deletedAt: number }>;

    /** 云同步用：清理早于指定时间戳的墓碑（超过保留期的认为同步已完成） */
    cleanExpiredTombstones(before: number): void;

    /** 云同步用：读取被删掉的歌单 id（整单删除也要跨端生效） */
    getSheetTombstones(): Array<{ sheetId: string; deletedAt: number }>;
    /** 获取指定歌单内全量 raw 数据 */
    getPlaylistMusicRaw(playlistId: string): IMusic.IMusicItem[];
    /**
     * 导入歌单数据。
     * @param playlists - 待导入的歌单数组
     * @param mode - 'append' | 'overwrite'
     * @param onProgress - 进度回调（按歌单粒度）
     */
    importPlaylists(
        playlists: IBackupPlaylist[],
        mode: RestoreMode,
        onProgress?: (current: number, total: number, playlistTitle: string) => void,
        /** 云同步用：保留备份里的歌单 id（默认 false，恢复仍生成新 id） */
        options?: { preserveIds?: boolean },
    ): { sheetsCount: number; songsCount: number };
}
