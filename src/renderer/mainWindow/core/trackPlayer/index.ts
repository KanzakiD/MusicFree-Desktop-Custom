/**
 * TrackPlayer — 编排层（单例，唯一对外 API）
 *
 * 协调 AudioController、PlayQueue、LyricManager 三大子模块，
 * 通过 jotai atoms 驱动 UI，通过 AppSync 同步状态到辅助窗口和主进程。
 */
import type { IMusicItemSlim } from '@appTypes/infra/playlist';
import { PlayerState, RepeatMode, QUALITY_KEYS } from '@common/constant';
import { compositeKey, isSameMedia } from '@common/mediaKey';
import musicItemToSlim from '@common/musicItemToSlim';
import delay from '@common/delay';
import throttle from '@common/throttle';
import playlistManager from '@infra/playlist/renderer';
import pluginManager from '@infra/pluginManager/renderer';
import appConfig from '@infra/appConfig/renderer';
import downloadManager from '@infra/downloadManager/renderer';
import fsUtil from '@infra/fsUtil/renderer';
import { addToRecentlyPlayed } from '../recentlyPlayed';
import {
    findPlayableReplacement,
    isVipOrTrial,
    TRIAL_DURATION_MAX,
} from '../changeSource';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import appSync from '@infra/appSync/renderer/main';
import { syncKV } from '@renderer/common/kvStore';
import { REPEAT_MODE_MAP } from '@renderer/common/repeatModeMap';
import { type IAudioController, createAudioController } from './audioController';
import PlayQueue from './playQueue';
import LyricManager from './lyricManager';
import { recordLineage } from './sourceLineage';
import { setupLyricClock } from './lyricClock';
import type { ICurrentLyric, IPlayOptions, IResolveSourceOptions } from './types';
import { isHigherQuality, resolveSourcePreferLocal } from './resolveSourcePreferLocal';
import {
    store,
    currentMusicAtom,
    playerStateAtom,
    repeatModeAtom,
    progressAtom,
    volumeAtom,
    speedAtom,
    qualityAtom,
    currentLyricAtom,
} from './store';

// ─── AppSync 桥接 ───

/** 当前句之后的一句；尚未到第一句时返回第一句（背景人声行不算） */
function getNextLrc(lyric: ICurrentLyric | null) {
    return lyric?.parser?.getNextItem(lyric.currentLrc) ?? null;
}

/**
 * 订阅 store → appSync 桥接。
 * 注意：这些 subscriptions 故意不清理——主窗口生命周期 === 应用生命周期，
 * store.sub 返回的 unsub 函数不需要调用。
 */
function setupAppSyncBridge(): void {
    // 计算当前歌曲是否已收藏
    const getIsFavorite = () => {
        const music = store.get(currentMusicAtom);
        return music ? playlistManager.isFavoriteMusic(music) : false;
    };

    store.sub(currentMusicAtom, () => {
        appSync.syncAppState({
            musicItem: store.get(currentMusicAtom),
            isFavorite: getIsFavorite(),
        });
    });
    store.sub(playerStateAtom, () => {
        appSync.syncAppState({ playerState: store.get(playerStateAtom) });
    });
    store.sub(repeatModeAtom, () => {
        appSync.syncAppState({ repeatMode: store.get(repeatModeAtom) });
    });
    store.sub(currentLyricAtom, () => {
        const lyric = store.get(currentLyricAtom);
        appSync.syncAppState({
            currentLrc: lyric?.currentLrc ?? null,
            nextLrc: getNextLrc(lyric),
        });
    });

    // 收藏状态变化时同步
    playlistManager.subscribeFavoriteChange(() => {
        appSync.syncAppState({ isFavorite: getIsFavorite() });
    });

    // 进度同步节流 1s——辅助窗口不需要实时精度
    const throttledProgressSync = throttle(
        (progress: { currentTime: number; duration: number }) => {
            appSync.syncAppState({ progress });
        },
        1000,
    );
    store.sub(progressAtom, () => {
        throttledProgressSync(store.get(progressAtom));
    });

    // 获取当前完整状态快照
    const getCurrentState = () => ({
        musicItem: store.get(currentMusicAtom),
        playerState: store.get(playerStateAtom),
        repeatMode: store.get(repeatModeAtom),
        progress: store.get(progressAtom),
        currentLrc: store.get(currentLyricAtom)?.currentLrc ?? null,
        nextLrc: getNextLrc(store.get(currentLyricAtom)),
        isFavorite: getIsFavorite(),
    });

    // 初始同步：store.sub 仅监听后续变化，此处补推一次当前状态
    appSync.syncAppState(getCurrentState());

    // 辅助窗口新订阅时，从 store（唯一 source of truth）定向推送
    appSync.onSubscribe((windowType) => {
        appSync.syncAppStateTo(windowType, getCurrentState());
    });
}

// ─── TrackPlayer ───

class TrackPlayer {
    private audioController!: IAudioController;
    private playQueue!: PlayQueue;
    private lyricManager!: LyricManager;

    // 进度持久化节流
    private lastProgressWriteTime = 0;
    private readonly PROGRESS_WRITE_INTERVAL = 10_000; // 10s

    /** 每次开始加载歌曲或清空播放时自增；异步结果（含失败）只在序号未变时生效 */
    private loadSeq = 0;
    /** 进行中的 playIndex 加载序号，0 表示没有 */
    private loadingSeq = 0;
    /** 每次切换音质自增；只有最后一次选择生效 */
    private qualitySeq = 0;

    // 连续播放错误计数
    private consecutiveErrors = 0;
    private readonly MAX_CONSECUTIVE_ERRORS = 3;

    // 流截断续播：区分「真播完」与「流被截断」，截断时从断点续播
    private truncationRetries = 0;
    private lastTruncationTime = 0;
    /** 判定截断的容差（秒）：currentTime 距 duration 超过此值视为异常截断 */
    private readonly TRUNCATION_TOLERANCE = 2;
    /** 同一断点反复截断的最大续播次数，超过则放弃续播交给错误处理 */
    private readonly MAX_TRUNCATION_RETRIES = 3;

    // ─── 自动换源状态 ───
    /** 每首歌的换源尝试次数（key = platform|id） */
    private autoChangeAttempts = new Map<string, number>();
    private readonly MAX_AUTO_CHANGE_ATTEMPTS = 6;
    /** 每首歌上次尝试换源的时间戳，用于冷却（插件可能尚未就绪） */
    private autoChangeLastAt = new Map<string, number>();
    private readonly AUTO_CHANGE_COOLDOWN = 6000;
    /** 每首歌已经试过并失败/仍是试听的候选源 */
    private autoChangeTried = new Map<string, Set<string>>();
    /** 正在换源：同一时刻只允许一个换源流程 */
    private autoChanging = false;
    /**
     * 冷却期内的延迟重试计时器。
     * 冷却期直接 return false 会被上层当成「播放失败」，连续 3 次就把播放器按暂停，
     * 表现为「换源卡住、直接暂停、时长变 --:--」。
     */
    private autoChangeRetryTimer: ReturnType<typeof setTimeout> | null = null;
    /**
     * 当前曲目的完整数据（插件返回的原始对象）。
     * 队列里存的是 slim（只有 7 个展示字段），VIP 的 fee / privilege 会被丢掉，
     * 试听检测与换源搜索都依赖完整数据，所以这里单独留一份。
     */
    private currentFullItem: IMusic.IMusicItem | null = null;

    // ─── 启动恢复 ───

    async setup(): Promise<void> {
        // 1. 创建子模块
        this.audioController = createAudioController('web-audio');
        this.playQueue = new PlayQueue();
        this.lyricManager = new LyricManager();

        // 2. 恢复持久化状态（localStorage 同步读取，首帧可用）
        const volume = syncKV.get('player.volume') ?? 1;
        const speed = syncKV.get('player.speed') ?? 1;
        const repeatMode = syncKV.get('player.repeatMode') ?? RepeatMode.Queue;
        const savedMusic = syncKV.get('player.currentMusic');
        const savedProgress = syncKV.get('player.currentProgress') ?? 0;
        const defaultQuality = this.getDefaultQuality();

        store.set(volumeAtom, volume);
        store.set(speedAtom, speed);
        store.set(repeatModeAtom, repeatMode);
        store.set(qualityAtom, defaultQuality);

        this.audioController.setVolume(volume);
        this.audioController.setSpeed(speed);

        // 3. 恢复播放队列（异步 IPC）
        await this.playQueue.setup();

        // 3.5 恢复 Shuffle 状态（纯内存导航，需在 setup 后重建）
        if (repeatMode === RepeatMode.Shuffle) {
            this.playQueue.enterShuffle();
        }

        // 4. 恢复当前歌曲
        if (savedMusic) {
            store.set(currentMusicAtom, musicItemToSlim(savedMusic));
            this.audioController.setMetadata(savedMusic);

            // 获取完整数据并加载音源（不自动播放）
            const fullItem = await playlistManager.getRawMusicItem(
                savedMusic.platform,
                savedMusic.id,
            );
            const musicItem = fullItem ?? savedMusic;

            try {
                // 优先使用已下载的本地文件，否则调用插件获取
                const result = await this.resolveSource(musicItem, defaultQuality);

                if (result?.url && this.isCurrentMusic(savedMusic)) {
                    this.audioController.setTrackSource(result, musicItem);
                    this.audioController.seekTo(savedProgress);
                    store.set(qualityAtom, result.quality!);
                }
            } catch {
                // 恢复失败不阻塞启动
            }

            // 加载歌词
            this.lyricManager.fetchLyric(musicItem);
        }

        // 5. 绑定事件
        this.bindAudioEvents();
        this.bindAppSyncCommands();
        setupAppSyncBridge();
        setupLyricClock(this.audioController, this.lyricManager);
        this.bindMediaSession();

        // 6. beforeunload 兜底
        window.addEventListener('beforeunload', () => {
            syncKV.set('player.currentProgress', store.get(progressAtom).currentTime);
        });

        // 7. 恢复音频输出设备
        const device = appConfig.getConfigByKey('playMusic.audioOutputDevice');
        if (device?.deviceId) {
            this.audioController.setSinkId(device.deviceId).catch(() => {});
        }

        // 8. 监听配置变化
        appConfig.onConfigUpdated((patch) => {
            if ('playMusic.audioOutputDevice' in patch) {
                this.audioController
                    .setSinkId(patch['playMusic.audioOutputDevice']?.deviceId ?? '')
                    .catch(() => {});
            }
        });

        // 9. 监听音频输出设备断开
        navigator.mediaDevices.addEventListener('devicechange', async () => {
            try {
                const savedDevice = appConfig.getConfigByKey('playMusic.audioOutputDevice');
                if (!savedDevice?.deviceId || savedDevice.deviceId === 'default') return;

                await delay(100);
                const devices = await navigator.mediaDevices.enumerateDevices();
                const stillExists = devices.some(
                    (d) => d.kind === 'audiooutput' && d.deviceId === savedDevice.deviceId,
                );

                if (!stillExists) {
                    this.audioController.setSinkId('').catch(() => {});

                    const behavior =
                        appConfig.getConfigByKey('playMusic.whenDeviceRemoved') ?? 'play';
                    if (behavior === 'pause') {
                        this.pause();
                    }
                }
            } catch {
                /* enumerateDevices 失败时静默忽略 */
            }
        });
    }

    // ─── 播放控制 ───

    /** 播放指定位置 */
    async playIndex(
        index: number,
        options: IPlayOptions = { restartOnSameMedia: true },
    ): Promise<void> {
        if (this.playQueue.isEmpty) return;

        const queue = this.playQueue.queue;
        index = ((index % queue.length) + queue.length) % queue.length;

        const targetSlim = queue[index];

        // 相同歌曲且音源可用（或正在加载）时原地重播；无音源或音源已失效时走下方重新加载
        if (
            this.playQueue.getCurrentIndex() === index &&
            this.isCurrentMusic(targetSlim) &&
            (this.audioController.hasSource || this.loadingSeq !== 0)
        ) {
            if (options.restartOnSameMedia) this.audioController.seekTo(0);
            this.audioController.play();
            return;
        }

        // 切歌
        this.playQueue.setCurrentIndex(index);
        this.setCurrentMusic(targetSlim);
        this.currentFullItem = null;
        // 用户主动切到这首歌 = 给自动换源一次新的机会
        // （候选黑名单保留，避免反复试同一个坏源）
        this.autoChangeAttempts.delete(compositeKey(targetSlim.platform, String(targetSlim.id)));

        store.set(playerStateAtom, PlayerState.Buffering);
        this.audioController.prepareTrack();
        this.resetProgress();

        const seq = ++this.loadSeq;
        this.loadingSeq = seq;
        try {
            // 从 SQLite 获取完整数据（一首，一次 IPC）
            const fullItem = await playlistManager.getRawMusicItem(
                targetSlim.platform,
                targetSlim.id,
            );
            const knownItem =
                options.musicItem && isSameMedia(options.musicItem, targetSlim)
                    ? options.musicItem
                    : null;
            const musicItem: IMusic.IMusicItem =
                fullItem ?? knownItem ?? (targetSlim as IMusic.IMusicItem);
            // 完整数据留一份给试听检测 / 换源（slim 会丢掉 fee、privilege）
            if (seq === this.loadSeq) this.currentFullItem = musicItem;

            // 获取音源：优先使用已下载的本地文件
            const quality = this.getDefaultQuality();
            const result = await this.resolveSource(musicItem, quality);

            if (seq !== this.loadSeq) return; // 已切歌或重新加载
            if (!result?.url) throw new Error('No media source');

            // 播放
            store.set(qualityAtom, result.quality ?? quality);
            this.audioController.setTrackSource(result, musicItem);
            this.audioController.play();

            // 记录到最近播放（异步，不阻塞播放）
            addToRecentlyPlayed(musicItem).catch(() => {});

            // 异步丰富元数据（锦上添花，失败不影响播放）
            pluginManager
                .callPluginMethod({
                    platform: musicItem.platform,
                    method: 'getMusicInfo',
                    args: [musicItem],
                })
                .then((info) => {
                    if (info && typeof info === 'object' && this.isCurrentMusic(targetSlim)) {
                        const enriched = {
                            ...musicItem,
                            ...info,
                            platform: musicItem.platform,
                            id: musicItem.id,
                        };
                        this.setCurrentMusic(enriched, false);
                    }
                })
                .catch(() => {});
        } catch (e) {
            if (seq !== this.loadSeq) return;
            this.audioController.reset();
            await this.handlePlayError(targetSlim, e);
        } finally {
            if (this.loadingSeq === seq) this.loadingSeq = 0;
        }
    }

    /** 播放单首歌曲（如不在队列则追加到队尾） */
    async playMusic(item: IMusic.IMusicItem): Promise<void> {
        const options = { restartOnSameMedia: true, musicItem: item };
        const queueIndex = this.playQueue.findIndex(item);
        if (queueIndex !== -1) {
            await this.playIndex(queueIndex, options);
        } else {
            this.playQueue.append([item]);
            await this.playIndex(this.playQueue.queue.length - 1, options);
        }
    }

    /**
     * 替换队列并播放。统一接口，不区分本地/远程歌单。
     * @param list       歌曲列表（IMusicItem 或 IMusicItemSlim）
     * @param options.startItem    起始播放歌曲
     * @param options.fromPlaylistId  可选性能优化提示：若来自某本地歌单，主进程用 INSERT...SELECT
     */
    async playMusicWithReplaceQueue(
        list: (IMusic.IMusicItem | IMusicItemSlim)[],
        options?: { startItem?: IMedia.IMediaBase; fromPlaylistId?: string },
    ): Promise<void> {
        const startItem = options?.startItem;
        const startIndex = startItem ? list.findIndex((it) => isSameMedia(it, startItem)) : 0;

        this.playQueue.setQueue(list, {
            playIndex: Math.max(startIndex, 0),
            fromPlaylistId: options?.fromPlaylistId,
        });
        await this.playIndex(Math.max(startIndex, 0));
    }

    /** 手动切到下一首（与 repeatMode 无关，始终前进） */
    async skipToNext(): Promise<void> {
        if (this.playQueue.isEmpty) {
            this.clearPlayback();
            return;
        }
        await this.playIndex(this.playQueue.getNextIndex());
    }

    /** 手动切到上一首（与 repeatMode 无关，始终后退） */
    async skipToPrev(): Promise<void> {
        if (this.playQueue.isEmpty) {
            this.clearPlayback();
            return;
        }
        await this.playIndex(this.playQueue.getPrevIndex());
    }

    /** 下一首播放：将歌曲插入当前播放曲目之后；返回是否插入了歌曲 */
    addNext(items: (IMusic.IMusicItem | IMusicItemSlim)[]): boolean {
        return this.playQueue.addNext(items);
    }

    /** 从队列中移除歌曲。若移除了当前正在播放的曲目，自动切到下一首或清空 */
    async removeMusic(targets: IMedia.IMediaBase | IMedia.IMediaBase[]): Promise<void> {
        const currentMusic = this.playQueue.getCurrentMusic();
        const currentIdx = this.playQueue.getCurrentIndex();
        const bases = Array.isArray(targets) ? targets : [targets];
        const wasCurrentRemoved =
            currentMusic != null && bases.some((t) => isSameMedia(t, currentMusic));

        this.playQueue.remove(targets);

        if (wasCurrentRemoved) {
            if (!this.playQueue.isEmpty) {
                // 有下一首：播放原位置（被删歌曲的后继者现在占据此位置）
                const nextIdx = Math.min(currentIdx, this.playQueue.queue.length - 1);
                await this.playIndex(nextIdx);
            } else {
                this.clearPlayback();
            }
        }
    }

    pause(): void {
        this.audioController.pause();
    }

    resume(): void {
        if (!this.audioController.hasSource) {
            // 无音源（如恢复失败），尝试重新加载当前曲目
            const idx = this.playQueue.getCurrentIndex();
            if (idx >= 0) {
                this.playIndex(idx, { restartOnSameMedia: true }).catch(() => {});
            }
            return;
        }
        this.audioController.play();
    }

    togglePlayPause(): void {
        if (this.audioController.playerState === PlayerState.Playing) {
            this.pause();
        } else {
            this.resume();
        }
    }

    seekTo(seconds: number): void {
        this.audioController.seekTo(seconds);
    }

    // ─── 队列代理 ───

    getPlayQueue(): PlayQueue {
        return this.playQueue;
    }

    /** 重置播放器：清空当前播放状态 + 清空队列 */
    reset(): void {
        this.clearPlayback();
        this.playQueue.clear();
    }

    // ─── 设置 ───

    setVolume(volume: number): void {
        this.audioController.setVolume(volume);
        // volumeChange 事件会自动更新 atom 和 localStorage
    }

    setSpeed(speed: number): void {
        this.audioController.setSpeed(speed);
    }

    /** 切换当前歌曲的音质；返回是否切到了所选音质，被切歌或更晚的选择取代时返回 null */
    async setQuality(quality: IMusic.IQualityKey): Promise<boolean | null> {
        const current = this.playQueue.getCurrentMusic();
        const prevQuality = store.get(qualityAtom);
        if (!current || quality === prevQuality) return true;

        const seq = this.loadSeq;
        const qSeq = ++this.qualitySeq;
        const superseded = () => seq !== this.loadSeq || qSeq !== this.qualitySeq;

        try {
            store.set(playerStateAtom, PlayerState.Buffering);

            const fullItem = await playlistManager.getRawMusicItem(current.platform, current.id);
            const musicItem = fullItem ?? (current as IMusic.IMusicItem);

            // 切换音质：仅在音质匹配时使用本地文件（插件失效时的退路见 resolveSourcePreferLocal）
            const result = await this.resolveSource(musicItem, quality, {
                requireQualityMatch: true,
                acceptLocalFallback: (local) =>
                    isHigherQuality(local.quality, store.get(qualityAtom), QUALITY_KEYS),
            });
            if (superseded()) return null;

            if (result?.url) {
                // 换源前读取：等待期间用户可能暂停、拖动进度，降级下载中的指令也在此读出
                const position = this.audioController.position;
                const shouldPlay = this.audioController.isPlayRequested;
                this.audioController.setTrackSource(result, musicItem);
                this.audioController.seekTo(position);
                if (shouldPlay) this.audioController.play();
                else store.set(playerStateAtom, this.audioController.playerState);
                store.set(qualityAtom, result.quality!);
                return result.quality === quality;
            } else {
                // 无结果，恢复播放状态（音质标记切换期间没动过，不回写）
                store.set(playerStateAtom, this.audioController.playerState);
                return false;
            }
        } catch {
            if (superseded()) return null;
            // 切换失败，恢复播放状态
            store.set(playerStateAtom, this.audioController.playerState);
            return false;
        }
    }

    /**
     * 换源：把一首歌替换成同名的另一个音源。
     *
     * 分两种情况：
     * - 目标是**当前正在播放**的曲目：替换队列项 → 重新解析音源 → 从原进度续播
     * - 目标**不是当前曲目**（在歌单/列表里给另一首歌换源）：只替换队列里对应的那一项，
     *   不打断播放、不改播放器显示，直接返回 true 让调用方写回歌单
     *
     * 返回值 true = 替换已生效。当前曲目还要等音频真正播起来才算成功，
     * 调用方据此决定是否弹「已换源」提示，避免假成功。
     */
    async replaceWith(
        original: IMusic.IMusicItem,
        replacement: IMusic.IMusicItem,
        options: { autoPlay?: boolean; waitForPlaying?: boolean } = {},
    ): Promise<boolean> {
        const index = this.playQueue.findIndex(original);
        // 以「播放器实际记录的当前歌曲」为准判断是不是当前曲目：
        // 播放队列的 currentIndex 在刚起播/恢复会话时可能还没同步，单看索引会误判
        const inQueue = index >= 0;
        const isCurrentTrack = isSameMedia(store.get(currentMusicAtom), original);

        // 目标不是当前播放的曲目 → 在歌单里给另一首歌换源。
        // 只把队列里那一项换掉，不碰播放器和当前曲目，直接算成功。
        // 以前这里改完队列就 return false，调用方当失败处理、跳过写回歌单，
        // 表现为「只有播放列表的源变了，歌单里还是旧源」；若目标不在队列里，
        // 还会被错误地设成当前曲目并开始播放。
        if (!isCurrentTrack) {
            if (inQueue) {
                this.playQueue.replaceAt(index, replacement);
            }
            return true;
        }

        const currentTime = store.get(progressAtom).currentTime ?? 0;
        const wasPlaying = this.audioController.playerState === PlayerState.Playing;
        const shouldPlay = options.autoPlay !== false ? true : wasPlaying;
        // 换源是异步的：期间用户切歌就作废，避免把新队列改坏
        const seq = this.loadSeq;

        if (inQueue) {
            // 替换队列项
            this.playQueue.replaceAt(index, replacement);
        }
        store.set(currentMusicAtom, musicItemToSlim(replacement));

        const result = await this.resolveSource(replacement, store.get(qualityAtom));
        if (seq !== this.loadSeq) return false;

        if (!result?.url) {
            // 换源拿不到地址：队列项恢复成原曲，避免队列被改坏
            if (inQueue) {
                this.playQueue.replaceAt(index, original);
            }
            store.set(currentMusicAtom, musicItemToSlim(original));
            return false;
        }

        store.set(playerStateAtom, PlayerState.Buffering);
        this.audioController.prepareTrack();
        // 歌曲本身没变，只是换了源：保留时长，别让界面显示 --:--
        this.resetProgress(true);
        this.audioController.setTrackSource(result, replacement);
        try {
            this.audioController.seekTo(currentTime);
        } catch {
            // 部分音源在元数据未就绪时设置进度会抛错，忽略即可
        }

        if (!shouldPlay) {
            // 不要求播放：音源已就绪即算成功
            this.setCurrentMusic(replacement);
            return true;
        }

        // 要求播放：以「实际时长变成完整曲」为准。
        // 只等 stateChange=Playing 会被旧音轨遗留的事件误判成功（试听还在播却报换源成功）。
        const played = await new Promise<boolean>((resolve) => {
            let settled = false;
            let unsub: (() => void) | null = null;
            const finish = (ok: boolean) => {
                if (settled) return;
                settled = true;
                unsub?.();
                this.audioController.off('error', onError);
                clearTimeout(timer);
                resolve(ok);
            };
            const onError = () => finish(false);
            const timer: ReturnType<typeof setTimeout> = setTimeout(
                () => finish(false),
                15000,
            );

            unsub = store.sub(progressAtom, () => {
                const p = store.get(progressAtom);
                // 时长超过试听上限 → 确实换到了完整曲
                if (isFinite(p.duration) && p.duration > TRIAL_DURATION_MAX) finish(true);
            });

            this.audioController.on('error', onError);
            this.audioController.play();
        });

        if (!played) {
            // 等待期间用户切歌：队列已被重建，不再回滚（否则会改坏新队列）
            if (seq !== this.loadSeq) return false;
            // 播放没起来：恢复原曲，交回错误处理流程
            if (inQueue) {
                this.playQueue.replaceAt(index, original);
            }
            store.set(currentMusicAtom, musicItemToSlim(original));
            return false;
        }

        this.consecutiveErrors = 0;
        this.setCurrentMusic(replacement);
        return true;
    }

    setRepeatMode(mode: RepeatMode): void {
        const prev = store.get(repeatModeAtom);

        if (mode === RepeatMode.Shuffle && prev !== RepeatMode.Shuffle) {
            this.playQueue.enterShuffle();
        } else if (prev === RepeatMode.Shuffle && mode !== RepeatMode.Shuffle) {
            this.playQueue.exitShuffle();
        }

        store.set(repeatModeAtom, mode);
        syncKV.set('player.repeatMode', mode);
    }

    toggleRepeatMode(): void {
        const current = store.get(repeatModeAtom);
        this.setRepeatMode(REPEAT_MODE_MAP[current].next);
    }

    /** 获取用户歌词偏移（秒） */
    getLyricOffset(): number {
        return this.lyricManager.getUserOffset();
    }

    /** 设置用户歌词偏移（秒），正值提前，负值延后 */
    setLyricOffset(offset: number): void {
        this.lyricManager.setUserOffset(offset);
    }

    /** 强制重新加载当前歌曲歌词（关联/取消关联歌词后调用） */
    async refreshLyric(): Promise<void> {
        const musicItem = store.get(currentMusicAtom);
        if (!musicItem) return;
        await this.lyricManager.refreshLyric(musicItem as IMusic.IMusicItem);
    }

    async setAudioOutputDevice(deviceId?: string): Promise<void> {
        await this.audioController.setSinkId(deviceId ?? '');
    }

    // ─── 事件绑定 ───

    private bindAudioEvents(): void {
        this.audioController.on('stateChange', (state) => {
            store.set(playerStateAtom, state);
            // 真正开始播放才算成功：音源报错是异步到达的，设置音源时清零会让计数永远到不了上限
            if (state === PlayerState.Playing) {
                this.consecutiveErrors = 0;
            } else if (state === PlayerState.Paused) {
                syncKV.set('player.currentProgress', store.get(progressAtom).currentTime);
            }
        });

        this.audioController.on('timeUpdate', (progress) => {
            store.set(progressAtom, progress);
            this.lyricManager.updatePosition(progress.currentTime);

            // VIP 试听检测：实际时长明显短于元数据时长（或被标记 VIP）时自动换源。
            // 队列 currentIndex 可能未同步导致 getCurrentMusic() 为 null，
            // 用 currentMusicAtom 兜底（它总是当前正在播放的歌曲）。
            if (isFinite(progress.duration) && progress.duration > 0) {
                const slimCur = this.playQueue.getCurrentMusic() ?? store.get(currentMusicAtom);
                // 优先用完整数据判 VIP：slim 没有 fee / privilege 字段
                const cur =
                    this.currentFullItem &&
                    slimCur &&
                    isSameMedia(this.currentFullItem, slimCur)
                        ? this.currentFullItem
                        : slimCur;
                if (cur && isVipOrTrial(cur, progress.duration, cur.duration)) {
                    this.tryAutoChangeSource(cur).catch(() => {});
                }
            }

            // 每 10 秒写一次 localStorage，最大丢失 10 秒进度
            const now = Date.now();
            if (now - this.lastProgressWriteTime >= this.PROGRESS_WRITE_INTERVAL) {
                syncKV.set('player.currentProgress', progress.currentTime);
                this.lastProgressWriteTime = now;
            }
        });

        this.audioController.on('ended', async ({ currentTime, duration }) => {
            try {
                // duration 有限且 currentTime 距结尾超过容差 → 流被截断（非自然播完）
                const isTruncated =
                    isFinite(duration) && duration - currentTime > this.TRUNCATION_TOLERANCE;

                if (!isTruncated) {
                    // 自然播完
                    await this.advanceAfterCompletion();
                    return;
                }

                // ── 试听片段识别 ──
                // 网易云等源的试听流：容器头写的是完整时长（duration 可能 200+ 秒），
                // 但音频数据只到 30/31/49 秒就结束。这种截断不是网络抖动，续播也救不回来，
                // 必须走自动换源去别的平台找完整版。
                // 判据：断点落在试听上限内 + 元数据时长明显更长（真实短歌两者都小，不会误判）
                const metaDuration = this.currentFullItem?.duration ?? null;
                if (
                    currentTime <= TRIAL_DURATION_MAX &&
                    isFinite(metaDuration as number) &&
                    (metaDuration as number) > TRIAL_DURATION_MAX
                ) {
                    this.truncationRetries = 0;
                    this.consecutiveErrors = 0;
                    await this.handlePlayError(this.playQueue.getCurrentMusic(), {
                        reason: 'trial-truncated',
                        at: currentTime,
                    });
                    return;
                }

                // 异常截断：以「断点是否前进」区分网络抖动与死源
                // 断点较上次前进超过 1s = 抖动（续播在推进，重置计数继续续播）；
                // 原地踏步或后退 = 死源（同一位置反复断，累加计数直至放弃）
                if (currentTime > this.lastTruncationTime + 1) {
                    this.truncationRetries = 0;
                } else {
                    this.truncationRetries++;
                }
                this.lastTruncationTime = currentTime;

                if (this.truncationRetries >= this.MAX_TRUNCATION_RETRIES) {
                    // 无法从该断点继续：可能是死源，也可能是 VBR / 元数据时长虚高导致的「实际已播完」。
                    // 仅凭 duration 无法区分二者，故偏向按「自然播完」前进，保证播放永不卡死；
                    // 代价是极少数确实中途失效的源会前进到下一首而非暂停。
                    await this.advanceAfterCompletion();
                } else {
                    await this.resumeFromTruncation(currentTime);
                }
            } catch (e) {
                console.error('[TrackPlayer] ended 处理异常:', e);
            }
        });

        this.audioController.on('error', (_reason, _detail) => {
            this.handlePlayError(this.playQueue.getCurrentMusic(), _detail);
        });

        this.audioController.on('volumeChange', (volume) => {
            store.set(volumeAtom, volume);
            syncKV.set('player.volume', volume);
        });

        this.audioController.on('speedChange', (speed) => {
            store.set(speedAtom, speed);
            syncKV.set('player.speed', speed);
        });
    }

    private bindAppSyncCommands(): void {
        appSync.onCommand('play/pause', () => this.togglePlayPause());
        appSync.onCommand('skip-next', () => this.skipToNext());
        appSync.onCommand('skip-previous', () => this.skipToPrev());
        appSync.onCommand('volume-up', () =>
            this.setVolume(Math.min(1, store.get(volumeAtom) + 0.05)),
        );
        appSync.onCommand('volume-down', () =>
            this.setVolume(Math.max(0, store.get(volumeAtom) - 0.05)),
        );
        appSync.onCommand('set-repeat-mode', (mode) => this.setRepeatMode(mode));
        appSync.onCommand('like/dislike', () => {
            const music = store.get(currentMusicAtom);
            if (!music) return;
            if (playlistManager.isFavoriteMusic(music)) {
                playlistManager.removeMusicFromFavorite(music);
            } else {
                playlistManager.addMusicToFavorite(music);
            }
        });
    }

    private bindMediaSession(): void {
        navigator.mediaSession.setActionHandler('nexttrack', () => this.skipToNext());
        navigator.mediaSession.setActionHandler('previoustrack', () => this.skipToPrev());
        navigator.mediaSession.setActionHandler('play', () => this.resume());
        navigator.mediaSession.setActionHandler('pause', () => this.pause());
    }

    // ─── 错误处理 ───

    /**
     * 自动换源：播放失败 / VIP 试听时，去其它音源找同名可播放歌曲替换。
     * 返回 true 表示已完成替换（调用方应停止后续 skip/pause 逻辑）。
     */
    private async tryAutoChangeSource(
        musicItem: IMusic.IMusicItem | IMusicItemSlim | null,
    ): Promise<boolean> {
        if (!musicItem || this.autoChanging) return false;

        // 用户未在设置中开启自动换源
        if (!appConfig.getConfigByKey('playMusic.autoChangeSource')) {
            return false;
        }

        const key = compositeKey(musicItem.platform, String(musicItem.id));
        // 不按「换过的歌」永久拉黑：用户重播同一首、或上次替换其实没播起来时，
        // 永久拉黑会导致这首歌以后再也不换源。循环风险由尝试次数 + 冷却兜住。

        // 同一首歌限次 + 冷却，失败后按间隔重试（插件可能还在加载）
        const now = Date.now();
        const lastAt = this.autoChangeLastAt.get(key) ?? 0;
        if (now - lastAt < this.AUTO_CHANGE_COOLDOWN) {
            // 还在冷却：这不是「播放失败」，只是还没到重试窗口。
            // 交给延迟重试接管，并告诉上层「已处理」，避免它累加连续错误后暂停。
            // 立刻进缓冲态：用户看到的是「在转圈」，而不是「卡住不动」。
            store.set(playerStateAtom, PlayerState.Buffering);
            this.scheduleAutoChangeRetry(musicItem);
            return true;
        }
        const attempts = this.autoChangeAttempts.get(key) ?? 0;
        if (attempts >= this.MAX_AUTO_CHANGE_ATTEMPTS) return false;
        this.autoChangeAttempts.set(key, attempts + 1);
        this.autoChangeLastAt.set(key, now);

        this.autoChanging = true;
        const seq = this.loadSeq;

        try {
            const tried = this.autoChangeTried.get(key) ?? new Set<string>();
            this.autoChangeTried.set(key, tried);

            // 尽量用完整数据（fee / privilege / 更准确的歌手名）去搜索与判定
            const fullItem = await playlistManager
                .getRawMusicItem(musicItem.platform, String(musicItem.id))
                .catch(() => null as IMusic.IMusicItem | null);
            const source =
                fullItem && isSameMedia(fullItem, musicItem)
                    ? fullItem
                    : (musicItem as IMusic.IMusicItem);

            const replacement = await findPlayableReplacement(source, tried);
            // 搜索期间用户切歌 → 放弃本次换源
            if (!replacement || seq !== this.loadSeq || !this.isCurrentMusic(musicItem)) {
                return false;
            }

            // 先记换源血缘再替换：列表页（每日推荐等）的数据不会跟着变，
            // 靠这张表让「正在播放的新源」仍能对上列表里的原歌，高亮不消失
            recordLineage(musicItem, replacement);

            // 强制续播：即使报错把状态切成 Paused，也要继续播放替换源
            // 只有 replaceWith 确认音频真正开始播放才算成功
            const ok = await this.replaceWith(source, replacement, {
                autoPlay: true,
            });

            if (ok) {
                this.currentFullItem = replacement;
                this.autoChangeTried.delete(key);
                this.autoChangeAttempts.delete(key);
                // 顺手把歌单里这首歌的条目换成新音源，下次直接播可用的源
                playlistManager
                    .replaceMusicItemInSheets(
                        musicItem as IMedia.IMediaBase,
                        replacement as IMusic.IMusicItem,
                    )
                    .catch(() => {});
                showToast('已自动更换音源');
                return true;
            }

            // 这个源没能播起来（或换过去仍是试听）：记下来，下次换下一个候选
            tried.add(`${replacement.platform}|${String(replacement.id)}`);
            return false;
        } catch {
            return false;
        } finally {
            this.autoChanging = false;
        }
    }

    /**
     * 冷却期结束后的自动重试。
     * 只对「还是当前这首歌」生效，用户切歌就作废。
     */
    private scheduleAutoChangeRetry(musicItem: IMusicItemSlim | IMusic.IMusicItem): void {
        if (this.autoChangeRetryTimer) return;

        const key = compositeKey(musicItem.platform, String(musicItem.id));
        const lastAt = this.autoChangeLastAt.get(key) ?? 0;
        const wait = Math.max(
            600,
            this.AUTO_CHANGE_COOLDOWN - (Date.now() - lastAt) + 120,
        );

        this.autoChangeRetryTimer = setTimeout(() => {
            this.autoChangeRetryTimer = null;
            if (!this.isCurrentMusic(musicItem)) return; // 用户切歌了，放弃
            if (this.autoChanging) return;
            // 保持缓冲态而不是暂停：用户看到的是「在转圈」，不是「卡死」
            store.set(playerStateAtom, PlayerState.Buffering);
            void this.handlePlayError(musicItem as IMusicItemSlim);
        }, wait);
    }

    private async handlePlayError(musicItem: IMusicItemSlim | null, _error?: any): Promise<void> {
        // 换源流程自己会处理这个错误，别在外面重复计数
        if (this.autoChanging) return;

        // 自动换源优先：成功则直接返回，不再跳歌/暂停
        if (await this.tryAutoChangeSource(musicItem)) {
            return;
        }

        // 同一首歌时保留已知时长：清成 Infinity 会让界面显示 --:--
        this.resetProgress(true);
        this.consecutiveErrors++;

        store.set(qualityAtom, this.getDefaultQuality());

        const behavior = appConfig.getConfigByKey('playMusic.playError') ?? 'skip';

        if (
            behavior === 'skip' &&
            this.playQueue.queue.length > 1 &&
            this.consecutiveErrors < this.MAX_CONSECUTIVE_ERRORS
        ) {
            // 主路径：跳到下一首（等待期间用户已切歌或重试则不跳）
            const seq = this.loadSeq;
            await delay(500);
            if (seq === this.loadSeq && musicItem && this.isCurrentMusic(musicItem)) {
                await this.skipToNext();
            }
        } else if (this.consecutiveErrors >= this.MAX_CONSECUTIVE_ERRORS) {
            // 安全兜底：连续多次失败，停止播放避免无限循环
            store.set(playerStateAtom, PlayerState.Paused);
            this.consecutiveErrors = 0;
        } else {
            // 单曲队列 / 非 skip 配置，暂停
            store.set(playerStateAtom, PlayerState.Paused);
        }
    }

    /**
     * 一首播放完毕后前进：单曲循环重播，否则播放下一首。
     * 同时作为流截断无法续播时的安全归宿，保证播放始终向前推进。
     */
    private async advanceAfterCompletion(): Promise<void> {
        this.truncationRetries = 0;
        this.resetProgress();
        const repeatMode = store.get(repeatModeAtom);
        if (repeatMode === RepeatMode.Loop) {
            // 单曲循环 → 重播
            await this.playIndex(this.playQueue.getCurrentIndex(), {
                restartOnSameMedia: true,
            });
        } else {
            // 前进到下一首（不用 skipToNext，因为它是手动操作语义）
            await this.playIndex(this.playQueue.getNextIndex());
        }
    }

    /**
     * 流被截断时从断点续播：重新拉源（避免签名 URL 过期）并 seek 回截断位置。
     * 复用切换音质的原地换源范式，不调 setCurrentMusic（歌曲未变）。
     */
    private async resumeFromTruncation(seekTime: number): Promise<void> {
        const target = this.playQueue.getCurrentMusic();
        if (!target) return;

        store.set(playerStateAtom, PlayerState.Buffering);
        const seq = this.loadSeq;
        try {
            const fullItem = await playlistManager.getRawMusicItem(target.platform, target.id);
            const musicItem = fullItem ?? (target as IMusic.IMusicItem);
            const result = await this.resolveSource(musicItem, store.get(qualityAtom));

            if (seq !== this.loadSeq) return; // 续播期间被切歌，放弃
            if (!result?.url) throw new Error('No media source');

            this.audioController.setTrackSource(result, musicItem);
            this.audioController.seekTo(seekTime);
            this.audioController.play();
            if (result.quality) store.set(qualityAtom, result.quality);
        } catch (e) {
            if (seq !== this.loadSeq) return;
            await this.handlePlayError(target, e);
        }
    }

    /**
     * 确认当前播放歌曲——更新 atom、持久化、加载歌词。
     * @param fetchLyric 默认 true；元数据更新时传 false 避免重复加载
     */
    private setCurrentMusic(musicItem: IMusic.IMusicItem, fetchLyric = true): void {
        // 切到不同歌曲时重置截断续播状态，避免跨歌曲污染（同歌的元数据更新不触发）
        if (!isSameMedia(store.get(currentMusicAtom), musicItem)) {
            this.truncationRetries = 0;
            // 上一首的换源重试不能带到新歌上
            if (this.autoChangeRetryTimer) {
                clearTimeout(this.autoChangeRetryTimer);
                this.autoChangeRetryTimer = null;
            }
            this.lastTruncationTime = 0;
        }
        store.set(currentMusicAtom, musicItemToSlim(musicItem));
        this.audioController.setMetadata(musicItem);
        syncKV.set('player.currentMusic', musicItem);
        if (fetchLyric) {
            this.lyricManager.fetchLyric(musicItem);
        }
    }

    /** 清空播放状态（空队列等场景） */
    private clearPlayback(): void {
        this.loadSeq++;
        this.loadingSeq = 0;
        this.audioController.reset();
        this.lyricManager.reset();
        store.set(currentMusicAtom, null);
        store.set(playerStateAtom, PlayerState.None);
        this.resetProgress();
        syncKV.remove('player.currentMusic');
    }

    /**
     * 重置进度。
     * @param keepDuration 换源 / 续播这类「歌曲没换」的场景传 true，
     *   保留已知时长；否则清零成 Infinity（表示未知，界面显示 --:--）。
     */
    private resetProgress(keepDuration = false): void {
        const previous = store.get(progressAtom);
        const duration =
            keepDuration && Number.isFinite(previous.duration) && previous.duration > 0
                ? previous.duration
                : Infinity;
        store.set(progressAtom, { currentTime: 0, duration });
        syncKV.remove('player.currentProgress');
    }

    private isCurrentMusic(item: IMedia.IMediaBase | null): boolean {
        return isSameMedia(store.get(currentMusicAtom), item);
    }

    /**
     * 尝试使用已下载的本地文件作为音源。
     * @returns 成功时返回 IMediaSourceResult；文件不存在或未下载时返回 null
     */
    private async tryLocalSource(
        musicItem: { platform: string; id: string },
        targetQuality?: IMusic.IQualityKey,
    ): Promise<IPlugin.IMediaSourceResult | null> {
        const downloaded = downloadManager.isDownloaded(musicItem);
        if (!downloaded) return null;

        // 指定了目标音质时，仅在音质匹配时使用本地文件
        if (targetQuality && downloaded.quality !== targetQuality) return null;

        // 校验文件是否仍存在（用户可能手动删除）
        const exists = await fsUtil.isFile(downloaded.path);
        if (!exists) {
            // 文件已被外部删除，清理下载记录（不删文件，因为已不存在）
            downloadManager
                .removeDownload(musicItem.platform, String(musicItem.id), false)
                .catch(() => {});
            return null;
        }

        return {
            url: fsUtil.addFileScheme(downloaded.path),
            quality: downloaded.quality,
        };
    }

    /** 新歌曲请求的音质：用户设置的默认播放音质（播放条切换音质时也会写入该设置） */
    private getDefaultQuality(): IMusic.IQualityKey {
        return appConfig.getConfigByKey('playMusic.defaultQuality') ?? 'standard';
    }

    /** 获取音质回退策略，'skip' 降级为 'lower' */
    private getQualityFallbackOrder(): 'higher' | 'lower' {
        const config = appConfig.getConfigByKey('playMusic.whenQualityMissing');
        return config === 'higher' ? 'higher' : 'lower';
    }

    /** 解析音源：优先使用已下载的本地文件，否则调用插件获取（见 resolveSourcePreferLocal） */
    private async resolveSource(
        musicItem: IMusic.IMusicItem,
        quality: IMusic.IQualityKey,
        opts?: IResolveSourceOptions,
    ): Promise<IPlugin.IMediaSourceResult | null> {
        return resolveSourcePreferLocal({
            quality,
            requireQualityMatch: opts?.requireQualityMatch,
            acceptLocalFallback: opts?.acceptLocalFallback,
            tryLocal: (targetQuality) => this.tryLocalSource(musicItem, targetQuality),
            fetchFromPlugin: () =>
                pluginManager.adapters.getMediaSource({
                    hash: pluginManager.getPluginByPlatform(musicItem.platform)?.hash ?? '',
                    musicItem,
                    quality,
                    qualityOrder: QUALITY_KEYS,
                    qualityFallbackOrder: this.getQualityFallbackOrder(),
                }),
        });
    }
}

// ─── 单例导出 ───

const trackPlayer = new TrackPlayer();
export default trackPlayer;

// 调试钩子：开发服务器（http://）下把播放器挂到 window，方便自动化验证换源；
// 打包产物走 file://，不会暴露
if (typeof window !== 'undefined' && typeof location !== 'undefined' && location.protocol === 'http:') {
    (window as any).__trackPlayer = trackPlayer;
}
