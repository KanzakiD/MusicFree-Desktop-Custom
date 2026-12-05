import { useCallback, useState } from 'react';
import type { IVeilSetting } from '@appTypes/infra/themepack';
import themePack from '@infra/themepack/renderer';
import { Button } from '@renderer/mainWindow/components/ui/Button';

/**
 * 背景微调面板
 *
 * 壁纸太亮导致文字看不清时，用两条滑块调节：
 *   - 背景透明度：100% 保留原壁纸，越低背景越黑
 *   - 毛玻璃：0 关闭，越高壁纸越模糊、越不透明
 *
 * 改动即时生效（preload 直接操作遮罩层），落盘做防抖。
 */
const DEFAULT_VEIL: IVeilSetting = { dim: 100, blur: 0 };

interface IVeilRowProps {
    label: string;
    hint: string;
    value: number;
    onChange: (value: number) => void;
}

function VeilRow({ label, hint, value, onChange }: IVeilRowProps) {
    const percent = Math.max(0, Math.min(100, value));
    return (
        <div className="p-theme__veil-row">
            <div className="p-theme__veil-label">
                <span className="p-theme__veil-name">{label}</span>
                <span className="p-theme__veil-hint">{hint}</span>
            </div>
            <input
                className="p-theme__veil-range"
                type="range"
                min={0}
                max={100}
                step={1}
                value={percent}
                aria-label={label}
                style={{
                    background: `linear-gradient(to right, var(--color-fill-brand) ${percent}%, var(--color-fill-neutral) ${percent}%)`,
                }}
                onChange={(e) => onChange(Number(e.target.value))}
            />
            <span className="p-theme__veil-value">{percent}%</span>
        </div>
    );
}

export default function VeilPanel() {
    const [setting, setSetting] = useState<IVeilSetting>(() => themePack.getVeilSetting());

    const update = useCallback((patch: Partial<IVeilSetting>) => {
        setSetting((prev) => {
            const next = { ...prev, ...patch };
            themePack.setVeilSetting(next);
            return next;
        });
    }, []);

    const handleReset = useCallback(() => {
        setSetting(DEFAULT_VEIL);
        themePack.setVeilSetting(DEFAULT_VEIL);
    }, []);

    return (
        <div className="p-theme__veil">
            <div className="p-theme__veil-head">
                <div className="p-theme__veil-copy">
                    <span className="p-theme__veil-title">背景微调</span>
                    <span className="p-theme__veil-desc">
                        壁纸太亮看不清字时，在这里压暗或加一层毛玻璃
                    </span>
                </div>
                <Button variant="ghost" size="sm" onClick={handleReset}>
                    恢复默认
                </Button>
            </div>
            <VeilRow
                label="背景透明度"
                hint="100% 保留原壁纸，越低整体背景越黑"
                value={setting.dim}
                onChange={(dim) => update({ dim })}
            />
            <VeilRow
                label="毛玻璃"
                hint="0% 关闭，越高壁纸越模糊、越不透明"
                value={setting.blur}
                onChange={(blur) => update({ blur })}
            />
        </div>
    );
}
