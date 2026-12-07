/**
 * cloudSync — SFTP 实现（ssh2-sftp-client，底层 ssh2）
 *
 * 坑位记录：
 * - NAS 必须开启 SSH 服务；部分群晖 / 威联通只允许密钥或 keyboard-interactive，
 *   纯密码登录会被拒（表现为认证失败，提示里会写清是账号密码问题）
 * - ssh2 的可选原生模块 cpu-features 未安装时会走纯 JS 回退，打包不受影响
 */

import SftpClient from 'ssh2-sftp-client';
import { CONNECT_TIMEOUT_MS } from '../common/constant';
import type { ICloudAuth, ICloudEntry, ICloudStat, ICloudStorage } from './cloudStorage';

/** 规范化远端路径：去掉前导斜杠 */
function normalize(p: string): string {
    return p.replace(/^\/+/, '').replace(/\/+$/, '');
}

export class SftpStorage implements ICloudStorage {
    private client: SftpClient | null = null;
    private readonly root: string;

    constructor(private readonly auth: ICloudAuth) {
        this.root = normalize(auth.remoteDir);
    }


    public async connect(): Promise<void> {
        const client = new SftpClient('musicfree-cloud-sync');
        try {
            // SFTP 走 SSH 主机密钥，没有「证书域名不匹配」这回事，
            // 所以 allowSelfSigned 只对 FTPS 生效，这里不参与
            await client.connect({
                host: this.auth.host,
                port: this.auth.port,
                username: this.auth.username,
                password: this.auth.password,
                readyTimeout: CONNECT_TIMEOUT_MS,
            });
            this.client = client;
        } catch (e) {
            try {
                await client.end();
            } catch {
                // 连接失败时 end 也可能抛错，忽略
            }
            throw e;
        }
    }

    public async disconnect(): Promise<void> {
        const client = this.client;
        this.client = null;
        if (client) {
            try {
                await client.end();
            } catch {
                // 断开失败不影响后续
            }
        }
    }


    public async list(dir: string): Promise<ICloudEntry[] | null> {
        const client = this.require();
        try {
            const entries = (await client.list(this.abs(dir))) as Array<{
                name: string;
                type: string;
                size: number;
            }>;
            return entries.map((entry) => ({
                name: entry.name,
                type: entry.type === 'd' ? 'dir' : 'file',
                size: entry.size ?? 0,
            }));
        } catch (e) {
            if (isMissingPathError(e)) return null;
            throw e;
        }
    }

    public async read(file: string): Promise<string | null> {
        const client = this.require();
        try {
            const data = await client.get(this.abs(file));
            if (!Buffer.isBuffer(data)) return null;
            return data.toString('utf8');
        } catch (e) {
            if (isMissingPathError(e)) return null;
            throw e;
        }
    }

    public async write(file: string, content: string): Promise<void> {
        const client = this.require();
        await client.put(Buffer.from(content, 'utf8'), this.abs(file));
    }

    public async mkdir(dir: string): Promise<void> {
        const client = this.require();
        // 第二个参数 true = 递归创建，已存在不报错
        await client.mkdir(this.abs(dir), true);
    }

    public async stat(file: string): Promise<ICloudStat | null> {
        const client = this.require();
        try {
            const info = (await client.stat(this.abs(file))) as {
                size: number;
                modifyTime?: number;
            };
            return { size: info.size ?? 0, mtime: (info.modifyTime ?? 0) * 1000 };
        } catch (e) {
            if (isMissingPathError(e)) return null;
            throw e;
        }
    }

    public async delete(file: string): Promise<void> {
        const client = this.require();
        try {
            await client.delete(this.abs(file));
        } catch (e) {
            if (!isMissingPathError(e)) throw e;
        }
    }

    /** 远端相对路径 → 绝对路径；SFTP 用 POSIX 路径，根目录为空时用 / */
    private abs(relative: string): string {
        const rel = normalize(relative);
        return this.root ? (rel ? `/${this.root}/${rel}` : `/${this.root}`) : `/${rel}`;
    }

    private require(): SftpClient {
        if (!this.client) throw new Error('not_connected');
        return this.client;
    }
}
/** SFTP 的「文件不存在」：错误码 2 / 文本匹配 */
function isMissingPathError(error: unknown): boolean {
    const code = (error as { code?: number | string } | null)?.code;
    const message = error instanceof Error ? error.message : String(error);
    return (
        code === 2 ||
        code === 'ENOENT' ||
        /no such file|not found|does not exist/i.test(message)
    );
}
