/**
 * cloudSync — FTP / FTPS 实现（basic-ftp）
 *
 * 坑位记录（实测验证过再补充结论）：
 * - FTP 走被动模式。NAS 在 NAT 后必须让服务端「PASV 模式报告外部 IP」，
 *   路由器还要放行被动端口段，否则能登录却列不出目录（425 / 空列表）
 * - FTPS 是显式 TLS（AUTH TLS，端口通常仍是 21）。证书域名必须和连接地址一致，
 *   用 IP 直连常报证书不匹配 → 由 allowSelfSigned 开关决定是否放行
 */

import { Client, type FileInfo } from 'basic-ftp';
import { Readable, Writable } from 'stream';
import { CONNECT_TIMEOUT_MS } from '../common/constant';
import { joinRemotePath } from './pathUtil';
import type { ICloudAuth, ICloudEntry, ICloudStat, ICloudStorage } from './cloudStorage';

/** 规范化远端路径：去掉前后斜杠，空串表示根目录 */
function normalize(p: string): string {
    return p.replace(/^\/+/, '').replace(/\/+$/, '');
}

export class FtpStorage implements ICloudStorage {
    private client: Client | null = null;
    private readonly root: string;
    private readonly secure: boolean;

    constructor(private readonly auth: ICloudAuth) {
        this.root = normalize(auth.remoteDir);
        this.secure = auth.protocol === 'ftps';
    }

    public async connect(): Promise<void> {
        const client = new Client(CONNECT_TIMEOUT_MS);
        // 关闭命令日志：三个协议统一体验，不往控制台刷协议细节
        client.ftp.verbose = false;
        try {
            await client.access({
                host: this.auth.host,
                port: this.auth.port,
                user: this.auth.username,
                password: this.auth.password,
                secure: this.secure,
                // 自签名 / 域名不匹配时放行；默认不接受，避免无感降级到不安全连接
                secureOptions:
                    this.secure && this.auth.allowSelfSigned
                        ? { rejectUnauthorized: false }
                        : undefined,
            });
            this.client = client;
        } catch (e) {
            client.close();
            throw e;
        }
    }

    public async disconnect(): Promise<void> {
        const client = this.client;
        this.client = null;
        if (client) {
            try {
                client.close();
            } catch {
                // 关闭失败不影响后续
            }
        }
    }

    public async list(dir: string): Promise<ICloudEntry[] | null> {
        const client = this.require();
        try {
            const entries: FileInfo[] = await client.list(this.abs(dir));
            return entries.map((entry) => ({
                name: entry.name,
                type: entry.isDirectory ? 'dir' : 'file',
                size: entry.size ?? 0,
            }));
        } catch (e) {
            // 目录不存在与其它错误的区分：basic-ftp 在 550 时抛错，按「没目录」处理
            if (isMissingPathError(e)) return null;
            throw e;
        }
    }

    public async read(file: string): Promise<string | null> {
        const client = this.require();
        try {
            // basic-ftp v6 只有 downloadTo(Writable)，没有 downloadToBuffer，
            // 这里用内存流收集（备份 JSON 只有几 MB）
            const chunks: Buffer[] = [];
            const sink = new Writable({
                write(chunk, _enc, callback) {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    callback();
                },
            });
            await client.downloadTo(sink, this.abs(file));
            return Buffer.concat(chunks).toString('utf8');
        } catch (e) {
            if (isMissingPathError(e)) return null;
            throw e;
        }
    }

    public async write(file: string, content: string): Promise<void> {
        const client = this.require();
        await client.uploadFrom(Readable.from([Buffer.from(content, 'utf8')]), this.abs(file));
    }

    public async mkdir(dir: string): Promise<void> {
        const client = this.require();
        // ensureDir 会逐级创建并停在目标目录，已存在不报错；
        // 建完回到根，避免影响后续操作
        await client.ensureDir(this.abs(dir));
        try {
            await client.cd('/');
        } catch {
            // 个别服务端不允许 cd /，后续都用绝对路径，不受影响
        }
    }

    public async stat(file: string): Promise<ICloudStat | null> {
        const client = this.require();
        try {
            const size = await client.size(this.abs(file));
            let mtime = 0;
            try {
                const modified = await client.lastMod(this.abs(file));
                mtime = modified ? modified.getTime() : 0;
            } catch {
                // 有的服务端不支持 MDTM，拿不到时间就当 0
            }
            return { size, mtime };
        } catch (e) {
            if (isMissingPathError(e)) return null;
            throw e;
        }
    }

    public async delete(file: string): Promise<void> {
        const client = this.require();
        try {
            await client.remove(this.abs(file));
        } catch (e) {
            if (!isMissingPathError(e)) throw e;
        }
    }

    /**
     * 远端相对路径 → 绝对路径。
     * 必须是绝对路径：ensureDir() 会把工作目录切进目标目录，
     * 相对路径会随之叠加成 musicfree/musicfree/xxx（服务端回 550）。
     */
    private abs(relative: string): string {
        return joinRemotePath(this.root, relative);
    }

    private require(): Client {
        if (!this.client) throw new Error('not_connected');
        return this.client;
    }
}

/** FTP 的「文件/目录不存在」：550 是标准码，部分服务端用 521/450 */
function isMissingPathError(error: unknown): boolean {
    const code = (error as { code?: number } | null)?.code;
    const message = error instanceof Error ? error.message : String(error);
    return (
        code === 550 ||
        code === 521 ||
        code === 450 ||
        code === 553 ||
        /no such file|not found|cannot find the path|does not exist/i.test(message)
    );
}
