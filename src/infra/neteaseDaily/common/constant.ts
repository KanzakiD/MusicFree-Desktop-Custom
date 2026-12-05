/**
 * neteaseDaily — 常量与 IPC 定义
 */

export const CONTEXT_BRIDGE_KEY = '@infra/netease-daily';

/** 登录窗口使用的独立 session 分区（cookie 与主窗口隔离） */
export const LOGIN_PARTITION = 'persist:netease-login';

/** 每日推荐在每天早上 6:00 更新 */
export const REFRESH_HOUR = 6;

/** 本地缓存文件名 */
export const CACHE_FILE_NAME = 'netease-daily.json';

export const IPC = {
    /** 打开登录窗口，扫码/密码登录 */
    LOGIN: '@infra/netease-daily/login',
    /** 登录状态（是否已登录 + 昵称） */
    GET_STATUS: '@infra/netease-daily/get-status',
    /** 退出登录（清除 cookie 与缓存） */
    LOGOUT: '@infra/netease-daily/logout',
    /** 获取每日推荐 */
    GET_DAILY: '@infra/netease-daily/get-daily',
    /** 历史推荐可用日期列表（本地归档 + 网易云近 5 次） */
    GET_HISTORY_DATES: '@infra/netease-daily/get-history-dates',
    /** 某一天的历史推荐详情 */
    GET_HISTORY_DETAIL: '@infra/netease-daily/get-history-detail',
} as const;

/**
 * 本地归档保留天数。
 * 主人只要近 5 天，多了不存：文件常驻几十 KB，也不会在列表里堆一堆日期。
 * 这个数和网易云非黑胶的「近 5 次」窗口一致，所以本地其实只是把窗口内的数据落盘，
 * 好处是不用每次都问接口、断网也能翻。
 */
export const HISTORY_KEEP_DAYS = 5;

// ─── 历史推荐的数据结构（main / preload / renderer 共用） ───

/** 历史列表项：source 表示这一天从哪来的 */
export interface IHistoryDateItem {
    date: string;
    source: 'today' | 'local' | 'netease';
}

export interface IHistoryDatesResult {
    dates: IHistoryDateItem[];
    /** 网易云给的限制说明（例如「您已尊享查看60天内近5次历史日推的特权」） */
    message?: string;
}

export interface IHistoryDetailResult {
    songs: IMusic.IMusicItem[];
    dayKey: string;
    fetchedAt: number;
    source: 'local' | 'netease';
    loggedIn: boolean;
}

/**
 * 当前「每日推荐」的内容日期：以每天 6:00 为界。
 * 凌晨 5:59 拿到的仍是前一天 6:00 之后生成的那一份，所以用 now-6h 的日期。
 */
export function currentDailyKey(now: number = Date.now()): string {
    const d = new Date(now - REFRESH_HOUR * 60 * 60 * 1000);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}

/** 下一次刷新的时间戳（下一个 6:00） */
export function nextRefreshTime(now: number = Date.now()): number {
    const d = new Date(now);
    const next = new Date(d.getFullYear(), d.getMonth(), d.getDate(), REFRESH_HOUR, 0, 0, 0);
    if (next.getTime() <= now) {
        next.setDate(next.getDate() + 1);
    }
    return next.getTime();
}
