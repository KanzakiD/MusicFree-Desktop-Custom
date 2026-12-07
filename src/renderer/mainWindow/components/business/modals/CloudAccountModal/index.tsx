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
import { Cloud, CloudUpload, CloudDownload, Merge, RefreshCw, Unplug, CircleAlert } from 'lucide-react';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import cloudSync from '@infra/cloudSync/renderer';
import { DEFAULT_PORTS } from '@infra/cloudSync/common/constant';
import ConflictPicker from './ConflictPicker';
import './index.scss';

export interface CloudAccountModalProps {
    close: () => void;
}

type Busy = null | 'connect' | 'sync' | 'disconnect' | 'refresh';

export default function CloudAccountModal({ close }: CloudAccountModalProps) {
    const { t } = useTranslation();

    const [protocol, setProtocol] = useState<ICloudSync.Protocol>('ftp');
    const [host, setHost] = useState('');
    const [port, setPort] = useState(21);
    const [username, setUsername] = useState('');
    const [password, setPassword] = useState('');
    const [remoteDir, setRemoteDir] = useState('musicfree');
    const [allowSelfSigned, setAllowSelfSigned] = useState(false);
    const [autoConnect, setAutoConnect] = useState(true);
    const [autoSync, setAutoSync] = useState(true);
    /** 上次启动自动连接失败的原因（静默记录，这里展示） */
    const [autoConnectError, setAutoConnectError] = useState<string | null>(null);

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
    /** 同名歌单冲突；非空时逐组让用户选 */
    const [conflicts, setConflicts] = useState<ICloudSync.ISheetConflict[]>([]);
    /** 每组冲突的决策，key = `${cloudId}|${localId}` */
    const [resolutions, setResolutions] = useState<
        Record<string, ICloudSync.ConflictResolution>
    >({});

    /** 把主进程给的状态应用到界面 */
    const applyStatus = useCallback((status: ICloudSync.IStatus) => {
        setConnected(status.connected);
        setAutoConnectError(status.autoConnectError ?? null);
        if (status.connected && status.snapshot) {
            setRemoteState(status.snapshot.remoteState ?? null);
            setRemoteSummary(status.snapshot.remote ?? null);
            setLocalSummary(status.snapshot.local ?? null);
            setDiff(status.snapshot.diff ?? null);
            const list = status.snapshot.conflicts ?? [];
            setConflicts(list);
            // 冲突默认「两个都留」，用户不改也能直接应用
            setResolutions((prev) => {
                const next = { ...prev };
                for (const c of list) {
                    const key = `${c.cloudId}|${c.localId}`;
                    if (!next[key]) next[key] = 'both';
                }
                return next;
            });
            // 上次停在「等用户选合并还是覆盖」，重开后把这组按钮还给他
            setNeedChoice(status.snapshot.branch === 'ask');
        }
    }, []);

    // 载入已保存的配置，并恢复「上一次是否还连着」
    // 弹窗每次打开都是新挂载，不查主进程的话连接状态永远是 false
    useEffect(() => {
        let mounted = true;
        (async () => {
            const [config, credential, status] = await Promise.all([
                cloudSync.getConfig(),
                cloudSync.getCredentialState(),
                cloudSync.getStatus(),
            ]);
            if (!mounted) return;
            setProtocol(config.protocol);
            setHost(config.host);
            setPort(config.port);
            setUsername(config.username);
            setRemoteDir(config.remoteDir);
            setAllowSelfSigned(config.allowSelfSigned);
            setAutoConnect(config.autoConnect !== false);
            setAutoSync(config.autoSync !== false);
            setHasSavedPassword(credential.hasPassword);
            setEncryptionAvailable(credential.encryptionAvailable);

            // 恢复「上一次是否还连着」；自动连接在后台跑完也会走 applyStatus
            applyStatus(status);

            // 打开时还没连上、但配置齐全 → 主动连一次。
            // 用户点开弹窗就是要用，不该让他等着猜自动连接有没有跑完。
            if (!status.connected && config.host && (credential.hasPassword || password)) {
                setBusy('connect');
                try {
                    const result = await cloudSync.connect();
                    if (result.success) {
                        setConnected(true);
                        setRemoteState(result.remoteState ?? null);
                        setRemoteSummary(result.remote ?? null);
                        setLocalSummary(result.local ?? null);
                        setDiff(result.diff ?? null);
                        setConflicts(result.conflicts ?? []);
                        if (result.branch === 'upload') await runSync('upload');
                        else if (result.branch === 'download') await runSync('download');
                        else if (result.branch === 'pushDeletes') await runSync('pushDeletes');
                        else if (result.branch === 'ask') setNeedChoice(true);
                    } else {
                        setConnectError(result.error ?? null);
                        setAutoConnectError(result.error ?? null);
                    }
                } finally {
                    setBusy(null);
                }
            } else if (status.connected) {
                // 已连接：后台再探一次，避免界面上挂着过期的「云端 X 首」。
                // 网络断了 refresh 会断开并广播，界面自动变成未连接 + 原因。
                void cloudSync.refresh();
            }
        })();

        // 自动连接在后台跑完时实时更新，不用重开弹窗
        const off = cloudSync.onStatusChanged((next) => {
            if (mounted) applyStatus(next);
        });

        return () => {
            mounted = false;
            off();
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
            autoConnect,
            autoSync,
        }),
        [protocol, host, port, username, remoteDir, allowSelfSigned, autoConnect, autoSync],
    );

    /** 保存 + 视情况测试 */
    /** 已连接时重新探测：网络断了会立刻断开并说明原因，不留过期信息 */
    const handleRefresh = useCallback(async () => {
        setBusy('refresh');
        try {
            const result = await cloudSync.refresh();
            if (!result.success) {
                setConnected(false);
                setConnectError(result.error ?? null);
                showToast(result.error ?? t('cloud_sync.connect_failed'), { type: 'error' });
                return;
            }
            setConnected(true);
            setRemoteState(result.remoteState ?? null);
            setRemoteSummary(result.remote ?? null);
            setLocalSummary(result.local ?? null);
            setDiff(result.diff ?? null);
            setConflicts(result.conflicts ?? []);
            setNeedChoice(result.branch === 'ask');
            showToast(t('cloud_sync.refreshed'), { type: 'success' });
        } finally {
            setBusy(null);
        }
    }, [t]);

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
            setConflicts(result.conflicts ?? []);

            // 分支由主进程统一判定：
            // 一致 → 不写库；单边领先 → 自动补齐；真冲突 → 才让用户选
            if (result.branch === 'upload') {
                await runSync('upload');
            } else if (result.branch === 'download') {
                await runSync('download');
            } else if (result.branch === 'identical') {
                showToast(t('cloud_sync.content_identical'), { type: 'success' });
            } else if (result.branch === 'pushDeletes') {
                // 本地删过、云端还留着：先把删除推上去，别把删掉的歌补回来
                await runSync('pushDeletes');
            } else {
                setNeedChoice(true);
            }
        } finally {
            setBusy(null);
        }
    }, [currentConfig, password, t]);

    const runSync = useCallback(
        async (
            mode: ICloudSync.SyncMode,
            decisions?: Record<string, ICloudSync.ConflictResolution>,
        ) => {
            setBusy('sync');
            setNeedChoice(false);
            try {
                const result = await cloudSync.sync(mode, decisions);
                if (!result.success) {
                    showToast(result.error ?? t('cloud_sync.sync_failed'), { type: 'error' });
                    return;
                }
                const key =
                    mode === 'upload'
                        ? 'cloud_sync.sync_upload_done'
                        : mode === 'download'
                          ? 'cloud_sync.sync_download_done'
                          : mode === 'pushDeletes'
                            ? 'cloud_sync.sync_delete_done'
                            : 'cloud_sync.sync_merge_done';
                showToast(
                    t(key, {
                        sheets: result.sheetsCount ?? 0,
                        songs: result.songsCount ?? 0,
                        count: result.deletedCount ?? 0,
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
            setConflicts([]);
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
                    <label className="cloud-account__checkbox">
                        <input
                            type="checkbox"
                            checked={autoConnect}
                            onChange={(e) => setAutoConnect(e.target.checked)}
                        />
                        {t('cloud_sync.auto_connect')}
                    </label>
                    <label className="cloud-account__checkbox">
                        <input
                            type="checkbox"
                            checked={autoSync}
                            onChange={(e) => setAutoSync(e.target.checked)}
                        />
                        {t('cloud_sync.auto_sync')}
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

                {!connected && autoConnectError && (
                    <div className="cloud-account__warn">
                        <CircleAlert size={14} />
                        {t('cloud_sync.auto_connect_failed', { reason: autoConnectError })}
                    </div>
                )}

                {busy === 'connect' && (
                    <div className="cloud-account__status">{t('cloud_sync.connecting')}</div>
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
                        {autoSync && (
                            <div className="cloud-account__hint">{t('cloud_sync.auto_sync_hint')}</div>
                        )}
                    </div>
                )}

                {/* 冲突选择 */}
                {needChoice && conflicts.length > 0 && (
                    <ConflictPicker
                        conflicts={conflicts}
                        resolutions={resolutions}
                        disabled={!!busy}
                        onChange={(key, choice) =>
                            setResolutions((prev) => ({ ...prev, [key]: choice }))
                        }
                        onApply={() => runSync('merge', resolutions)}
                    />
                )}

                {needChoice && conflicts.length === 0 && (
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
                                className="cloud-account__btn"
                                onClick={handleRefresh}
                                disabled={!!busy}
                            >
                                <RefreshCw size={14} />
                                {busy === 'refresh' ? t('cloud_sync.refreshing') : t('cloud_sync.refresh')}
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
