/**
 * R2 客户端（Cloudflare R2，S3 兼容协议）
 *
 * 为什么自己实现 SigV4 而不引 @aws-sdk/client-s3：
 *   1. SDK 体积十几 MB，为了一个上传功能不值
 *   2. 我们只需要 4 个操作：List / Put / Get / Delete
 *   3. 签名算法固定，实现一次就够（下面已按 S3 规范逐字段构造）
 */
import crypto from 'crypto';

export interface IR2Credentials {
    /** S3 端点，可带或不带 https:// 前缀 */
    endpoint: string;
    bucket: string;
    accessKeyId: string;
    secretAccessKey: string;
    /** R2 固定用 auto */
    region?: string;
}

export interface IR2Object {
    key: string;
    size: number;
    lastModified?: string;
}

export class R2Error extends Error {
    constructor(
        message: string,
        public readonly status: number,
        public readonly code: string,
    ) {
        super(message);
        this.name = 'R2Error';
    }
}

const SERVICE = 's3';

const sha256Hex = (buf: Buffer) => crypto.createHash('sha256').update(buf).digest('hex');
const hmac = (key: Buffer, data: string) => crypto.createHmac('sha256', key).update(data).digest();

/** 按 S3 规则编码路径：每段单独编码，保留分隔符 */
function encodePath(pathname: string): string {
    return pathname
        .split('/')
        .map((seg) =>
            encodeURIComponent(seg).replace(
                /[!'()*]/g,
                (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
            ),
        )
        .join('/');
}

function encodeQuery(query: Record<string, string>): string {
    return Object.keys(query)
        .sort()
        .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(query[k])}`)
        .join('&');
}

/** 从 S3 的错误 XML 里提取 Code / Message */
function parseError(text: string): { code: string; message: string } {
    const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1] ?? '';
    const message = /<Message>([^<]*)<\/Message>/.exec(text)?.[1] ?? '';
    return { code, message };
}

export class R2Client {
    private readonly host: string;
    private readonly bucket: string;
    private readonly accessKeyId: string;
    private readonly secretAccessKey: string;
    private readonly region: string;

    constructor(cred: IR2Credentials) {
        if (!cred.endpoint) throw new Error('r2_endpoint_missing');
        if (!cred.bucket) throw new Error('r2_bucket_missing');
        if (!cred.accessKeyId || !cred.secretAccessKey) throw new Error('r2_credentials_missing');

        this.host = cred.endpoint.replace(/^https?:\/\//, '').replace(/\/+$/, '');
        this.bucket = cred.bucket.replace(/^\/+|\/+$/g, '');
        this.accessKeyId = cred.accessKeyId;
        this.secretAccessKey = cred.secretAccessKey;
        this.region = cred.region || 'auto';
    }

    // ─── 签名 ───

    private sign(params: {
        method: string;
        /** 已经拼好桶名的完整路径，例如 /musicfree/backup/latest.json */
        path: string;
        query?: Record<string, string>;
        body?: Buffer;
    }): { url: string; headers: Record<string, string> } {
        const { method, path, query = {}, body = Buffer.alloc(0) } = params;

        const now = new Date();
        const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
        const dateStamp = amzDate.slice(0, 8);
        const payloadHash = sha256Hex(body);

        const canonicalHeadersMap: Record<string, string> = {
            host: this.host,
            'x-amz-content-sha256': payloadHash,
            'x-amz-date': amzDate,
        };
        const headerNames = Object.keys(canonicalHeadersMap).sort();
        const canonicalHeaders = headerNames
            .map((name) => `${name}:${canonicalHeadersMap[name]}\n`)
            .join('');
        const signedHeaders = headerNames.join(';');

        const canonicalRequest = [
            method,
            encodePath(path),
            encodeQuery(query),
            canonicalHeaders,
            signedHeaders,
            payloadHash,
        ].join('\n');

        const scope = `${dateStamp}/${this.region}/${SERVICE}/aws4_request`;
        const stringToSign = [
            'AWS4-HMAC-SHA256',
            amzDate,
            scope,
            sha256Hex(Buffer.from(canonicalRequest, 'utf8')),
        ].join('\n');

        let signingKey = hmac(Buffer.from(`AWS4${this.secretAccessKey}`), dateStamp);
        signingKey = hmac(signingKey, this.region);
        signingKey = hmac(signingKey, SERVICE);
        signingKey = hmac(signingKey, 'aws4_request');
        const signature = crypto
            .createHmac('sha256', signingKey)
            .update(stringToSign)
            .digest('hex');

        const authorization =
            `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, ` +
            `SignedHeaders=${signedHeaders}, Signature=${signature}`;

        const queryString = encodeQuery(query);
        return {
            url: `https://${this.host}${encodePath(path)}${queryString ? '?' + queryString : ''}`,
            headers: { ...canonicalHeadersMap, Authorization: authorization },
        };
    }

    private async request(
        method: string,
        objectKey: string,
        options: { query?: Record<string, string>; body?: Buffer } = {},
    ): Promise<{ status: number; text: string }> {
        const path = `/${this.bucket}${objectKey ? '/' + objectKey.replace(/^\/+/, '') : ''}`;
        const { url, headers } = this.sign({ method, path, ...options });

        const res = await fetch(url, {
            method,
            headers,
            // Buffer 在 TS 5.7+ 的类型里不直接兼容 BodyInit，转成 Uint8Array
            body:
                method === 'GET' || method === 'HEAD' || !options.body
                    ? undefined
                    : new Uint8Array(options.body),
        });
        const text = await res.text();

        if (res.status >= 400) {
            const { code, message } = parseError(text);
            throw new R2Error(
                `${code || 'HTTP ' + res.status}${message ? ': ' + message : ''}`,
                res.status,
                code,
            );
        }
        return { status: res.status, text };
    }

    // ─── 对象操作 ───

    /** 列出对象（自动翻页）；prefix 传空表示整个桶 */
    async listObjects(prefix = ''): Promise<IR2Object[]> {
        const objects: IR2Object[] = [];
        let token: string | undefined;

        for (let page = 0; page < 50; page++) {
            const query: Record<string, string> = { 'list-type': '2' };
            if (prefix) query.prefix = prefix;
            if (token) query['continuation-token'] = token;

            const { text } = await this.request('GET', '', { query });

            for (const match of text.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
                const block = match[1];
                const key = /<Key>([^<]*)<\/Key>/.exec(block)?.[1];
                const size = Number(/<Size>(\d+)<\/Size>/.exec(block)?.[1] ?? 0);
                const lastModified = /<LastModified>([^<]*)<\/LastModified>/.exec(block)?.[1];
                if (key) objects.push({ key, size, lastModified });
            }

            const truncated = /<IsTruncated>true<\/IsTruncated>/.test(text);
            token = /<NextContinuationToken>([^<]*)<\/NextContinuationToken>/.exec(text)?.[1];
            if (!truncated || !token) break;
        }

        return objects;
    }

    async putObject(objectKey: string, body: string | Buffer, contentType?: string): Promise<void> {
        const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
        const path = `/${this.bucket}/${objectKey.replace(/^\/+/, '')}`;
        const { url, headers } = this.sign({
            method: 'PUT',
            path,
            body: buffer,
        });
        const res = await fetch(url, {
            method: 'PUT',
            headers: { ...headers, ...(contentType ? { 'content-type': contentType } : {}) },
            body: new Uint8Array(buffer),
        });
        if (res.status >= 400) {
            const text = await res.text();
            const { code, message } = parseError(text);
            throw new R2Error(
                `${code || 'HTTP ' + res.status}${message ? ': ' + message : ''}`,
                res.status,
                code,
            );
        }
    }

    async getObjectText(objectKey: string): Promise<string> {
        const { text } = await this.request('GET', objectKey);
        return text;
    }

    async deleteObject(objectKey: string): Promise<void> {
        await this.request('DELETE', objectKey);
    }
}
