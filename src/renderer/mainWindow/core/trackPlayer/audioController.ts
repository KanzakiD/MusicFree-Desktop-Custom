/**
 * AudioController — IAudioController 接口 + WebAudioController 实现
 *
 * 底层音频播放抽象，面向接口编程。
 * 当前实现：WebAudioController（HTMLAudioElement + HLS）
 * 未来扩展：MpvAudioController 等
 */
import EventEmitter from 'eventemitter3';
import Hls from 'hls.js';
import type { IMusicItemSlim } from '@appTypes/infra/playlist';
import { PlayerState, ErrorReason } from '@common/constant';
import requestForwarder from '@infra/requestForwarder/renderer';

// ─── 事件类型 ───

export interface IAudioControllerEvents {
    /** 播放状态变化 */
    stateChange: (state: PlayerState) => void;
    /** 播放进度更新 */
    timeUpdate: (progress: { currentTime: number; duration: number }) => void;
    /** 播放结束（携带结束瞬间的位置，供上层区分自然播完与流被截断） */
    ended: (info: { currentTime: number; duration: number }) => void;
    /** 播放错误 */
    error: (reason: ErrorReason, detail?: any) => void;
    /** 音量变化 */
    volumeChange: (volume: number) => void;
    /** 速度变化 */
    speedChange: (speed: number) => void;
}

// ─── 接口定义 ───

/** 音频控制器接口 — 所有实现必须遵守 */
export interface IAudioController extends EventEmitter<IAudioControllerEvents> {
    /** 设置系统媒体信息（MediaSession metadata） */
    setMetadata(musicItem: IMusicItemSlim | IMusic.IMusicItem): void;
    /** 预准备（清空旧音源） */
    prepareTrack(): void;
    /** 设置音源并可选自动播放 */
    setTrackSource(source: IPlugin.IMediaSourceResult, musicItem: IMusic.IMusicItem): void;
    play(): void;
    pause(): void;
    seekTo(seconds: number): void;
    reset(): void;
    destroy(): void;

    setVolume(volume: number): void;
    setSpeed(speed: number): void;
    setSinkId(deviceId: string): Promise<void>;

    readonly playerState: PlayerState;
    /** 有可用音源（已挂载或正在加载）；音源报错后为 false，需重新解析 */
    readonly hasSource: boolean;
    /** 用户是否要求播放：音源加载中时为排队的播放指令，否则为是否正在播放 */
    readonly isPlayRequested: boolean;
    /** 当前播放位置（秒）：音源加载中时为排队的定位，没有则为 0 */
    readonly position: number;
}

// ─── 淡入淡出参数 ───

/** 起播淡入时长（ms） */
const FADE_IN_MS = 280;
/** 暂停淡出时长（ms） */
const FADE_OUT_MS = 220;

// ─── WebAudioController 实现 ───

class WebAudioController extends EventEmitter<IAudioControllerEvents> implements IAudioController {
    private audio: HTMLAudioElement;
    private hls: Hls | null = null;
    private _playerState: PlayerState = PlayerState.None;
    /** 每次释放音源自增，异步返回的旧音源据此丢弃 */
    private _sourceId = 0;
    private _currentBlobUrl: string | null = null; // 追踪 blob URL 防止内存泄漏
    /** 降级 fetch 进行中：音源已确定，尚未挂到 audio 上 */
    private _sourcePending = false;
    private _fetchAbort: AbortController | null = null;
    /** 音源挂载前收到的播放 / 定位指令，挂载后执行 */
    private _playWhenReady = false;
    private _seekWhenReady: number | null = null;
    /** 当前音源已报错，不可复用 */
    private _sourceFailed = false;

    // ─── 淡入淡出 ───
    /** 用户设定的目标音量：淡入淡出的终点，也是暂停后要恢复的值 */
    private _targetVolume = 1;
    /** rAF 句柄 */
    private _fadeRaf: number | null = null;
    /** 淡入淡出进行中：期间的 volumechange 不往外抛，避免 UI 音量条跟着抖 */
    private _isFading = false;
    /** 内部改音量的静默截止时间（volumechange 是异步派发的，结束后再兜一小段） */
    private _volumeSilentUntil = 0;
    /** 每次取消淡入淡出自增，旧回调据此失效 */
    private _fadeToken = 0;
    /** 进行中的淡入淡出目标值（页面隐藏时用它立即结算） */
    private _fadeTarget: number | null = null;
    /** 进行中的淡入淡出完成回调（同上） */
    private _fadeOnDone: (() => void) | null = null;
    /** 兜底定时器：rAF 因页面不可见/被遮挡而停摆时，保证音量最终能落到目标值 */
    private _fadeTimer: ReturnType<typeof setTimeout> | null = null;

    get playerState(): PlayerState {
        return this._playerState;
    }

    get hasSource(): boolean {
        return !this._sourceFailed && (this._sourcePending || this.isAttached);
    }

    /** 是否要求播放：play() / pause() 调用后立即反映，不等播放事件（缓冲中也算要求播放） */
    get isPlayRequested(): boolean {
        return this._sourcePending ? this._playWhenReady : !this.audio.paused;
    }

    get position(): number {
        return this._sourcePending ? (this._seekWhenReady ?? 0) : this.audio.currentTime;
    }

    private get isAttached(): boolean {
        return !!this.audio.src && this.audio.src !== location.href;
    }

    constructor() {
        super();
        this.audio = new Audio();
        this.audio.preload = 'auto';
        this.audio.controls = false;
        this.bindEvents();
        document.addEventListener('visibilitychange', this._onVisibilityChange);
    }

    setMetadata(musicItem: IMusicItemSlim | IMusic.IMusicItem): void {
        const info = {
            title: musicItem.title,
            artist: musicItem.artist,
            album: musicItem.album ?? undefined,
        };
        try {
            navigator.mediaSession.metadata = new MediaMetadata({
                ...info,
                artwork: musicItem.artwork ? [{ src: musicItem.artwork }] : undefined,
            });
        } catch {
            // 封面地址无法解析为 URL 时构造会抛错，退化为不带封面
            navigator.mediaSession.metadata = new MediaMetadata(info);
        }
    }

    prepareTrack(): void {
        this.cancelFade();
        this.restoreTargetVolume();
        this.setPlayerState(PlayerState.None);
        this.releaseSource();
        navigator.mediaSession.playbackState = 'none';
    }

    setTrackSource(source: IPlugin.IMediaSourceResult, _musicItem: IMusic.IMusicItem): void {
        // 换源/切歌：上一首的淡出必须作废，音量回到设定值
        this.cancelFade();
        this.restoreTargetVolume();
        this.releaseSource();
        this.setPlayerState(PlayerState.None);
        const sourceId = this._sourceId;

        // 从 URL 的 userinfo 部分提取 Basic Auth（如 http://user:pass@host/...）
        const { cleanUrl: url, authHeader } = this.extractBasicAuth(source.url!);
        let headers = this.buildHeaders(source);
        if (authHeader) {
            if (!headers) headers = {};
            headers['Authorization'] = authHeader;
        }

        // HLS 支持
        if (this.isHls(source.url!)) {
            if (Hls.isSupported()) {
                this.initHls();
                if (headers) {
                    // HLS 自定义 header 通过 xhrSetup
                    this.hls!.config.xhrSetup = (xhr: XMLHttpRequest) => {
                        for (const [key, value] of Object.entries(headers)) {
                            xhr.setRequestHeader(key, value);
                        }
                    };
                }
                this.hls!.loadSource(url);
            } else {
                this.emit('error', ErrorReason.UnsupportedResource);
            }
            return;
        }

        // 带 header 的非 HLS：通过代理服务器
        if (headers) {
            const proxyUrl = requestForwarder.buildProxyUrl(url, headers);
            if (proxyUrl !== url) {
                // 代理可用，直接设置代理 URL
                this.audio.src = proxyUrl;
                return;
            }
            // 代理不可用，降级到 fetch
            this._sourcePending = true;
            this._fetchAbort = new AbortController();
            fetch(url, { method: 'GET', headers, signal: this._fetchAbort.signal })
                .then((res) => res.blob())
                .then((blob) => {
                    if (this._sourceId !== sourceId) return;
                    this._sourcePending = false;
                    this._fetchAbort = null;
                    this._currentBlobUrl = URL.createObjectURL(blob);
                    this.audio.src = this._currentBlobUrl;
                    if (this._seekWhenReady !== null) {
                        this.audio.currentTime = this._seekWhenReady;
                        this._seekWhenReady = null;
                    }
                    if (this._playWhenReady) {
                        this._playWhenReady = false;
                        if (this.audio.paused) this.startPlayback();
                    }
                })
                .catch((err) => {
                    if (this._sourceId !== sourceId) return;
                    this._sourcePending = false;
                    this._fetchAbort = null;
                    this.emit('error', ErrorReason.EmptyResource, err);
                });
            return;
        }

        this.audio.src = url;
    }

    play(): void {
        if (this._sourcePending) {
            this._playWhenReady = true;
        } else if (this.isAttached) {
            if (!this.audio.paused) {
                // 正在淡出（音量已明显低于设定值）：立刻反转，淡回目标音量
                if (this.audio.volume < this._targetVolume - 0.01) {
                    this.setPlayerState(PlayerState.Playing);
                    this.fadeVolume(this._targetVolume, FADE_IN_MS);
                }
                return;
            }
            this.startPlayback();
        }
    }

    pause(): void {
        if (this._sourcePending) {
            this._playWhenReady = false;
            return;
        }
        if (!this.isAttached || this.audio.paused) return;

        // 先让 UI 立刻切到「暂停」，再慢慢把声音收掉
        this.setPlayerState(PlayerState.Paused);

        // 页面隐藏时 rAF 不调度，淡出永远走不完 → 回调不执行，歌反而停不下来。
        // 这时直接暂停，不追求淡出效果。
        if (document.visibilityState === 'hidden') {
            this.audio.pause();
            this.restoreTargetVolume();
            return;
        }

        this.fadeVolume(0, FADE_OUT_MS, () => {
            this.audio.pause();
            // 音量复位：下次播放从设定音量淡入，而不是从 0 开始
            this.restoreTargetVolume();
        });
    }

    seekTo(seconds: number): void {
        if (!isFinite(seconds)) return;
        if (this._sourcePending) {
            this._seekWhenReady = seconds;
        } else if (this.isAttached) {
            this.audio.currentTime = Math.min(seconds, this.audio.duration || Infinity);
        }
    }

    setVolume(volume: number): void {
        this._targetVolume = Math.max(0, Math.min(1, volume));
        // 用户主动调音量：取消进行中的淡入淡出，直接生效
        this.cancelFade();
        // 关键：这里是用户操作，volumechange 必须正常抛出去，
        // 否则 volumeAtom 不更新，受控的音量滑块会卡住 / 回弹
        this._volumeSilentUntil = 0;
        this.audio.volume = this._targetVolume;
    }

    setSpeed(speed: number): void {
        this.audio.defaultPlaybackRate = speed;
        this.audio.playbackRate = speed;
    }

    setSinkId(deviceId: string): Promise<void> {
        return (this.audio as any).setSinkId(deviceId);
    }

    reset(): void {
        this.cancelFade();
        this.restoreTargetVolume();
        this.setPlayerState(PlayerState.None);
        this.releaseSource();
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = 'none';
    }

    destroy(): void {
        document.removeEventListener('visibilitychange', this._onVisibilityChange);
        this.reset();
        this.removeAllListeners();
    }

    // ─── Private Methods ───

    private bindEvents(): void {
        this.audio.onplaying = () => {
            this.setPlayerState(PlayerState.Playing);
            navigator.mediaSession.playbackState = 'playing';
        };

        this.audio.onpause = () => {
            this.setPlayerState(PlayerState.Paused);
            navigator.mediaSession.playbackState = 'paused';
        };

        this.audio.onerror = (event) => {
            this._sourceFailed = true;
            this.setPlayerState(PlayerState.Paused);
            this.emit('error', ErrorReason.EmptyResource, event);
        };

        this.audio.ontimeupdate = () => {
            this.emit('timeUpdate', {
                currentTime: this.audio.currentTime,
                duration: this.audio.duration,
            });
        };

        this.audio.onended = () => {
            this.setPlayerState(PlayerState.Paused);
            this.emit('ended', {
                currentTime: this.audio.currentTime,
                duration: this.audio.duration,
            });
        };

        this.audio.onvolumechange = () => {
            // 淡入淡出 / 内部改音量期间静默，避免 UI 音量条被中间值带着抖
            if (this._isFading || performance.now() < this._volumeSilentUntil) return;
            this.emit('volumeChange', this.audio.volume);
        };

        this.audio.onratechange = () => {
            this.emit('speedChange', this.audio.playbackRate);
        };
    }

    /** 释放当前音源（中止进行中的 fetch，销毁 HLS，回收 Blob URL）并使其异步结果失效 */
    private releaseSource(): void {
        this._sourceId++;
        this._fetchAbort?.abort();
        this._fetchAbort = null;
        this._sourcePending = false;
        this._playWhenReady = false;
        this._seekWhenReady = null;
        this._sourceFailed = false;
        this.destroyHls();
        this.revokeBlobUrl();
        this.audio.src = '';
        this.audio.removeAttribute('src');
    }

    // ─── 淡入淡出 ───

    /**
     * 页面变成隐藏（最小化 / 锁屏）时调用。
     * Chromium 对不可见页面直接停掉 requestAnimationFrame 调度，
     * 进行中的淡入淡出会停在半路（典型表现：最小化时自动切歌后完全没声音，
     * 切回窗口才恢复）。这里把音量一次性结算到终点，并补上完成回调。
     */
    private _onVisibilityChange = (): void => {
        if (document.visibilityState === 'hidden') {
            this.finishFade();
        }
    };

    /** 立即把进行中的淡入淡出结算到目标值（rAF 停摆时的兜底路径） */
    private finishFade(): void {
        if (!this._isFading || this._fadeTarget === null) return;
        const target = this._fadeTarget;
        const onDone = this._fadeOnDone;
        this._fadeTarget = null;
        this._fadeOnDone = null;
        this._fadeToken++;
        if (this._fadeRaf !== null) {
            cancelAnimationFrame(this._fadeRaf);
            this._fadeRaf = null;
        }
        if (this._fadeTimer !== null) {
            clearTimeout(this._fadeTimer);
            this._fadeTimer = null;
        }
        this._isFading = false;
        this.applyVolume(target);
        onDone?.();
    }

    /** 内部改音量：期间不向外抛 volumeChange（UI 音量条不应跟着淡入淡出抖动） */
    private applyVolume(volume: number): void {
        this._volumeSilentUntil = performance.now() + 120;
        this.audio.volume = Math.max(0, Math.min(1, volume));
    }

    /** 取消进行中的淡入淡出，并让旧回调失效 */
    private cancelFade(): void {
        this._fadeToken++;
        this._fadeTarget = null;
        this._fadeOnDone = null;
        if (this._fadeRaf !== null) {
            cancelAnimationFrame(this._fadeRaf);
            this._fadeRaf = null;
        }
        if (this._fadeTimer !== null) {
            clearTimeout(this._fadeTimer);
            this._fadeTimer = null;
        }
        this._isFading = false;
    }

    /** 把音量复位到用户设定值（切歌 / 暂停淡出结束后调用） */
    private restoreTargetVolume(): void {
        this.applyVolume(this._targetVolume);
    }

    /** 在 duration 毫秒内把音量线性过渡到 target */
    private fadeVolume(target: number, duration: number, onDone?: () => void): void {
        this.cancelFade();
        const token = this._fadeToken;
        const start = this.audio.volume;

        // 页面不可见时 rAF 不会调度：直接落值，否则音量会卡在起始值上
        if (
            document.visibilityState === 'hidden' ||
            duration <= 0 ||
            Math.abs(target - start) < 0.001
        ) {
            this.applyVolume(target);
            onDone?.();
            return;
        }

        const startAt = performance.now();
        this._isFading = true;
        this._fadeTarget = target;
        this._fadeOnDone = onDone ?? null;
        const step = (now: number) => {
            if (token !== this._fadeToken) return;
            const t = Math.min(1, (now - startAt) / duration);
            this.applyVolume(start + (target - start) * t);
            if (t < 1) {
                this._fadeRaf = requestAnimationFrame(step);
            } else {
                this._fadeRaf = null;
                this._isFading = false;
                this._fadeTarget = null;
                this._fadeOnDone = null;
                if (this._fadeTimer !== null) {
                    clearTimeout(this._fadeTimer);
                    this._fadeTimer = null;
                }
                onDone?.();
            }
        };
        this._fadeRaf = requestAnimationFrame(step);
        // 兜底：页面虽可见但被完全遮挡时 Chromium 同样会暂停渲染，rAF 不跑，
        // 光靠 rAF 会让音量停在起点。到点直接结算，保证一定有声。
        this._fadeTimer = setTimeout(
            () => {
                this._fadeTimer = null;
                if (token === this._fadeToken) this.finishFade();
            },
            duration + 200,
        );
    }

    /** 起播：从静音淡入到目标音量（避免上一首的音量残留造成爆音） */
    private startPlayback(): void {
        this.cancelFade();
        this.setPlayerState(PlayerState.Buffering);

        // 页面隐藏（最小化）时不做淡入：rAF 不调度，音量会永远停在 0 → 静默播放。
        // 直接给目标音量，保证后台自动切歌有声音。
        if (document.visibilityState === 'hidden') {
            this.applyVolume(this._targetVolume);
            this.audio.play().catch(() => {
                this.restoreTargetVolume();
            });
            return;
        }

        this.applyVolume(0);
        this.audio.play().catch(() => {
            // 播放没起来：恢复音量，避免下次真的播起来时没声音
            this.cancelFade();
            this.restoreTargetVolume();
        });
        this.fadeVolume(this._targetVolume, FADE_IN_MS);
    }

    private setPlayerState(state: PlayerState): void {
        if (this._playerState !== state) {
            this._playerState = state;
            this.emit('stateChange', state);
        }
    }

    // ─── HLS ───

    private initHls(): void {
        this.destroyHls();
        this.hls = new Hls();
        this.hls.attachMedia(this.audio);

        this.hls.on(Hls.Events.ERROR, (_event: any, data: any) => {
            if (data.fatal) {
                this._sourceFailed = true;
                this.emit('error', ErrorReason.EmptyResource, data);
            }
        });
    }

    private destroyHls(): void {
        if (this.hls) {
            this.hls.destroy();
            this.hls = null;
        }
    }

    private isHls(url: string): boolean {
        try {
            const pathname = new URL(url).pathname;
            return pathname.endsWith('.m3u8');
        } catch {
            return url.includes('.m3u8');
        }
    }

    private revokeBlobUrl(): void {
        if (this._currentBlobUrl) {
            URL.revokeObjectURL(this._currentBlobUrl);
            this._currentBlobUrl = null;
        }
    }

    /** 从 URL 的 userinfo 部分提取 Basic Auth 凭证 */
    private extractBasicAuth(url: string): { cleanUrl: string; authHeader?: string } {
        try {
            const parsed = new URL(url);
            if (parsed.username) {
                const auth =
                    'Basic ' +
                    btoa(
                        decodeURIComponent(parsed.username) +
                            ':' +
                            decodeURIComponent(parsed.password),
                    );
                parsed.username = '';
                parsed.password = '';
                return { cleanUrl: parsed.href, authHeader: auth };
            }
        } catch {
            /* not a valid URL, skip */
        }
        return { cleanUrl: url };
    }

    private buildHeaders(source: IPlugin.IMediaSourceResult): Record<string, string> | null {
        const headers: Record<string, string> = {};
        if (source.headers) {
            Object.assign(headers, source.headers);
        }
        if (source.userAgent) {
            headers['User-Agent'] = source.userAgent;
        }
        return Object.keys(headers).length > 0 ? headers : null;
    }
}

// ─── 工厂模式 ───

export type AudioControllerFactory = () => IAudioController;

const controllerFactories: Record<string, AudioControllerFactory> = {
    'web-audio': () => new WebAudioController(),
    // 未来：
    // 'mpv': () => new MpvAudioController(),
};

export function createAudioController(type = 'web-audio'): IAudioController {
    const factory = controllerFactories[type];
    if (!factory) throw new Error(`Unknown audio controller: ${type}`);
    return factory();
}
