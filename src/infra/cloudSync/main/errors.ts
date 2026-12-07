/**
 * cloudSync — 把底层错误翻译成用户能看懂的提示
 */

export function describeError(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    const code = (error as { code?: string | number } | null)?.code;
    if (/not_connected/.test(raw)) return '尚未连接服务器';
    if (/ECONNREFUSED/i.test(raw) || code === 'ECONNREFUSED')
        return '服务器拒绝连接，请检查地址和端口';
    if (/ENOTFOUND|EAI_AGAIN/i.test(raw) || code === 'ENOTFOUND') return '服务器地址无法解析';
    if (/ETIMEDOUT|timeout|timed out/i.test(raw) || code === 'ETIMEDOUT') return '服务器连接超时';
    if (/authentication|login|530|auth/i.test(raw)) return '账号或密码不正确';
    if (/certificate|self.signed|depth zero/i.test(raw))
        return '服务器证书校验失败，可在下方允许自签名证书后重试';
    if (/ECONNRESET/i.test(raw)) return '连接被服务器中断';
    if (/550|cannot find the path|no such file/i.test(raw))
        return '远端目录不存在或当前账号没有写权限（检查远端目录名与账号权限）';
    return raw || '服务器连接失败';
}
