/**
 * neteaseDaily — Renderer 层
 *
 * 登录态管理、每日推荐数据获取、历史推荐（本地归档 + 网易云近 5 次）。
 */
import { atom, getDefaultStore } from 'jotai';
import { useAtomValue } from 'jotai/react';
import {
    CONTEXT_BRIDGE_KEY,
    currentDailyKey,
    type IHistoryDateItem,
    type IHistoryDatesResult,
    type IHistoryDetailResult,
} from './common/constant';

export interface INeteaseDailyData {
    songs: IMusic.IMusicItem[];
    dayKey: string;
    fetchedAt: number;
    loggedIn: boolean;
    /** 这一份数据来自哪：今天现拉 / 本地归档 / 网易云接口 */
    source?: 'today' | 'local' | 'netease';
}

export interface INeteaseStatus {
    loggedIn: boolean;
    nickname?: string;
}

interface IMod {
    login(): Promise<{ success: boolean; nickname?: string }>;
    getStatus(): Promise<INeteaseStatus>;
    logout(): Promise<void>;
    getDaily(force?: boolean): Promise<INeteaseDailyData>;
    getHistoryDates(): Promise<IHistoryDatesResult>;
    getHistoryDetail(date: string): Promise<IHistoryDetailResult>;
}

const mod = window[CONTEXT_BRIDGE_KEY as any] as unknown as IMod;

const store = getDefaultStore();

/** 登录状态 */
const statusAtom = atom<INeteaseStatus>({ loggedIn: false });
/** 当前展示的那一份推荐 */
const dailyAtom = atom(null as INeteaseDailyData | null);
/** 加载中 */
const loadingAtom = atom<boolean>(false);
/** 错误信息 */
const errorAtom = atom<string>('');
/** 可选日期（倒序，第一个是今天） */
const historyDatesAtom = atom<IHistoryDateItem[]>([]);
/** 网易云给的历史查看限制说明 */
const historyMessageAtom = atom<string>('');

class NeteaseDailyRenderer {
    /** 拉取登录状态 */
    async refreshStatus(): Promise<INeteaseStatus> {
        const status = await mod.getStatus();
        store.set(statusAtom, status);
        return status;
    }

    /** 打开登录窗口，成功后刷新状态并重新拉推荐 */
    async login(): Promise<{ success: boolean; nickname?: string }> {
        const result = await mod.login();
        await this.refreshStatus();
        if (result.success) {
            await this.loadDaily(true).catch(() => undefined as void);
            await this.loadHistoryDates().catch(() => undefined as void);
        }
        return result;
    }

    async logout(): Promise<void> {
        await mod.logout();
        await this.refreshStatus();
        // 退出后回落到游客推荐
        await this.loadDaily(true).catch(() => undefined as void);
        await this.loadHistoryDates().catch(() => undefined as void);
    }

    /** 拉取每日推荐（force=true 忽略当天缓存） */
    async loadDaily(force = false): Promise<INeteaseDailyData> {
        store.set(loadingAtom, true);
        store.set(errorAtom, '');
        try {
            const data = await mod.getDaily(force);
            store.set(dailyAtom, { ...data, source: 'today' });
            store.set(statusAtom, { loggedIn: data.loggedIn });
            return data;
        } catch (e) {
            store.set(errorAtom, normalizeError(e));
            throw e;
        } finally {
            store.set(loadingAtom, false);
        }
    }

    /** 拉取可选日期列表 */
    async loadHistoryDates(): Promise<IHistoryDatesResult> {
        try {
            const result = await mod.getHistoryDates();
            store.set(historyDatesAtom, result.dates ?? []);
            store.set(historyMessageAtom, result.message ?? '');
            return result;
        } catch (e) {
            // 日期列表失败不该挡住今天的推荐
            store.set(historyMessageAtom, normalizeError(e));
            return { dates: [] };
        }
    }

    /** 切换到某一天：今天走每日推荐，历史走历史接口（本地优先） */
    async loadDay(date: string): Promise<INeteaseDailyData> {
        if (date === currentDailyKey()) {
            const data = await this.loadDaily(false);
            await this.loadHistoryDates().catch(() => undefined as void);
            return data;
        }

        store.set(loadingAtom, true);
        store.set(errorAtom, '');
        try {
            const detail = await mod.getHistoryDetail(date);
            store.set(dailyAtom, { ...detail, source: detail.source });
            return detail;
        } catch (e) {
            // 切换失败时不要保留上一天的列表，否则会误以为这一天有新内容
            store.set(dailyAtom, null);
            store.set(errorAtom, normalizeError(e));
            throw e;
        } finally {
            store.set(loadingAtom, false);
            // 从网易云拉到的那一天会被写进本地归档，日期列表要跟着变
            void this.loadHistoryDates().catch(() => undefined as void);
        }
    }
}

/** IPC 抛错会带 "Error invoking remote method ...: Error: xxx"，截掉前缀 */
function normalizeError(e: unknown): string {
    const message = e instanceof Error ? e.message : String(e);
    return message.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
}

const neteaseDaily = new NeteaseDailyRenderer();

export default neteaseDaily;

// ─── Hooks ───

export function useNeteaseStatus() {
    return useAtomValue(statusAtom);
}

export function useNeteaseDaily() {
    return useAtomValue(dailyAtom);
}

export function useNeteaseDailyLoading() {
    return useAtomValue(loadingAtom);
}

export function useNeteaseDailyError() {
    return useAtomValue(errorAtom);
}

export function useNeteaseHistoryDates() {
    return useAtomValue(historyDatesAtom);
}

export function useNeteaseHistoryMessage() {
    return useAtomValue(historyMessageAtom);
}

// 调试钩子：开发服务器（http://）下暴露到 window，便于自动化验证（打包产物不暴露）
if (typeof window !== 'undefined' && typeof location !== 'undefined' && location.protocol === 'http:') {
    (window as any).__neteaseDaily = neteaseDaily;
}
