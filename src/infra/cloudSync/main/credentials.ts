/**
 * cloudSync — 密码的加密存取
 *
 * 用 Electron safeStorage（Windows 下走 DPAPI）加密后写到 userData 下，
 * 不进 config.json，避免密码明文躺在配置里。
 */

import { app, safeStorage } from 'electron';
import fs from 'fs';
import path from 'path';
import { CLOUD_PASSWORD_FILE } from '../common/constant';

function passwordPath(): string {
    return path.join(app.getPath('userData'), CLOUD_PASSWORD_FILE);
}

/** 写密码；系统不支持加密时抛错，由调用方提示用户 */
export function writePassword(password: string): void {
    if (!safeStorage.isEncryptionAvailable()) {
        throw new Error('当前系统不支持加密存储，无法保存密码');
    }
    fs.writeFileSync(passwordPath(), safeStorage.encryptString(password));
}

/** 读密码；没存过或解不开时返回空串 */
export function readPassword(): string {
    try {
        const buf = fs.readFileSync(passwordPath());
        return safeStorage.decryptString(buf);
    } catch {
        return '';
    }
}

/** 是否已存密码 + 能否加密 */
export function credentialState(): ICloudSync.ICredentialState {
    return {
        hasPassword: fs.existsSync(passwordPath()),
        encryptionAvailable: safeStorage.isEncryptionAvailable(),
    };
}

/** 清除已存密码 */
export function clearPassword(): void {
    try {
        fs.unlinkSync(passwordPath());
    } catch {
        // 不存在时忽略
    }
}
