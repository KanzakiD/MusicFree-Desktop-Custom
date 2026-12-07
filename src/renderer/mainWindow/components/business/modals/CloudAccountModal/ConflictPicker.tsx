/**
 * ConflictPicker — 同名但内容不同的歌单，逐组让用户选怎么处理
 *
 * 三种选择：
 * - 留本地：云端那份丢弃
 * - 留云端：本地那份丢弃
 * - 两个都留：云端那份自动改名（加「（云端）」后缀），不覆盖本地
 */

import { useTranslation } from 'react-i18next';
import { Merge } from 'lucide-react';

export interface ConflictPickerProps {
    conflicts: ICloudSync.ISheetConflict[];
    resolutions: Record<string, ICloudSync.ConflictResolution>;
    onChange: (key: string, choice: ICloudSync.ConflictResolution) => void;
    onApply: () => void;
    disabled?: boolean;
}

const CHOICES: Array<ICloudSync.ConflictResolution> = ['local', 'cloud', 'both'];

export default function ConflictPicker({
    conflicts,
    resolutions,
    onChange,
    onApply,
    disabled,
}: ConflictPickerProps) {
    const { t } = useTranslation();
    if (conflicts.length === 0) return null;

    return (
        <div className="cloud-account__conflicts">
            <p className="cloud-account__conflict-hint">
                {t('cloud_sync.conflict_hint', { count: conflicts.length })}
            </p>

            {conflicts.map((item) => {
                const key = `${item.cloudId}|${item.localId}`;
                const current = resolutions[key] ?? 'both';
                return (
                    <div key={key} className="cloud-account__conflict">
                        <div className="cloud-account__conflict-head">
                            <span className="cloud-account__conflict-title">{item.title}</span>
                            <span className="cloud-account__conflict-meta">
                                {t('cloud_sync.conflict_meta', {
                                    cloud: item.cloudCount,
                                    local: item.localCount,
                                    inter: item.inter,
                                })}
                            </span>
                        </div>
                        <div className="cloud-account__conflict-options">
                            {CHOICES.map((choice) => (
                                <button
                                    key={choice}
                                    type="button"
                                    className={`cloud-account__chip${
                                        current === choice ? ' is-active' : ''
                                    }`}
                                    onClick={() => onChange(key, choice)}
                                >
                                    {t(`cloud_sync.conflict_${choice}`)}
                                </button>
                            ))}
                        </div>
                    </div>
                );
            })}

            <p className="cloud-account__choice-note">{t('cloud_sync.conflict_note')}</p>
            <div className="cloud-account__actions">
                <button
                    type="button"
                    className="cloud-account__btn cloud-account__btn--primary"
                    onClick={onApply}
                    disabled={disabled}
                >
                    <Merge size={14} />
                    {t('cloud_sync.conflict_apply')}
                </button>
            </div>
        </div>
    );
}
