/**
 * neteaseDaily — Preload 层
 *
 * 暴露登录窗口控制与每日推荐获取接口。
 */
import { contextBridge, ipcRenderer } from 'electron';
import {
    CONTEXT_BRIDGE_KEY,
    IPC,
    type IHistoryDatesResult,
    type IHistoryDetailResult,
} from './common/constant';

const mod = {
    /** 打开登录窗口；用户扫码/密码登录成功后窗口自动关闭 */
    login: (): Promise<{ success: boolean; nickname?: string }> => ipcRenderer.invoke(IPC.LOGIN),
    /** 是否已登录 */
    getStatus: (): Promise<{ loggedIn: boolean; nickname?: string }> =>
        ipcRenderer.invoke(IPC.GET_STATUS),
    /** 退出登录（清 cookie 与缓存） */
    logout: (): Promise<void> => ipcRenderer.invoke(IPC.LOGOUT),
    /** 获取每日推荐；force=true 强制重新拉取 */
    getDaily: (
        force?: boolean,
    ): Promise<{
        songs: IMusic.IMusicItem[];
        dayKey: string;
        fetchedAt: number;
        loggedIn: boolean;
    }> => ipcRenderer.invoke(IPC.GET_DAILY, force),
    /** 历史推荐可用日期（本地归档 + 网易云近 5 次） */
    getHistoryDates: (): Promise<IHistoryDatesResult> =>
        ipcRenderer.invoke(IPC.GET_HISTORY_DATES),
    /** 某一天的历史推荐详情 */
    getHistoryDetail: (date: string): Promise<IHistoryDetailResult> =>
        ipcRenderer.invoke(IPC.GET_HISTORY_DETAIL, date),
};

contextBridge.exposeInMainWorld(CONTEXT_BRIDGE_KEY, mod);
