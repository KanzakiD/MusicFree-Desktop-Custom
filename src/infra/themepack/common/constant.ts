/** localStorage 缓存 key */
export const THEMEPACK_STORAGE_KEY = 'themepack-cache';

/** 注入到 <head> 的 <style> 节点 ID */
export const THEMEPACK_STYLE_NODE_ID = 'themepack-style';

/** BlurHash 占位层的 DOM 节点 ID */
export const THEMEPACK_BLURHASH_NODE_ID = 'themepack-blurhash';

/** 背景 iframe 的 DOM 节点 ID */
export const THEMEPACK_IFRAME_NODE_ID = 'themepack-iframe';

/** 背景遮罩容器 DOM 节点 ID（压暗 + 毛玻璃） */
export const THEMEPACK_VEIL_NODE_ID = 'themepack-veil';

/** 背景遮罩 — 毛玻璃层 */
export const THEMEPACK_VEIL_GLASS_NODE_ID = 'themepack-veil-glass';

/** 背景遮罩 — 压暗层 */
export const THEMEPACK_VEIL_DIM_NODE_ID = 'themepack-veil-dim';

/** 背景遮罩设置的 localStorage key */
export const THEMEPACK_VEIL_STORAGE_KEY = 'themepack-veil';

/** 背景遮罩默认值：不压暗、无毛玻璃（保持原样） */
export const DEFAULT_VEIL_SETTING = { dim: 100, blur: 0 } as const;

/** 主题包安装目录名（位于 userData 下） */
export const THEMEPACK_DIR_NAME = 'musicfree-themepacks';

/** 内置主题包目录名（位于 res 下） */
export const BUILTIN_THEME_DIR_NAME = 'builtin-themes';

/** IPC 通道 */
export const IPC = {
    THEME_SWITCHED: '@infra/themepack/theme-switched',
} as const;

/** contextBridge key */
export const CONTEXT_BRIDGE_KEY = '@infra/themepack';
