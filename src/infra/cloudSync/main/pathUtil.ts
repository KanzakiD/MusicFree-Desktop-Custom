/**
 * cloudSync — 远端路径拼接
 *
 * 为什么单独抽出来：FTP 的 ensureDir() 会逐级 cd 进目标目录，之后再用相对路径
 * 就会叠加（musicfree/backup.json → /musicfree/musicfree/backup.json），服务端回 550。
 * 所以 FTP 与 SFTP 一律用绝对路径，不依赖当前工作目录。
 */

/**
 * 拼接远端绝对路径。
 * @param root 远端根目录（如 musicfree）
 * @param relative 相对文件 / 目录（如 backup.json）
 */
export function joinRemotePath(root: string, relative: string): string {
    const clean = (value: string) => value.replace(/^\/+/, '').replace(/\/+$/, '');
    const dir = clean(root ?? '');
    const rel = clean(relative ?? '');
    const joined = dir && rel ? `${dir}/${rel}` : dir || rel;
    // 始终以 / 开头：FTP 下即「从根目录算起」，SFTP 下就是 POSIX 绝对路径
    return joined ? `/${joined}` : '/';
}
