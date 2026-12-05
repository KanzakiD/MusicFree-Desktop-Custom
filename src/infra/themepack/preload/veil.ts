/**
 * themepack — 背景遮罩（压暗 + 毛玻璃）
 *
 * 主题壁纸（iframe / blurHash / CSS）铺在 body 最底层，应用界面在它上面。
 * 这里在「壁纸」与「#root」之间插入一层 fixed 遮罩，只影响壁纸，不影响界面内容：
 *
 *   - dim  「背景透明度」100 = 原壁纸，0 = 全黑
 *   - blur 「毛玻璃」    0 = 关闭，100 = 最厚（模糊 + 雾面）
 *
 * 设置存 localStorage（与主题缓存同源），同步阶段即可还原，不会闪一下。
 */
import {
    DEFAULT_VEIL_SETTING,
    THEMEPACK_VEIL_DIM_NODE_ID,
    THEMEPACK_VEIL_GLASS_NODE_ID,
    THEMEPACK_VEIL_NODE_ID,
    THEMEPACK_VEIL_STORAGE_KEY,
} from '../common/constant';
import type { IVeilSetting } from '@appTypes/infra/themepack';

/** 压暗上限：留一点壁纸的呼吸感，不至于完全死黑 */
const DIM_ALPHA_MAX = 0.94;
/** 毛玻璃最大模糊半径（px） */
const BLUR_PX_MAX = 32;
/** 毛玻璃雾面色最大不透明度 */
const GLASS_ALPHA_MAX = 0.34;

function clamp(value: unknown, min: number, max: number, fallback: number): number {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, num));
}

/** 读取设置（localStorage 不可用时回退默认值） */
export function readVeilSetting(): IVeilSetting {
    try {
        const raw = localStorage.getItem(THEMEPACK_VEIL_STORAGE_KEY);
        if (!raw) return { ...DEFAULT_VEIL_SETTING };
        const parsed = JSON.parse(raw) as Partial<IVeilSetting>;
        return {
            dim: clamp(parsed?.dim, 0, 100, DEFAULT_VEIL_SETTING.dim),
            blur: clamp(parsed?.blur, 0, 100, DEFAULT_VEIL_SETTING.blur),
        };
    } catch {
        return { ...DEFAULT_VEIL_SETTING };
    }
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;

/** 拖动滑块时高频触发，落盘做防抖（DOM 更新仍是实时的） */
function persistVeilSetting(setting: IVeilSetting): void {
    if (persistTimer) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
        persistTimer = null;
        try {
            localStorage.setItem(THEMEPACK_VEIL_STORAGE_KEY, JSON.stringify(setting));
        } catch {
            // localStorage 不可用，忽略
        }
    }, 150);
}

/**
 * 读取主题的基础背景色，用于毛玻璃的雾面色。
 * 取不到时回退纯黑。
 */
function readThemeBaseRgb(): string {
    try {
        const raw = getComputedStyle(document.documentElement)
            .getPropertyValue('--color-bg-base')
            .trim();

        const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(raw);
        if (hexMatch) {
            let hex = hexMatch[1];
            if (hex.length === 3) {
                hex = hex
                    .split('')
                    .map((c) => c + c)
                    .join('');
            }
            const value = parseInt(hex, 16);
            return `${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}`;
        }

        const rgbMatch = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(raw);
        if (rgbMatch) {
            return `${Math.round(+rgbMatch[1])}, ${Math.round(+rgbMatch[2])}, ${Math.round(+rgbMatch[3])}`;
        }
    } catch {
        // 忽略
    }
    return '0, 0, 0';
}

/** 把遮罩插到壁纸之上、#root 之前（同层级按 DOM 顺序绘制） */
function mountVeil(root: HTMLElement): void {
    const attach = () => {
        const body = document.body;
        if (!body) return false;
        const appRoot = document.getElementById('root');
        if (appRoot && appRoot.parentElement === body) {
            body.insertBefore(root, appRoot);
            return true;
        }
        return false;
    };

    if (!attach()) {
        document.addEventListener('DOMContentLoaded', attach, { once: true });
    }
}

function createLayer(id: string): HTMLDivElement {
    const layer = document.createElement('div');
    layer.id = id;
    layer.setAttribute('aria-hidden', 'true');
    layer.style.cssText = 'position:absolute;inset:0;pointer-events:none;';
    return layer;
}

/**
 * 应用遮罩。传入 setting 时同时落盘。
 * 两项都关闭时直接移除节点，不残留。
 */
export function applyVeil(setting: IVeilSetting = readVeilSetting()): void {
    const dimAlpha = ((100 - setting.dim) / 100) * DIM_ALPHA_MAX;
    const blurPx = (setting.blur / 100) * BLUR_PX_MAX;
    const glassAlpha = (setting.blur / 100) * GLASS_ALPHA_MAX;

    const active = dimAlpha > 0.002 || blurPx > 0.2 || glassAlpha > 0.002;
    let veil = document.getElementById(THEMEPACK_VEIL_NODE_ID) as HTMLDivElement | null;

    if (!active) {
        veil?.remove();
        return;
    }

    if (!veil) {
        veil = document.createElement('div');
        veil.id = THEMEPACK_VEIL_NODE_ID;
        veil.setAttribute('aria-hidden', 'true');
        veil.style.cssText = [
            'position:fixed',
            'inset:0',
            'z-index:0',
            'pointer-events:none',
            'transition:background-color .16s ease',
        ].join(';');

        // 顺序即层序：先毛玻璃（作用于壁纸），再压暗（盖在毛玻璃上）
        veil.appendChild(createLayer(THEMEPACK_VEIL_GLASS_NODE_ID));
        veil.appendChild(createLayer(THEMEPACK_VEIL_DIM_NODE_ID));

        mountVeil(veil);
    }

    const glass = veil.querySelector<HTMLDivElement>(`#${THEMEPACK_VEIL_GLASS_NODE_ID}`);
    const dim = veil.querySelector<HTMLDivElement>(`#${THEMEPACK_VEIL_DIM_NODE_ID}`);

    if (glass) {
        const filter = blurPx > 0.2 ? `blur(${blurPx.toFixed(1)}px) saturate(1.06)` : 'none';
        glass.style.setProperty('backdrop-filter', filter);
        glass.style.setProperty('-webkit-backdrop-filter', filter);
        glass.style.backgroundColor =
            glassAlpha > 0.002 ? `rgba(${readThemeBaseRgb()}, ${glassAlpha.toFixed(3)})` : 'transparent';
    }

    if (dim) {
        dim.style.backgroundColor = `rgba(0, 0, 0, ${dimAlpha.toFixed(3)})`;
    }
}

/** 写入设置并立即生效 */
export function setVeilSetting(setting: IVeilSetting): void {
    const normalized: IVeilSetting = {
        dim: clamp(setting.dim, 0, 100, DEFAULT_VEIL_SETTING.dim),
        blur: clamp(setting.blur, 0, 100, DEFAULT_VEIL_SETTING.blur),
    };
    applyVeil(normalized);
    persistVeilSetting(normalized);
}

/** 清除遮罩（切换成无主题时调用，保留用户设置） */
export function removeVeil(): void {
    document.getElementById(THEMEPACK_VEIL_NODE_ID)?.remove();
}
