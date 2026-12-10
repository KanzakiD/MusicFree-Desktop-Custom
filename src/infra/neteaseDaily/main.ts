/**
 * neteaseDaily — 主进程层
 *
 * 职责：
 *  1. 打开网易云登录窗口（扫码/密码），登录成功后抓取 cookie 并自动关闭窗口
 *  2. 调用网易云 weapi 拉取「每日推荐」，按每天 6:00 分界缓存
 *  3. 无登录态时也能拿到游客推荐（网易云会给 30 首左右）
 */
import { app, BrowserWindow, ipcMain, session } from 'electron';
import path from 'path';
import fsp from 'fs/promises';
import crypto from 'crypto';
import axios from 'axios';
import {
    CACHE_FILE_NAME,
    HISTORY_KEEP_DAYS,
    IPC,
    LOGIN_PARTITION,
    currentDailyKey,
    type IHistoryDateItem,
    type IHistoryDatesResult,
    type IHistoryDetailResult,
} from './common/constant';
import { pickNeteasePlatform, type IInstalledPlugin } from './common/platformPicker';

const UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

// ─── weapi 加密（网易云 web 端标准算法） ───

const IV = '0102030405060708';
const PRESET_KEY = '0CoJUm6Qyw8W8jud';
const PUB_KEY = '010001';
const MODULUS =
    '00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7';

function aesEncrypt(text: string, key: string): string {
    const cipher = crypto.createCipheriv('aes-128-cbc', Buffer.from(key), Buffer.from(IV));
    return Buffer.concat([cipher.update(Buffer.from(text)), cipher.final()]).toString('base64');
}

function rsaEncrypt(text: string): string {
    const reversed = Buffer.from(text.split('').reverse().join(''), 'utf8');
    const m = BigInt('0x' + Buffer.from(reversed).toString('hex'));
    const e = BigInt('0x' + PUB_KEY);
    const n = BigInt('0x' + MODULUS);
    return (m ** e % n).toString(16).padStart(256, '0');
}

function weapiEncrypt(payload: Record<string, unknown>) {
    const secretKey = crypto.randomBytes(8).toString('hex').slice(0, 16);
    const text = JSON.stringify(payload);
    const params = aesEncrypt(aesEncrypt(text, PRESET_KEY), secretKey);
    return { params, encSecKey: rsaEncrypt(secretKey) };
}

// ─── 类型 ───

interface INeteaseRawSong {
    id: number | string;
    name: string;
    ar?: { name: string }[];
    al?: { name?: string; picUrl?: string };
    dt?: number;
    fee?: number;
}

interface ICacheFile {
    cookie?: string;
    cookieAt?: number;
    nickname?: string;
    daily?: {
        dayKey: string;
        fetchedAt: number;
        songs: IMusic.IMusicItem[];
    };
    /**
     * 本地归档：按日期保存每一天的推荐快照。
     * 网易云只允许非黑胶用户回看近 5 次历史，且窗口每天滚动，
     * 所以本地必须自己存一份，否则那一天的推荐过期就永久没了。
     */
    history?: IDailySnapshot[];
}

/** 缓存文件结构 */
interface IDailySnapshot {
    dayKey: string;
    fetchedAt: number;
    songs: IMusic.IMusicItem[];
}

/** 登录窗口探测 cookie 的间隔 */
const LOGIN_POLL_INTERVAL = 800;
/** 登录窗口最长等待 */
const LOGIN_TIMEOUT = 5 * 60 * 1000;

class NeteaseDaily {
    private cachePath = '';
    private cache: ICacheFile = {};
    private isSetup = false;
    private loginWindow: BrowserWindow | null = null;
    private loginPromise: Promise<{ success: boolean; nickname?: string }> | null = null;
    /** 网易云历史日期列表的短期缓存 */
    private remoteDatesCache: { at: number; value: { dates: string[]; message?: string } } | null =
        null;

    // ─── 初始化 ───

    setup() {
        if (this.isSetup) return;
        this.cachePath = path.resolve(app.getPath('userData'), CACHE_FILE_NAME);
        void this.loadCache();
        this.registerIpc();
        this.isSetup = true;
    }

    private async loadCache() {
        try {
            const raw = await fsp.readFile(this.cachePath, 'utf-8');
            this.cache = JSON.parse(raw) as ICacheFile;
        } catch {
            this.cache = {};
        }
        // 上限调小过（180 → 5），老文件里可能还留着多余的天数，启动时就裁掉
        const history = this.cache.history;
        if (Array.isArray(history) && history.length > HISTORY_KEEP_DAYS) {
            this.cache.history = history
                .slice()
                .sort((a, b) => a.dayKey.localeCompare(b.dayKey))
                .slice(history.length - HISTORY_KEEP_DAYS);
            void this.saveCache();
        }
    }

    private async saveCache() {
        try {
            await fsp.writeFile(this.cachePath, JSON.stringify(this.cache), 'utf-8');
        } catch {
            // 缓存写入失败不影响主流程
        }
    }

    private registerIpc() {
        ipcMain.handle(IPC.LOGIN, async () => this.login());
        ipcMain.handle(IPC.GET_STATUS, async () => this.getStatus());
        ipcMain.handle(IPC.LOGOUT, async () => this.logout());
        ipcMain.handle(IPC.GET_DAILY, async (_evt, force?: boolean) => this.getDaily(!!force));
        ipcMain.handle(IPC.GET_HISTORY_DATES, async () => this.getHistoryDates());
        ipcMain.handle(IPC.GET_HISTORY_DETAIL, async (_evt, date: string) =>
            this.getHistoryDetail(date),
        );
    }

    // ─── 登录 ───

    /**
     * 打开登录窗口，用户扫码或账号密码登录。
     * 一旦检测到 MUSIC_U cookie 就立刻保存并关闭窗口。
     */
    async login(): Promise<{ success: boolean; nickname?: string }> {
        if (this.loginWindow && !this.loginWindow.isDestroyed()) {
            this.loginWindow.focus();
            return this.loginPromise ?? { success: false };
        }

        const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
        const partitionSession = session.fromPartition(LOGIN_PARTITION);

        const win = new BrowserWindow({
            // 网易云登录页按桌面宽度布局，窗口给小了右侧会被裁掉
            width: 900,
            height: 760,
            parent: parent && !parent.isDestroyed() ? parent : undefined,
            modal: false,
            show: false,
            autoHideMenuBar: true,
            title: '登录网易云音乐',
            backgroundColor: '#ffffff',
            webPreferences: {
                partition: LOGIN_PARTITION,
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
            },
        });
        this.loginWindow = win;

        win.webContents.setUserAgent(UA);
        win.once('ready-to-show', () => win.show());
        win.on('closed', () => {
            this.loginWindow = null;
        });

        this.loginPromise = new Promise((resolve) => {
            let settled = false;
            let timer: ReturnType<typeof setInterval> | null = null;
            let timeout: ReturnType<typeof setTimeout> | null = null;

            const finish = async (result: { success: boolean; nickname?: string }) => {
                if (settled) return;
                settled = true;
                if (timer) clearInterval(timer);
                if (timeout) clearTimeout(timeout);
                this.loginPromise = null;
                if (!win.isDestroyed()) win.close();
                resolve(result);
            };

            // 用户手动关窗视为取消
            win.once('closed', () => {
                if (!settled) {
                    settled = true;
                    if (timer) clearInterval(timer);
                    if (timeout) clearTimeout(timeout);
                    this.loginPromise = null;
                    resolve({ success: false });
                }
            });

            timer = setInterval(async () => {
                if (win.isDestroyed()) return;
                try {
                    const cookies = await partitionSession.cookies.get({
                        domain: '.music.163.com',
                    });
                    const musicU = cookies.find((c) => c.name === 'MUSIC_U');
                    if (!musicU || !musicU.value) return;

                    const csrf = cookies.find((c) => c.name === '__csrf');
                    const cookieStr = [
                        `MUSIC_U=${musicU.value}`,
                        `__csrf=${csrf?.value ?? ''}`,
                        'os=pc',
                        'appver=2.9.7',
                    ].join('; ');

                    this.cache.cookie = cookieStr;
                    this.cache.cookieAt = Date.now();
                    // 登录后推荐会变，清掉旧缓存
                    this.cache.daily = undefined;
                    this.cache.nickname = undefined;
                    const nickname = await this.fetchNickname(cookieStr).catch(() => undefined as string | undefined);
                    this.cache.nickname = nickname;
                    await this.saveCache();

                    void finish({ success: true, nickname });
                } catch {
                    // 读取 cookie 失败时继续轮询
                }
            }, LOGIN_POLL_INTERVAL);

            timeout = setTimeout(() => {
                void finish({ success: false });
            }, LOGIN_TIMEOUT);

            void win.loadURL('https://music.163.com/login?targetUrl=https%3A%2F%2Fmusic.163.com%2F');
        });

        return this.loginPromise;
    }

    async logout(): Promise<void> {
        this.cache.cookie = undefined;
        this.cache.cookieAt = undefined;
        this.cache.nickname = undefined;
        this.cache.daily = undefined;
        await this.saveCache();
        try {
            const s = session.fromPartition(LOGIN_PARTITION);
            await s.clearStorageData({ storages: ['cookies'] });
        } catch {
            // 忽略清理失败
        }
    }

    async getStatus(): Promise<{ loggedIn: boolean; nickname?: string }> {
        return { loggedIn: !!this.cache.cookie, nickname: this.cache.nickname };
    }

    private async fetchNickname(cookie: string): Promise<string | undefined> {
        const data = await this.request('/weapi/w/nuser/account/get', { csrf_token: '' }, cookie);
        return (data as any)?.profile?.nickname;
    }

    // ─── 每日推荐 ───

    async getDaily(force = false): Promise<{
        songs: IMusic.IMusicItem[];
        dayKey: string;
        fetchedAt: number;
        loggedIn: boolean;
    }> {
        const dayKey = currentDailyKey();
        const cached = this.cache.daily;
        if (!force && cached && cached.dayKey === dayKey && cached.songs?.length) {
            // 平台可能因为插件装卸变化（netease ↔ Z·网易云），对不上就重新拉
            const platform = await this.resolvePlatform();
            if (cached.songs[0]?.platform === platform) {
                // 老版本缓存没有归档过：顺手补进本地历史，不然这一天会缺
                if (!this.cache.history?.some((h) => h.dayKey === cached.dayKey)) {
                    this.archive({
                        dayKey: cached.dayKey,
                        fetchedAt: cached.fetchedAt,
                        songs: cached.songs,
                    });
                    await this.saveCache();
                }
                return {
                    songs: cached.songs,
                    dayKey,
                    fetchedAt: cached.fetchedAt,
                    loggedIn: !!this.cache.cookie,
                };
            }
        }

        const raw = await this.request(
            '/weapi/v3/discovery/recommend/songs',
            { csrf_token: '' },
            this.cache.cookie,
        );
        const code = (raw as any)?.code;
        if (code !== 200) {
            throw new Error(
                code === 301
                    ? '网易云需要登录后才能获取每日推荐'
                    : `网易云接口返回异常（code=${code}）`,
            );
        }

        const rawSongs: INeteaseRawSong[] = (raw as any)?.data?.dailySongs ?? [];
        const platform = await this.resolvePlatform();
        const songs = rawSongs.map((s) => this.toMusicItem(s, platform));

        this.cache.daily = { dayKey, fetchedAt: Date.now(), songs };
        // 每次真正拉到新的一天，就同步进本地归档（历史回看靠它）
        this.archive({ dayKey, fetchedAt: this.cache.daily.fetchedAt, songs });
        await this.saveCache();

        return {
            songs,
            dayKey,
            fetchedAt: this.cache.daily.fetchedAt,
            loggedIn: !!this.cache.cookie,
        };
    }

    // ─── 历史推荐 ───

    /**
     * 历史可用日期列表 = 本地归档 ∪ 网易云近 5 次。
     * 本地归档是主体（能一直往前存），网易云那份用来补「装这个功能之前」的日子。
     */
    async getHistoryDates(): Promise<IHistoryDatesResult> {
        const localKeys = new Set((this.cache.history ?? []).map((h) => h.dayKey));

        const remote = await this.fetchRemoteHistoryDates();
        const remoteDates = remote.dates;
        const message = remote.message;

        const today = currentDailyKey();
        const map = new Map<string, IHistoryDateItem['source']>();
        for (const date of remoteDates) {
            if (typeof date !== 'string') continue;
            map.set(date.slice(0, 10), localKeys.has(date.slice(0, 10)) ? 'local' : 'netease');
        }
        for (const date of localKeys) {
            if (!map.has(date)) map.set(date, 'local');
        }
        // 今天永远在列表里（哪怕是刚装还没拉到）
        map.set(today, map.get(today) ?? 'today');

        const dates: IHistoryDateItem[] = [...map.entries()]
            .map(([date, source]) => ({ date, source }))
            .sort((a, b) => b.date.localeCompare(a.date));

        return { dates, message };
    }

    /**
     * 网易云的「近 5 次历史日推」日期列表。
     * 结果 5 分钟内复用，避免每次翻页都打一次接口。
     */
    private async fetchRemoteHistoryDates(): Promise<{ dates: string[]; message?: string }> {
        if (this.remoteDatesCache && Date.now() - this.remoteDatesCache.at < 5 * 60 * 1000) {
            return this.remoteDatesCache.value;
        }
        let value: { dates: string[]; message?: string } = { dates: [] };
        try {
            const raw = await this.request(
                '/weapi/discovery/recommend/songs/history/recent',
                {},
                this.cache.cookie,
            );
            if ((raw as any)?.code === 200) {
                const data = (raw as any)?.data ?? {};
                value = {
                    dates: Array.isArray(data.dates) ? data.dates : [],
                    message: data.description ?? data.noHistoryMessage ?? undefined,
                };
            }
        } catch {
            // 网络 / 登录态问题不影响本地归档的浏览
        }
        this.remoteDatesCache = { at: Date.now(), value };
        return value;
    }

    /** 取某一天的历史推荐：先本地归档，没有再问网易云（拿到后顺手归档） */
    async getHistoryDetail(date: string): Promise<IHistoryDetailResult> {
        const dayKey = String(date ?? '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) {
            throw new Error('日期格式不正确');
        }
        if (dayKey > currentDailyKey()) {
            // 未来日期没有推荐，别去问接口（问也只会拿到怪数据）
            throw new Error('这一天还没到，没有推荐');
        }

        const hit = (this.cache.history ?? []).find((h) => h.dayKey === dayKey);
        if (hit?.songs?.length) {
            return {
                songs: hit.songs,
                dayKey,
                fetchedAt: hit.fetchedAt,
                source: 'local',
                loggedIn: !!this.cache.cookie,
            };
        }

        const raw = await this.request(
            '/weapi/discovery/recommend/songs/history/detail',
            { date: dayKey },
            this.cache.cookie,
        );
        const data = (raw as any)?.data ?? {};
        const rawSongs = (data.songs ?? []) as INeteaseRawSong[];

        if (!rawSongs.length) {
            // 超过「近 5 次」的窗口时，网易云就是返回空数组 + 这句提示
            throw new Error(
                data.noHistoryMessage || '这一天没有可用的推荐记录（网易云只保留近期 5 次）',
            );
        }

        const platform = await this.resolvePlatform();
        const songs = rawSongs.map((s) => this.toMusicItem(s, platform));
        const snapshot: IDailySnapshot = { dayKey, fetchedAt: Date.now(), songs };
        this.archive(snapshot);
        await this.saveCache();

        return {
            songs,
            dayKey,
            fetchedAt: snapshot.fetchedAt,
            source: 'netease',
            loggedIn: !!this.cache.cookie,
        };
    }

    /** 写入本地归档：同一天覆盖，按日期排序，只留最近 HISTORY_KEEP_DAYS 天 */
    private archive(snapshot: IDailySnapshot) {
        const list = (this.cache.history ?? []).filter((h) => h.dayKey !== snapshot.dayKey);
        list.push(snapshot);
        list.sort((a, b) => a.dayKey.localeCompare(b.dayKey));
        this.cache.history =
            list.length > HISTORY_KEEP_DAYS ? list.slice(list.length - HISTORY_KEEP_DAYS) : list;
    }

    /**
     * 每日推荐的歌曲要落到一个已安装的网易云插件上才能播放。
     * 优先官方 netease 插件，其次用户自装的 Z·网易云。
     */
    /**
     * 挑一个能播网易云单曲的插件。
     *
     * 以前只硬匹配 `Z·网易云` / `netease` 两个名字，但社区插件的 platform
     * 五花八门（`网易云音乐`、`网易云`……），还有混淆过的插件。
     * 现在按可靠度打分：用户指定的两个优先，其次名字里带网易云特征的，
     * 并排除「网易云电台」这类播不了单曲的插件。
     */
    private async resolvePlatform(): Promise<string> {
        try {
            const raw = await fsp.readFile(
                path.resolve(app.getPath('userData'), '.plugin-cache.json'),
                'utf-8',
            );
            const plugins = (JSON.parse(raw)?.plugins ?? []) as IInstalledPlugin[];
            return pickNeteasePlatform(plugins);
        } catch {
            // 读不到插件缓存就用默认平台名
            return 'netease';
        }
    }

    private toMusicItem(song: INeteaseRawSong, platform: string): IMusic.IMusicItem {
        return {
            id: String(song.id),
            platform,
            title: song.name ?? '未知歌曲',
            artist: (song.ar ?? []).map((a) => a.name).join('/') || '未知歌手',
            album: song.al?.name ?? '',
            artwork: song.al?.picUrl ?? '',
            duration: Math.floor((song.dt ?? 0) / 1000),
            // 保留原始 id，避免宿主改写后丢字段
            _songId: String(song.id),
        } as IMusic.IMusicItem;
    }

    private async request(
        pathname: string,
        payload: Record<string, unknown>,
        cookie?: string,
    ): Promise<unknown> {
        const { params, encSecKey } = weapiEncrypt(payload);
        const body = new URLSearchParams({ params, encSecKey }).toString();
        const res = await axios.post(`https://music.163.com${pathname}?csrf_token=`, body, {
            timeout: 15000,
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                Referer: 'https://music.163.com/',
                'User-Agent': UA,
                Cookie: cookie || 'os=pc; appver=2.9.7',
            },
            // weapi 有登录态时才需要，这里统一带上
            validateStatus: () => true,
        });
        return res.data;
    }
}

const neteaseDaily = new NeteaseDaily();
export default neteaseDaily;
