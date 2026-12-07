/**
 * cloudSync — 统一的云存储抽象
 *
 * 三种协议（FTP / FTPS / SFTP）实现同一组方法，上层同步逻辑不感知差异。
 * 远端路径一律用「相对远端根目录」的形式传入，由各实现拼绝对路径。
 */

/** 目录项 */
export interface ICloudEntry {
    name: string;
    type: 'file' | 'dir';
    size: number;
}

/** 文件属性；不存在时返回 null */
export interface ICloudStat {
    size: number;
    /** 修改时间（毫秒），拿不到时为 0 */
    mtime: number;
}

/** 统一接口 */
export interface ICloudStorage {
    /** 建立连接。失败时抛错，由调用方翻译成用户可读提示 */
    connect(): Promise<void>;
    /** 断开连接（可重复调用） */
    disconnect(): Promise<void>;
    /** 列出目录项；目录不存在时返回 null（用于区分「没目录」和「空目录」） */
    list(dir: string): Promise<ICloudEntry[] | null>;
    /** 读文本文件；不存在时返回 null */
    read(file: string): Promise<string | null>;
    /** 写文本文件（覆盖） */
    write(file: string, content: string): Promise<void>;
    /** 递归创建目录（已存在不报错） */
    mkdir(dir: string): Promise<void>;
    /** 取文件属性；不存在时返回 null */
    stat(file: string): Promise<ICloudStat | null>;
    /** 删除文件；不存在不报错 */
    delete(file: string): Promise<void>;
}

/** 连接参数（密码已解密） */
export interface ICloudAuth {
    protocol: ICloudSync.Protocol;
    host: string;
    port: number;
    username: string;
    password: string;
    remoteDir: string;
    allowSelfSigned: boolean;
}
