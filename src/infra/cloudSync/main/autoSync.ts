/**
 * cloudSync — 自动同步调度
 *
 * 两条线：
 *  1. 本地改完（增删歌 / 增删歌单）防抖 15 秒后上传 —— 只有「本地领先」或「有待推删除」才动
 *  2. 每 N 分钟拉一次对面变更 —— 云端领先才下载
 *
 * 真冲突（两边各有对方没有的）一律不自动处理，留给用户手动决定，
 * 免得把对面刚加的歌覆盖掉。
 */

import { AUTO_UPLOAD_DEBOUNCE_MS } from '../common/constant';

export interface IAutoSyncDeps {
    /** 当前是否已连接 */
    isConnected(): boolean;
    /** 自动同步开关 */
    isEnabled(): boolean;
    /** 定时拉取间隔（分钟） */
    intervalMinutes(): number;
    /** 是否正在同步（互斥） */
    isBusy(): boolean;
    /** 探一次：返回是否成功与分支 */
    probe(): Promise<{ success: boolean; branch?: ICloudSync.IConnectResult['branch'] }>;
    /** 执行同步 */
    run(mode: ICloudSync.SyncMode): Promise<unknown>;
}

export class AutoSyncScheduler {
    private uploadTimer: ReturnType<typeof setTimeout> | null = null;
    private pullTimer: ReturnType<typeof setInterval> | null = null;

    constructor(private readonly deps: IAutoSyncDeps) {}

    /** 本地变更：防抖后尝试上传 */
    public notifyLocalChange(): void {
        if (!this.deps.isConnected()) return; // 没连就等下次连接按分支处理
        if (!this.deps.isEnabled()) return;
        if (this.uploadTimer) clearTimeout(this.uploadTimer);
        this.uploadTimer = setTimeout(() => {
            this.uploadTimer = null;
            void this.upload();
        }, AUTO_UPLOAD_DEBOUNCE_MS);
    }

    /** 按当前配置重排定时拉取（设置改动后调用） */
    public restartPullLoop(): void {
        if (this.pullTimer) {
            clearInterval(this.pullTimer);
            this.pullTimer = null;
        }
        if (!this.deps.isEnabled()) return;

        const minutes = this.deps.intervalMinutes();
        const interval = (Number.isFinite(minutes) && minutes > 0 ? minutes : 30) * 60 * 1000;
        this.pullTimer = setInterval(() => {
            void this.pull();
        }, interval);
    }

    public dispose(): void {
        if (this.uploadTimer) {
            clearTimeout(this.uploadTimer);
            this.uploadTimer = null;
        }
        if (this.pullTimer) {
            clearInterval(this.pullTimer);
            this.pullTimer = null;
        }
    }

    /** 防抖到点：先探，再决定上传 / 推删除 */
    private async upload(): Promise<void> {
        if (!this.deps.isConnected() || this.deps.isBusy()) return;
        if (!this.deps.isEnabled()) return;

        const probe = await this.deps.probe();
        if (!probe.success) return; // 探测失败说明连接已断，已由上层处理

        try {
            if (probe.branch === 'pushDeletes') await this.deps.run('pushDeletes');
            else if (probe.branch === 'upload') await this.deps.run('upload');
            // identical / download / ask：不自动写入
        } catch {
            // 失败不打扰，下次变更或下一轮再试
        }
    }

    /** 定时拉取：云端领先就下，有待推删除就推 */
    private async pull(): Promise<void> {
        if (!this.deps.isConnected() || this.deps.isBusy()) return;
        if (!this.deps.isEnabled()) return;

        const probe = await this.deps.probe();
        if (!probe.success) return;

        try {
            if (probe.branch === 'download') await this.deps.run('download');
            else if (probe.branch === 'pushDeletes') await this.deps.run('pushDeletes');
        } catch {
            // 下一轮再试
        }
    }
}
