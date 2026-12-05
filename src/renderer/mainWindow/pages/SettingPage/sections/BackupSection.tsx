import { useState, useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { SettingsCard } from '../components/SettingsCard';
import { SettingRow } from '../components/SettingRow';
import { RadioGroup } from '@renderer/mainWindow/components/ui/RadioGroup';
import { Input } from '@renderer/mainWindow/components/ui/Input';
import { Select } from '@renderer/mainWindow/components/ui/Select';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { useConfigValue } from '@renderer/common/hooks/useConfigValue';
import { useBufferedConfigInput } from '../hooks/useBufferedConfigInput';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import { showModal, closeModal } from '@renderer/mainWindow/components/ui/Modal/modalManager';
import backup from '@infra/backup/renderer';
import systemUtil from '@infra/systemUtil/renderer';
import type { RestoreMode, IBackupResult, IR2Summary } from '@appTypes/infra/backup';

/**
 * 备份与恢复设置
 *
 * 配置项：backup.resumeBehavior、backup.webdav.*
 */
export function BackupSection() {
    const { t } = useTranslation();
    const [resumeBehavior, setResumeBehavior] = useConfigValue('backup.resumeBehavior');

    const webdavUrl = useBufferedConfigInput('backup.webdav.url');
    const webdavUsername = useBufferedConfigInput('backup.webdav.username');
    const webdavPassword = useBufferedConfigInput('backup.webdav.password');

    const r2Endpoint = useBufferedConfigInput('backup.r2.endpoint');
    const r2Bucket = useBufferedConfigInput('backup.r2.bucket');
    const r2AccessKey = useBufferedConfigInput('backup.r2.accessKeyId');
    const [r2KeepVersions, setR2KeepVersions] = useConfigValue('backup.r2.keepVersions');
    const [r2LimitGB, setR2LimitGB] = useConfigValue('backup.r2.limitGB');

    const [backupMode, setBackupMode] = useState<'file' | 'webdav' | 'r2'>('file');
    const [operating, setOperating] = useState(false);

    // ─── R2 云存档状态 ───
    const [r2SecretInput, setR2SecretInput] = useState('');
    const [r2HasSecret, setR2HasSecret] = useState(false);
    const [r2Summary, setR2Summary] = useState<IR2Summary | null>(null);
    const [r2Refreshing, setR2Refreshing] = useState(false);

    /** 统一处理恢复结果 */
    const handleRestoreResult = useCallback(
        (result: IBackupResult) => {
            closeModal('BackupProgressModal');
            if (result.success) {
                showToast(
                    result.localIgnored
                        ? t('settings.backup.resume_success_local_ignored', {
                              count: result.localIgnored,
                          })
                        : t('settings.backup.resume_success'),
                    { type: result.localIgnored ? 'warn' : 'success' },
                );
            } else if (result.error) {
                showToast(
                    t('settings.backup.resume_fail', {
                        reason: t(`settings.backup.${result.error}`, result.error),
                    }),
                    { type: 'error' },
                );
            }
        },
        [t],
    );

    /** 执行恢复操作（文件/WebDAV 共用） */
    const executeRestore = useCallback(
        async (restoreFn: (mode: RestoreMode) => Promise<IBackupResult>) => {
            const mode = (resumeBehavior ?? 'append') as RestoreMode;

            const doRestore = async () => {
                setOperating(true);
                showModal('BackupProgressModal', { action: 'restore' });
                try {
                    const result = await restoreFn(mode);
                    handleRestoreResult(result);
                } catch (e) {
                    closeModal('BackupProgressModal');
                    showToast(
                        t('settings.backup.resume_fail', {
                            reason: e instanceof Error ? e.message : String(e),
                        }),
                        { type: 'error' },
                    );
                } finally {
                    setOperating(false);
                }
            };

            if (mode === 'overwrite') {
                showModal('ConfirmModal', {
                    title: t('settings.backup.resume_music_sheet'),
                    message: t('settings.backup.overwrite_confirm'),
                    confirmDanger: true,
                    onConfirm: doRestore,
                });
            } else {
                await doRestore();
            }
        },
        [resumeBehavior, handleRestoreResult, t],
    );

    // ─── 文件备份 ───

    const handleBackupToFile = useCallback(async () => {
        const dialogResult = await systemUtil.showSaveDialog({
            title: t('settings.backup.backup_music_sheet'),
            defaultPath: `MusicFreeBackup_${formatDate()}.json`,
            filters: [
                {
                    name: t('settings.backup.musicfree_backup_file'),
                    extensions: ['json'],
                },
            ],
        });
        if (dialogResult.canceled || !dialogResult.filePath) return;

        setOperating(true);
        try {
            const result = await backup.backupToFile(dialogResult.filePath);
            if (result.success) {
                showToast(t('settings.backup.backup_success'), { type: 'success' });
            } else if (result.error) {
                showToast(t('settings.backup.backup_fail', { reason: result.error }), {
                    type: 'error',
                });
            }
        } catch (e) {
            showToast(
                t('settings.backup.backup_fail', {
                    reason: e instanceof Error ? e.message : String(e),
                }),
                { type: 'error' },
            );
        } finally {
            setOperating(false);
        }
    }, [t]);

    const handleRestoreFromFile = useCallback(async () => {
        const dialogResult = await systemUtil.showOpenDialog({
            title: t('settings.backup.resume_music_sheet'),
            filters: [
                {
                    name: t('settings.backup.musicfree_backup_file'),
                    extensions: ['json'],
                },
            ],
            properties: ['openFile'],
        });
        if (dialogResult.canceled || !dialogResult.filePaths[0]) return;

        const filePath = dialogResult.filePaths[0];
        return executeRestore((mode) => backup.restoreFromFile(filePath, mode));
    }, [executeRestore, t]);

    // ─── WebDAV ───

    const handleTestWebdav = useCallback(async () => {
        setOperating(true);
        try {
            const result = await backup.testWebDAV();
            if (result.success) {
                showToast(t('settings.backup.webdav_connect_success'), { type: 'success' });
            } else {
                showToast(t('settings.backup.webdav_connect_fail'), {
                    type: 'error',
                    description: result.error,
                });
            }
        } catch {
            showToast(t('settings.backup.webdav_connect_fail'), { type: 'error' });
        } finally {
            setOperating(false);
        }
    }, [t]);

    const handleBackupToWebDAV = useCallback(async () => {
        setOperating(true);
        try {
            const result = await backup.backupToWebDAV();
            if (result.success) {
                showToast(t('settings.backup.backup_success'), { type: 'success' });
            } else if (result.error) {
                showToast(
                    t('settings.backup.backup_fail', {
                        reason: t(`settings.backup.${result.error}`, result.error),
                    }),
                    { type: 'error' },
                );
            }
        } catch (e) {
            showToast(
                t('settings.backup.backup_fail', {
                    reason: e instanceof Error ? e.message : String(e),
                }),
                { type: 'error' },
            );
        } finally {
            setOperating(false);
        }
    }, [t]);

    const handleRestoreFromWebDAV = useCallback(() => {
        return executeRestore(backup.restoreFromWebDAV);
    }, [executeRestore]);

    // ─── R2 云存档 ───

    /** 把 `r2_quota_exceeded|已用|上限` 这种复合错误转成人话 */
    const r2ErrorText = useCallback(
        (raw?: string) => {
            if (!raw) return '';
            if (raw.startsWith('r2_quota_exceeded|')) {
                const [, used, limit] = raw.split('|');
                return t('settings.backup.r2_quota_exceeded', { used: `${used}MB`, limit: `${limit}MB` });
            }
            return t(`settings.backup.${raw}`, raw);
        },
        [t],
    );

    const refreshR2 = useCallback(async () => {
        setR2Refreshing(true);
        try {
            const [state, summary] = await Promise.all([
                backup.getR2SecretState(),
                backup.getR2Summary(),
            ]);
            setR2HasSecret(state.hasSecret);
            setR2Summary(summary);
        } catch {
            // 摘要失败不打断设置页
        } finally {
            setR2Refreshing(false);
        }
    }, []);

    // 切到 R2 时拉一次状态
    useEffect(() => {
        if (backupMode === 'r2') void refreshR2();
    }, [backupMode, refreshR2]);

    const handleSaveR2Secret = useCallback(async () => {
        const value = r2SecretInput.trim();
        if (!value) {
            showToast(t('settings.backup.r2_secret_empty'), { type: 'warn' });
            return;
        }
        const result = await backup.setR2Secret(value);
        if (result.success) {
            setR2SecretInput('');
            setR2HasSecret(true);
            showToast(t('settings.backup.r2_secret_saved_toast'), { type: 'success' });
            void refreshR2();
        } else {
            showToast(r2ErrorText(result.error), { type: 'error' });
        }
    }, [r2SecretInput, refreshR2, r2ErrorText, t]);

    const handleClearR2Secret = useCallback(async () => {
        await backup.clearR2Secret();
        setR2HasSecret(false);
        void refreshR2();
    }, [refreshR2]);

    const handleTestR2 = useCallback(async () => {
        setOperating(true);
        try {
            const result = await backup.testR2();
            if (result.success) {
                showToast(
                    t('settings.backup.r2_test_ok', {
                        count: result.objectCount ?? 0,
                        used: formatBytes(result.usedBytes ?? 0),
                    }),
                    { type: 'success' },
                );
                void refreshR2();
            } else {
                showToast(
                    t('settings.backup.r2_test_fail', { reason: r2ErrorText(result.error) }),
                    { type: 'error' },
                );
            }
        } finally {
            setOperating(false);
        }
    }, [refreshR2, r2ErrorText, t]);

    const handleUploadToR2 = useCallback(async () => {
        setOperating(true);
        try {
            const result = await backup.uploadToR2();
            if (result.success) {
                showToast(
                    t('settings.backup.r2_upload_ok', {
                        sheets: result.sheetsCount ?? 0,
                        songs: result.songsCount ?? 0,
                    }),
                    { type: 'success' },
                );
            } else {
                showToast(r2ErrorText(result.error), { type: 'error' });
            }
            void refreshR2();
        } finally {
            setOperating(false);
        }
    }, [refreshR2, r2ErrorText, t]);

    const handleRestoreFromR2 = useCallback(async () => {
        // 先拿一次最新的云端摘要，让人看清要覆盖成什么
        setOperating(true);
        let summary = r2Summary;
        try {
            summary = await backup.getR2Summary();
            setR2Summary(summary);
        } finally {
            setOperating(false);
        }
        if (!summary?.reachable) {
            showToast(r2ErrorText(summary?.error ?? 'r2_not_configured'), { type: 'error' });
            return;
        }
        if (!summary.latest) {
            showToast(t('settings.backup.r2_summary_none'), { type: 'warn' });
            return;
        }
        const latest = summary.latest;
        showModal('ConfirmModal', {
            title: t('settings.backup.r2_download'),
            message: t('settings.backup.r2_download_confirm', {
                time: formatDateTime(latest.createdAt),
                sheets: latest.sheetsCount,
                songs: latest.songsCount,
                size: formatBytes(latest.size),
            }),
            onConfirm: () => executeRestore(backup.restoreFromR2),
        });
    }, [r2Summary, executeRestore, r2ErrorText, t]);

    return (
        <SettingsCard
            title={t('settings.section_name.backup')}
            subtitle={t('settings.backup.backup_by_file')}
        >
            <SettingRow
                label={t('settings.backup.resume_mode_label')}
                description={t('settings.backup.resume_mode_desc')}
                control={
                    <Select
                        value={resumeBehavior ?? 'append'}
                        onChange={setResumeBehavior}
                        options={[
                            {
                                value: 'append',
                                label: t('settings.backup.resume_mode_append'),
                            },
                            {
                                value: 'overwrite',
                                label: t('settings.backup.resume_mode_overwrite'),
                            },
                        ]}
                    />
                }
            />
            <SettingRow
                label={t('settings.backup.backup_mode_label')}
                description={t('settings.backup.backup_mode_desc')}
                control={
                    <RadioGroup
                        value={backupMode}
                        onChange={(val) => setBackupMode(val as 'file' | 'webdav' | 'r2')}
                        options={[
                            {
                                value: 'file',
                                label: t('settings.backup.backup_by_file'),
                            },
                            {
                                value: 'webdav',
                                label: t('settings.backup.backup_by_webdav'),
                            },
                            {
                                value: 'r2',
                                label: t('settings.backup.backup_by_r2'),
                            },
                        ]}
                    />
                }
            />

            {backupMode === 'file' ? (
                <div className="p-setting__action-row">
                    <Button
                        variant="secondary"
                        size="sm"
                        onClick={handleBackupToFile}
                        disabled={operating}
                    >
                        {t('settings.backup.backup_to')}
                    </Button>
                    <Button
                        variant="secondary"
                        size="sm"
                        onClick={handleRestoreFromFile}
                        disabled={operating}
                    >
                        {t('settings.backup.resume_music_sheet')}
                    </Button>
                </div>
            ) : backupMode === 'webdav' ? (
                <>
                    <SettingRow
                        label={t('settings.backup.webdav_server_url')}
                        control={
                            <Input
                                value={webdavUrl.localValue}
                                onChange={webdavUrl.handleChange}
                                onBlur={webdavUrl.handleBlur}
                                placeholder="https://dav.example.com"
                            />
                        }
                    />
                    <SettingRow
                        label={t('settings.backup.username')}
                        control={
                            <Input
                                value={webdavUsername.localValue}
                                onChange={webdavUsername.handleChange}
                                onBlur={webdavUsername.handleBlur}
                                placeholder={t('settings.backup.username')}
                            />
                        }
                    />
                    <SettingRow
                        label={t('settings.backup.password')}
                        control={
                            <Input
                                value={webdavPassword.localValue}
                                onChange={webdavPassword.handleChange}
                                onBlur={webdavPassword.handleBlur}
                                placeholder={t('settings.backup.password')}
                                type="password"
                            />
                        }
                    />
                    <div className="p-setting__action-row">
                        <Button
                            variant="secondary"
                            size="sm"
                            onClick={handleTestWebdav}
                            disabled={operating}
                        >
                            {t('settings.backup.test_connection')}
                        </Button>
                        <Button
                            variant="secondary"
                            size="sm"
                            onClick={handleBackupToWebDAV}
                            disabled={operating}
                        >
                            {t('settings.backup.backup_to')}
                        </Button>
                        <Button
                            variant="secondary"
                            size="sm"
                            onClick={handleRestoreFromWebDAV}
                            disabled={operating}
                        >
                            {t('settings.backup.resume_music_sheet')}
                        </Button>
                    </div>
                </>
            ) : (
                <>
                    <p className="p-setting__note">{t('settings.backup.r2_provider_note')}</p>
                    <SettingRow
                        label={t('settings.backup.r2_endpoint')}
                        control={
                            <Input
                                value={r2Endpoint.localValue}
                                onChange={r2Endpoint.handleChange}
                                onBlur={r2Endpoint.handleBlur}
                                placeholder={t('settings.backup.r2_endpoint_ph')}
                            />
                        }
                    />
                    <SettingRow
                        label={t('settings.backup.r2_bucket')}
                        description={t('settings.backup.r2_bucket_desc')}
                        control={
                            <Input
                                value={r2Bucket.localValue}
                                onChange={r2Bucket.handleChange}
                                onBlur={r2Bucket.handleBlur}
                                placeholder="musicfree"
                            />
                        }
                    />
                    <SettingRow
                        label={t('settings.backup.r2_access_key')}
                        control={
                            <Input
                                value={r2AccessKey.localValue}
                                onChange={r2AccessKey.handleChange}
                                onBlur={r2AccessKey.handleBlur}
                                placeholder="Access Key ID"
                            />
                        }
                    />
                    <SettingRow
                        label={t('settings.backup.r2_secret')}
                        description={
                            r2HasSecret ? t('settings.backup.r2_secret_saved') : undefined
                        }
                        control={
                            <div className="p-setting__action-row">
                                <Input
                                    value={r2SecretInput}
                                    onChange={(e) => setR2SecretInput(e.target.value)}
                                    placeholder={t('settings.backup.r2_secret_ph')}
                                    type="password"
                                />
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    onClick={handleSaveR2Secret}
                                >
                                    {t('settings.backup.r2_save_secret')}
                                </Button>
                                {r2HasSecret && (
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        onClick={handleClearR2Secret}
                                    >
                                        {t('settings.backup.r2_clear_secret')}
                                    </Button>
                                )}
                            </div>
                        }
                    />
                    <SettingRow
                        label={t('settings.backup.r2_keep_versions')}
                        description={t('settings.backup.r2_keep_versions_desc')}
                        control={
                            <Select
                                value={String(r2KeepVersions ?? 10)}
                                onChange={(v) => setR2KeepVersions(Number(v))}
                                options={[
                                    { value: '5', label: '5' },
                                    { value: '10', label: '10' },
                                    { value: '20', label: '20' },
                                    { value: '30', label: '30' },
                                ]}
                            />
                        }
                    />
                    <SettingRow
                        label={t('settings.backup.r2_limit')}
                        description={t('settings.backup.r2_limit_desc')}
                        control={
                            <Select
                                value={String(r2LimitGB ?? 8)}
                                onChange={(v) => setR2LimitGB(Number(v))}
                                options={[
                                    { value: '2', label: '2 GB' },
                                    { value: '5', label: '5 GB' },
                                    { value: '8', label: '8 GB' },
                                    { value: '10', label: '10 GB' },
                                ]}
                            />
                        }
                    />
                    <div className="p-setting__action-row">
                        <Button
                            variant="secondary"
                            size="sm"
                            onClick={handleTestR2}
                            disabled={operating}
                        >
                            {t('settings.backup.r2_test')}
                        </Button>
                        <Button
                            variant="secondary"
                            size="sm"
                            onClick={handleUploadToR2}
                            disabled={operating}
                        >
                            {t('settings.backup.r2_upload')}
                        </Button>
                        <Button
                            variant="secondary"
                            size="sm"
                            onClick={handleRestoreFromR2}
                            disabled={operating}
                        >
                            {t('settings.backup.r2_download')}
                        </Button>
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => void refreshR2()}
                            loading={r2Refreshing}
                        >
                            {t('settings.backup.r2_refresh')}
                        </Button>
                    </div>
                    <div className="p-setting__row-desc">
                        {!r2Summary || !r2Summary.configured
                            ? t('settings.backup.r2_not_configured')
                            : !r2Summary.reachable
                              ? t('settings.backup.r2_test_fail', {
                                    reason: r2ErrorText(r2Summary.error),
                                })
                              : [
                                    r2Summary.latest
                                        ? t('settings.backup.r2_summary', {
                                              time: formatDateTime(r2Summary.latest.createdAt),
                                              sheets: r2Summary.latest.sheetsCount,
                                              songs: r2Summary.latest.songsCount,
                                              size: formatBytes(r2Summary.latest.size),
                                          })
                                        : t('settings.backup.r2_summary_none'),
                                    t('settings.backup.r2_usage', {
                                        used: formatBytes(r2Summary.usedBytes),
                                        limit: formatBytes(r2Summary.limitBytes),
                                        versions: r2Summary.versions,
                                    }),
                                ].join(' · ')}
                    </div>
                </>
            )}
        </SettingsCard>
    );
}

/** 字节数转可读文本 */
function formatBytes(bytes: number): string {
    if (!bytes || bytes < 0) return '0 KB';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** 时间戳转 YYYY-MM-DD HH:mm */
function formatDateTime(ts?: number): string {
    if (!ts) return '-';
    const d = new Date(ts);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 格式化日期为 YYYYMMDD_HHmmss（用于默认备份文件名） */
function formatDate(): string {
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}
