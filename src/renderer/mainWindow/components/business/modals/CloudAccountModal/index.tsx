/**
 * CloudAccountModal — 云账号（FTP / FTPS / SFTP 歌单同步）
 *
 * 流程：
 *  1. 选协议 → 端口跟着变（FTP/FTPS 21，SFTP 22），可手改
 *  2. 填地址 / 账号 / 密码 → 保存 → 测试连接
 *  3. 连接后按远端状态给三条路：全量上传 / 云端覆盖本地 / 让用户二选一
 *  4. 同步完成后可以断开
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Cloud, CloudUpload, CloudDownload, Merge, Plug, Unplug, CircleAlert } from 'lucide-react';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import cloudSync from '@infra/cloudSync/renderer';
import { DEFAULT_PORTS } from '@infra/cloudSync/common/constant';
import './index.scss';

export interface CloudAccountModalProps {
    close: () => void;
}

type Busy = null | 'test' | 'connect' | 'sync' | 'disconnect';

export default function CloudAccountModal({ close }: CloudAccountModalProps) {
    const { t } = useTranslation();

    const [protocol, setProtocol] = useState<ICloudSync.Protocol>('ftp');
    const [host, setHost] = useState('');
    const [port, setPort] = useState(21);
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [remoteDir, setRemoteDir] = useState('musicfree');
    const [allowSelfSigned, setAllowSelfSigned] = useState(false);

    const [hasSavedPassword, setHasSavedPassword] = useState(false);
    const [encryptionAvailable, setEncryptionAvailable] = useState(true);

    const [busy, setBusy] = useState<Busy>(null);
    const [connected, setConnected] = useState(false);
    const [connectError, setConnectError] = useState<string | null>(null);
    const [remoteState, setRemoteState] = useState<ICloudSync.RemoteState | null>(null);
    const [remoteSummary, setRemoteSummary] = useState<ICloudSync.IRemoteSummary | null>(null);
    const [localSummary, setLocalSummary] = useState<ICloudSync.ILocalSummary | null>(null);
    /** 两边都有歌单时，等用户选合并还是覆盖 */
    const [needChoice, setNeedChoice] = useState(false);
    /** 差异明细，用于在弹窗里写清会丢多少首 */
    const [diff, setDiff] = useState<ICloudSync.IContentDiff | null>(null);

    // 载入已保存的配置
    useEffect(() => {
        let mounted = true;
        (async () => {
            const [config, credential] = await Promise.all([
                cloudSync.getConfig(),
                cloudSync.getCredentialState(),
            ]);
            if (!mounted) return;
            setProtocol(config.protocol);
            setHost(config.host);
            setPort(config.port);
            setUsername(config.username);
            setRemoteDir(config.remoteDir);
            setAllowSelfSigned(config.allowSelfSigned);
            setHasSavedPassword(credential.hasPassword);
            setEncryptionAvailable(credential.encryptionAvailable);
        })();
        return () => {
            mounted = false;
        };
    }, []);

    /** 换协议：端口只在「还是上一个协议的默认端口」时才跟着变，避免覆盖用户手改的值 */
    const handleProtocolChange = useCallback(
        (next: ICloudSync.Protocol) => {
            setPort((current) => (current === DEFAULT_PORTS[protocol] ? DEFAULT_PORTS[next] : current));
            setProtocol(next);
        },
        [protocol],
    );

    const currentConfig = useMemo<ICloudSync.IConfig>(
        () => ({
            protocol,
            host: host.trim(),
            port: Number(port) || DEFAULT_PORTS[protocol],
            username: username.trim(),
            remoteDir: remoteDir.trim() || 'musicfree',
            allowSelfSigned,
        }),
        [protocol, host, port, username, remoteDir, allowSelfSigned],
    );

    /** 保存 + 视情况测试 */
    const handleSave = useCallback(async () => {
        if (!currentConfig.host) {
            showToast(t('cloud_sync.host_required'), { type: 'error' });
            return;
        }
        if (!password && !hasSavedPassword) {
            showToast(t('cloud_sync.password_required'), { type: 'error' });
            return;
        }
        const state = await cloudSync.saveConfig(currentConfig, password || null);
        setHasSavedPassword(state.hasPassword);
        setPassword('');
        showToast(t('cloud_sync.saved'), { type: 'success' });
    }, [currentConfig, password, hasSavedPassword, t]);

    const handleTest = useCallback(async () => {
        if (!currentConfig.host) {
            showToast(t('cloud_sync.host_required'), { type: 'error' });
            return;
        }
        setBusy('test');
        setConnectError(null);
        try {
            // 先落盘，保证「测试通过后直接连接」用的是同一份配置
            await cloudSync.saveConfig(currentConfig, password || null);
            const result = await cloudSync.testConnection(currentConfig, password || null);
            if (result.success) {
                showToast(t('cloud_sync.test_success'), { type: 'success' });
                setRemoteState(result.remoteState ?? null);
                setRemoteSummary(result.remote ?? null);
                setLocalSummary(result.local ?? null);
            } else {
                setConnectError(result.error ?? t('cloud_sync.connect_failed'));
                showToast(result.error ?? t('cloud_sync.connect_failed'), { type: 'error' });
            }
        } finally {
            setBusy(null);
        }
    }, [currentConfig, password, t]);

    const handleConnect = useCallback(async () => {
        setBusy('connect');
        setConnectError(null);
        try {
            await cloudSync.saveConfig(currentConfig, password || null);
            const result = await cloudSync.connect();
            if (!result.success) {
                setConnectError(result.error ?? t('cloud_sync.connect_failed'));
                setConnected(false);
                return;
            }
            setConnected(true);
            setRemoteState(result.remoteState ?? null);
            setRemoteSummary(result.remote ?? null);
            setLocalSummary(result.local ?? null);

            setDiff(result.diff ?? null);

            // 分支由主进程统一判定：
            // 一致 → 不写库；单边领先 → 自动补齐；真冲突 → 才让用户选
            if (result.branch === 'upload') {
                await runSync('upload');
            } else if (result.branch === 'download') {
                await runSync('download');
            } else if (result.branch === 'identical') {
                showToast(t('cloud_sync.content_identical'), { type: 'success' });
            } else {
                setNeedChoice(true);
            }
        } finally {
            setBusy(null);
        }
    }, [currentConfig, password, t]);

    const runSync = useCallback(
        async (mode: ICloudSync.SyncMode) => {
            setBusy('sync');
            setNeedChoice(false);
            try {
                const result = await cloudSync.sync(mode);
                if (!result.success) {
                    showToast(result.error ?? t('cloud_sync.sync_failed'), { type: 'error' });
                    return;
                }
                const key =
                    mode === 'upload'
                        ? 'cloud_sync.sync_upload_done'
                        : mode === 'download'
                          ? 'cloud_sync.sync_download_done'
                          : 'cloud_sync.sync_merge_done';
                showToast(
                    t(key, {
                        sheets: result.sheetsCount ?? 0,
                        songs: result.songsCount ?? 0,
                    }),
                    { type: 'success' },
                );
                // 同步后刷新摘要
                const check = await cloudSync.isConnected();
                setConnected(check);
            } finally {
                setBusy(null);
            }
        },
        [t],
    );

    const handleDisconnect = useCallback(async () => {
        setBusy('disconnect');
        try {
            await cloudSync.disconnect();
            setConnected(false);
            setNeedChoice(false);
            setDiff(null);
            setRemoteState(null);
            setRemoteSummary(null);
        } finally {
            setBusy(null);
        }
    }, []);

    return (
        <Modal open onClose={close} title={t('cloud_sync.title')} size="md">
            <div className="cloud-account">
                <p className="cloud-account__intro">{t('cloud_sync.intro')}</p>

                {/* 协议 */}
                <div className="cloud-account__field">
                    <label className="cloud-account__label">{t('cloud_sync.protocol')}</label>
                    <div className="cloud-account__protocols">
                        {(['ftp', 'ftps', 'sftp'] as const).map((item) => (
                            <button
                                key={item}
                                type="button"
                                className={`cloud-account__protocol${
                                    protocol === item ? ' is-active' : ''
                                }`}
                                onClick={() => handleProtocolChange(item)}
                            >
                                {item.toUpperCase()}
                            </button>
                        ))}
                    </div>
                </div>

                {/* 地址 + 端口 */}
                <div className="cloud-account__row">
                    <div className="cloud-account__field cloud-account__field--grow">
                        <label className="cloud-account__label">{t('cloud_sync.host')}</label>
                        <input
                            className="cloud-account__input"
                            value={host}
                            placeholder="nas.example.com"
                            onChange={(e) => setHost(e.target.value)}
                        />
                    </div>
                    <div className="cloud-account__field cloud-account__field--port">
                        <label className="cloud-account__label">{t('cloud_sync.port')}</label>
                        <input
                            className="cloud-account__input"
                            type="number"
                            value={port}
                            onChange={(e) => setPort(Number(e.target.value) || 0)}
                        />
                    </div>
                </div>

                {/* 账号 + 密码 */}
                <div className="cloud-account__row">
                    <div className="cloud-account__field cloud-account__field--grow">
                        <label className="cloud-account__label">{t('cloud_sync.username')}</label>
                        <input
                            className="cloud-account__input"
                            value={username}
                            onChange={(e) => setUsername(e.target.value)}
                        />
                    </div>
                    <div className="cloud-account__field cloud-account__field--grow">
                        <label className="cloud-account__label">{t('cloud_sync.password')}</label>
                        <input
                            className="cloud-account__input"
                            type="password"
                            value={password}
                            placeholder={
                                hasSavedPassword ? t('cloud_sync.password_saved') : ''
                            }
                            onChange={(e) => setPassword(e.target.value)}
                        />
                    </div>
                </div>

                {/* 远端目录 + 自签名 */}
                <div className="cloud-account__row">
                    <div className="cloud-account__field cloud-account__field--grow">
                        <label className="cloud-account__label">{t('cloud_sync.remote_dir')}</label>
                        <input
                            className="cloud-account__input"
                            value={remoteDir}
                            onChange={(e) => setRemoteDir(e.target.value)}
                        />
                    </div>
                    <label className="cloud-account__checkbox">
                        <input
                            type="checkbox"
                            checked={allowSelfSigned}
                            onChange={(e) => setAllowSelfSigned(e.target.checked)}
                        />
                        {t('cloud_sync.allow_self_signed')}
                    </label>
                </div>

                {!encryptionAvailable && (
                    <div className="cloud-account__warn">
                        <CircleAlert size={14} />
                        {t('cloud_sync.no_encryption')}
                    </div>
                )}

                {/* 状态 */}
                {connectError && (
                    <div className="cloud-account__error">
                        <CircleAlert size={14} />
                        <span>{connectError}</span>
                    </div>
                )}

                {connected && (
                    <div className="cloud-account__status">
                        <div>
                            {t('cloud_sync.status_connected')} ·{' '}
                            {remoteState === 'hasBackup'
                                ? t('cloud_sync.status_remote', {
                                      sheets: remoteSummary?.sheetsCount ?? 0,
                                      songs: remoteSummary?.songsCount ?? 0,
                                  })
                                : remoteState === 'empty'
                                  ? t('cloud_sync.status_remote_empty')
                                  : t('cloud_sync.status_remote_no_dir')}
                        </div>
                        <div>
                            {t('cloud_sync.status_local', {
                                sheets: localSummary?.sheetsCount ?? 0,
                                songs: localSummary?.songsCount ?? 0,
                            })}
                        </div>
                    </div>
                )}

                {/* 冲突选择 */}
                {needChoice && (
                    <div className="cloud-account__choice">
                        <p>
                            {t('cloud_sync.choice_hint', {
                                cloud: diff?.cloudOnly ?? 0,
                                local: diff?.localOnly ?? 0,
                            })}
                        </p>
                        {diff?.orderDiffers && (
                            <p className="cloud-account__choice-note">
                                {t('cloud_sync.order_differs')}
                            </p>
                        )}
                        <div className="cloud-account__choice-actions">
                            <button
                                type="button"
                                className="cloud-account__btn cloud-account__btn--primary"
                                onClick={() => runSync('merge')}
                            >
                                <Merge size={14} />
                                {t('cloud_sync.choice_merge')}
                            </button>
                            <button
                                type="button"
                                className="cloud-account__btn"
                                onClick={() => runSync('download')}
                            >
                                <CloudDownload size={14} />
                                {t('cloud_sync.choice_replace')}
                            </button>
                        </div>
                        <p className="cloud-account__choice-note">
                            {t('cloud_sync.choice_merge_desc')}
                        </p>
                        <p className="cloud-account__choice-note">
                            {t('cloud_sync.choice_replace_desc', {
                                count: diff?.localOnly ?? 0,
                            })}
                        </p>
                    </div>
                )}

                {/* 操作 */}
                <div className="cloud-account__actions">
                    <button
                        type="button"
                        className="cloud-account__btn"
                        onClick={handleSave}
                        disabled={!!busy}
                    >
                        {t('cloud_sync.save')}
                    </button>
                    <button
                        type="button"
                        className="cloud-account__btn"
                        onClick={handleTest}
                        disabled={!!busy}
                    >
                        <Plug size={14} />
                        {busy === 'test' ? t('cloud_sync.testing') : t('cloud_sync.test')}
                    </button>
                    {connected ? (
                        <>
                            <button
                                type="button"
                                className="cloud-account__btn"
                                onClick={() => runSync('upload')}
                                disabled={!!busy}
                            >
                                <CloudUpload size={14} />
                                {t('cloud_sync.upload')}
                            </button>
                            <button
                                type="button"
                                className="cloud-account__btn"
                                onClick={() => runSync('download')}
                                disabled={!!busy}
                            >
                                <CloudDownload size={14} />
                                {t('cloud_sync.download')}
                            </button>
                            <button
                                type="button"
                                className="cloud-account__btn cloud-account__btn--danger"
                                onClick={handleDisconnect}
                                disabled={!!busy}
                            >
                                <Unplug size={14} />
                                {t('cloud_sync.disconnect')}
                            </button>
                        </>
                    ) : (
                        <button
                            type="button"
                            className="cloud-account__btn cloud-account__btn--primary"
                            onClick={handleConnect}
                            disabled={!!busy}
                        >
                            <Cloud size={14} />
                            {busy === 'connect' ? t('cloud_sync.connecting') : t('cloud_sync.connect')}
                        </button>
                    )}
                </div>
            </div>
        </Modal>
    );
}
