/**
 * NeteaseDailyPage — 网易云每日推荐 + 历史推荐
 *
 * 路由: /netease-daily
 *
 * 今天的推荐来自网易云 weapi「每日推荐」，每天 6:00 更新。
 * 历史通过两条路取：
 *   1. 本地归档——每天拉到推荐时自动存一份，永久可回看（保留 180 天）
 *   2. 网易云接口——只能补「近 5 次」，用来补装这个功能之前的日子
 */

import { useCallback, useEffect, useMemo, useState, type MouseEvent } from 'react';
import {
    CalendarDays,
    ChevronDown,
    ChevronUp,
    Cloud,
    HardDrive,
    LogIn,
    LogOut,
    RefreshCw,
    Sparkles,
} from 'lucide-react';
import { RequestStatus } from '@common/constant';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import neteaseDaily, {
    useNeteaseDaily,
    useNeteaseDailyError,
    useNeteaseDailyLoading,
    useNeteaseHistoryDates,
    useNeteaseHistoryMessage,
    useNeteaseStatus,
} from '@infra/neteaseDaily/renderer';
import { currentDailyKey, type IHistoryDateItem } from '@infra/neteaseDaily/common/constant';
import { SongTable, type RowInteractionDetail } from '../../components/business/SongTable';
import { FavoriteButton } from '../../components/business/FavoriteButton';
import { DownloadButton } from '../../components/business/DownloadButton';
import { SongToolbar } from '../../components/ui/SongToolbar';
import { ListFooter } from '../../components/ui/ListFooter';
import { StatusPlaceholder } from '../../components/ui/StatusPlaceholder';
import { Button } from '../../components/ui/Button';
import { showToast } from '../../components/ui/Toast';
import { showContextMenu } from '../../components/ui/ContextMenu/contextMenuManager';
import './index.scss';

/** 日期条默认显示多少个，超过折叠 */
const MAX_VISIBLE_DATES = 14;

function formatTime(ts?: number): string {
    if (!ts) return '';
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** '2026-12-04' → '12月4日' */
function formatDayLabel(dateKey: string): string {
    const [, m, d] = dateKey.split('-');
    if (!m || !d) return dateKey;
    return `${Number(m)}月${Number(d)}日`;
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function weekdayOf(dateKey: string): string {
    const d = new Date(`${dateKey}T00:00:00`);
    return Number.isNaN(d.getTime()) ? '' : (WEEKDAYS[d.getDay()] ?? '');
}

function sourceText(source: IHistoryDateItem['source']): string {
    if (source === 'today') return '今天';
    if (source === 'local') return '本地归档';
    return '来自网易云';
}

export default function NeteaseDailyPage() {
    const status = useNeteaseStatus();
    const data = useNeteaseDaily();
    const loading = useNeteaseDailyLoading();
    const error = useNeteaseDailyError();
    const dates = useNeteaseHistoryDates();
    const historyMessage = useNeteaseHistoryMessage();

    const [searchValue, setSearchValue] = useState('');
    const [loggingIn, setLoggingIn] = useState(false);
    const [datesExpanded, setDatesExpanded] = useState(false);
    /** 用户点过但没成功加载的那一天：取不到时也要让他知道是哪天失败了 */
    const [pendingDay, setPendingDay] = useState<string | null>(null);

    const todayKey = currentDailyKey();
    const activeDay = data?.dayKey ?? pendingDay ?? todayKey;
    const isToday = activeDay === todayKey;

    // 首次进入：拉登录状态 + 拉推荐 + 拉可选日期
    useEffect(() => {
        void neteaseDaily.refreshStatus().catch(() => undefined as void);
        void neteaseDaily.loadDaily().catch(() => undefined as void);
        void neteaseDaily.loadHistoryDates().catch(() => undefined as void);
    }, []);

    const musicList = data?.songs ?? [];

    const visibleDates = useMemo(
        () => (datesExpanded ? dates : dates.slice(0, MAX_VISIBLE_DATES)),
        [dates, datesExpanded],
    );

    const filteredList = useMemo(() => {
        const keyword = searchValue.trim().toLowerCase();
        if (!keyword) return musicList;
        return musicList.filter(
            (item) =>
                item.title?.toLowerCase().includes(keyword) ||
                (item.artist ?? '').toLowerCase().includes(keyword) ||
                (item.album ?? '').toLowerCase().includes(keyword),
        );
    }, [musicList, searchValue]);

    const handlePlayAll = useCallback(() => {
        if (filteredList.length === 0) return;
        trackPlayer.playMusicWithReplaceQueue(filteredList);
    }, [filteredList]);

    const handleRowContextMenu = useCallback(
        ({ selectedItems }: RowInteractionDetail, e: MouseEvent) => {
            showContextMenu(
                'MusicItemMenu',
                { x: e.clientX, y: e.clientY },
                { musicItems: selectedItems as IMusic.IMusicItem[] },
            );
        },
        [],
    );

    const handleLogin = useCallback(async () => {
        setLoggingIn(true);
        try {
            const result = await neteaseDaily.login();
            if (result.success) {
                showToast(
                    result.nickname
                        ? `已登录：${result.nickname}`
                        : '登录成功，已切换到你的专属推荐',
                );
            }
        } catch {
            showToast('登录失败，请重试');
        } finally {
            setLoggingIn(false);
        }
    }, []);

    const handleLogout = useCallback(async () => {
        try {
            await neteaseDaily.logout();
            showToast('已退出登录，回到游客推荐');
        } catch {
            showToast('退出登录失败');
        }
    }, []);

    const handleRefresh = useCallback(async () => {
        try {
            await neteaseDaily.loadDaily(true);
            await neteaseDaily.loadHistoryDates().catch(() => undefined as void);
            showToast('已刷新每日推荐');
        } catch {
            showToast('刷新失败，请稍后重试');
        }
    }, []);

    /** 切换日期：今天走每日推荐，其它走历史（本地优先，缺了问网易云） */
    const handleSelectDay = useCallback(
        async (dateKey: string) => {
            if (dateKey === activeDay && data) return;
            setPendingDay(dateKey);
            try {
                await neteaseDaily.loadDay(dateKey);
                setPendingDay(null);
                setSearchValue('');
            } catch (e) {
                const message = e instanceof Error ? e.message : String(e);
                showToast(
                    message.replace(
                        /^Error invoking remote method '[^']+':\s*(Error:\s*)?/,
                        '',
                    ) || '这一天的推荐取不到了',
                );
            }
        },
        [activeDay, data],
    );

    const requestStatus =
        error && musicList.length === 0
            ? RequestStatus.Error
            : loading && musicList.length === 0
              ? RequestStatus.Pending
              : RequestStatus.Done;

    const metaText = [
        musicList.length > 0 ? `共 ${musicList.length} 首` : '',
        isToday ? '每天 6:00 更新' : `${formatDayLabel(activeDay)} ${weekdayOf(activeDay)} 的推荐`,
        !isToday && data?.source === 'local' ? '本地归档' : '',
        !isToday && data?.source === 'netease' ? '来自网易云' : '',
        data?.fetchedAt && isToday ? `上次更新 ${formatTime(data.fetchedAt)}` : '',
    ]
        .filter(Boolean)
        .join(' · ');

    return (
        <div className="p-netease-daily">
            <div className="p-netease-daily__head">
                <div>
                    <h2 className="p-netease-daily__title">网易云每日推荐</h2>
                    <p className="p-netease-daily__meta">
                        {metaText}
                        {!status.loggedIn && musicList.length > 0 && ' · 游客推荐'}
                        {status.loggedIn && status.nickname && ` · ${status.nickname}`}
                    </p>
                </div>
                <div className="p-netease-daily__actions">
                    {isToday ? (
                        <Button
                            variant="secondary"
                            size="md"
                            icon={<RefreshCw size={16} />}
                            loading={loading && musicList.length > 0}
                            onClick={handleRefresh}
                            disabled={loading}
                        >
                            换一批
                        </Button>
                    ) : (
                        <Button
                            variant="secondary"
                            size="md"
                            icon={<CalendarDays size={16} />}
                            onClick={() => void handleSelectDay(todayKey)}
                            disabled={loading}
                        >
                            回到今天
                        </Button>
                    )}
                    {status.loggedIn ? (
                        <Button
                            variant="secondary"
                            size="md"
                            icon={<LogOut size={16} />}
                            onClick={handleLogout}
                        >
                            退出登录
                        </Button>
                    ) : (
                        <Button
                            variant="primary"
                            size="md"
                            icon={<LogIn size={16} />}
                            loading={loggingIn}
                            onClick={handleLogin}
                        >
                            登录网易云
                        </Button>
                    )}
                </div>
            </div>

            {dates.length > 1 && (
                <div className="p-netease-daily__dates">
                    <div className="p-netease-daily__date-strip">
                        {visibleDates.map((item) => {
                            const active = item.date === activeDay;
                            return (
                                <button
                                    key={item.date}
                                    type="button"
                                    className={[
                                        'p-netease-daily__date-pill',
                                        active ? 'is-active' : '',
                                    ]
                                        .filter(Boolean)
                                        .join(' ')}
                                    title={`${formatDayLabel(item.date)} ${weekdayOf(item.date)} · ${sourceText(item.source)}`}
                                    onClick={() => void handleSelectDay(item.date)}
                                >
                                    <span className="p-netease-daily__date-label">
                                        {item.date === todayKey ? '今天' : formatDayLabel(item.date)}
                                    </span>
                                    <span
                                        className={`p-netease-daily__date-dot p-netease-daily__date-dot--${item.source}`}
                                    >
                                        {item.source === 'local' ? (
                                            <HardDrive size={10} />
                                        ) : item.source === 'netease' ? (
                                            <Cloud size={10} />
                                        ) : null}
                                    </span>
                                </button>
                            );
                        })}
                        {dates.length > MAX_VISIBLE_DATES && (
                            <button
                                type="button"
                                className="p-netease-daily__date-more"
                                onClick={() => setDatesExpanded((v) => !v)}
                            >
                                {datesExpanded ? (
                                    <>
                                        收起 <ChevronUp size={12} />
                                    </>
                                ) : (
                                    <>
                                        更早 {dates.length - MAX_VISIBLE_DATES} 天{' '}
                                        <ChevronDown size={12} />
                                    </>
                                )}
                            </button>
                        )}
                    </div>
                    {historyMessage && (
                        <p className="p-netease-daily__dates-hint">{historyMessage}</p>
                    )}
                </div>
            )}

            {musicList.length > 0 ? (
                <>
                    <div className="p-netease-daily__toolbar">
                        <SongToolbar
                            searchPlaceholder={isToday ? '搜索今日推荐' : '搜索当日推荐'}
                            searchValue={searchValue}
                            onSearchChange={setSearchValue}
                            onPlayAll={handlePlayAll}
                        />
                    </div>
                    <SongTable
                        data={filteredList}
                        statusColumn={(item) => (
                            <>
                                <FavoriteButton musicItem={item} size="sm" />
                                <DownloadButton musicItem={item} size="sm" />
                            </>
                        )}
                        onRowContextMenu={handleRowContextMenu}
                    />
                    <ListFooter status={RequestStatus.Done} />
                </>
            ) : (
                <StatusPlaceholder
                    status={requestStatus}
                    isEmpty={requestStatus === RequestStatus.Done}
                    errorIcon={Sparkles}
                    errorTitle={isToday ? '每日推荐获取失败' : '这一天的推荐取不到'}
                    errorDescription={error}
                    onRetry={isToday ? handleRefresh : () => void handleSelectDay(activeDay)}
                    emptyIcon={Sparkles}
                    emptyTitle={isToday ? '今天还没有推荐' : '这一天没有记录'}
                    emptyDescription={
                        isToday
                            ? '点右上角刷新试试'
                            : '网易云只保留近期 5 次，更早的需要本地已归档'
                    }
                />
            )}
        </div>
    );
}
