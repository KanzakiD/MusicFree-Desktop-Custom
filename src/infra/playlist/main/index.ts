/**
 * playlist — 主进程层
 *
 * 职责：
 * - 歌单 CRUD、歌曲增删排序、星标远程歌单
 * - 播放队列持久化
 * - 导出歌单详情
 * - IPC 注册 + 事件广播
 */
import { ipcMain } from 'electron';
import { nanoid } from 'nanoid';
import { compositeKey } from '@common/mediaKey';
import i18n from '@infra/i18n/main';
import type { IWindowManager } from '@appTypes/main/windowManager';
import type { IDatabaseProvider } from '@appTypes/infra/database';
import type {
    ICreatePlaylistParams,
    IUpdatePlaylistParams,
    ILocalPlaylistMeta,
    ILocalPlaylistDetail,
    IMusicItemSlim,
    IAddMusicResult,
    IAddMusicOptions,
} from '@appTypes/infra/playlist';
import {
    IPC,
    MAX_MUSIC_PER_PLAYLIST,
    MAX_QUEUE_SIZE,
    DEFAULT_FAVORITE_PLAYLIST_ID,
    PLAY_QUEUE_PLAYLIST_ID,
    DOWNLOADED_PLAYLIST_ID,
    type IPlaylistEvent,
} from '../common/constant';
import { createQueries, type IPlaylistQueries } from './queries';
import { registerLegacyOrderFix } from './legacyOrderFix';
import { musicItemArtwork, musicItemRaw, withShownArtwork } from '@common/musicItemToSlim';
import { safeStringify, safeParse } from '@common/safeSerialize';
import type { IBackupProvider, IBackupPlaylist, RestoreMode } from '@appTypes/infra/backup';

class PlaylistManager {
    private isSetup = false;
    private db!: IDatabaseProvider;
    private queries!: IPlaylistQueries;
    private windowManager!: IWindowManager;
    /** 歌单变更回调（云同步用来触发自动上传） */
    private onChanged?: () => void;
    private orphanCleanupTimer: ReturnType<typeof setTimeout> | null = null;

    public setup(deps: {
        db: IDatabaseProvider;
        windowManager: IWindowManager;
        /** 歌单有变更时回调（云同步的自动上传靠它） */
        onChanged?: () => void;
    }) {
        if (this.isSetup) return;

        this.db = deps.db;
        this.onChanged = deps.onChanged;
        const db = deps.db.getDatabase();
        this.queries = createQueries(db);
        this.windowManager = deps.windowManager;

        this.ensureDefaultPlaylist();
        this.ensurePlayQueuePlaylist();
        this.ensureDownloadedPlaylist();

        this.registerIpcHandlers();

        this.isSetup = true;
    }

    /** 清理资源 */
    public dispose() {
        if (this.orphanCleanupTimer) {
            clearTimeout(this.orphanCleanupTimer);
            this.queries.cleanOrphanMusic.run();
            this.orphanCleanupTimer = null;
        }
    }

    // ─── 主进程内部公开方法（供 downloadManager 等模块通过 DI 调用） ───

    /**
     * 将歌曲添加到指定歌单（插入 relation；music_items 只补缺，规则见 fillMusicItemRow）。
     * 主进程内部调用，不通过 IPC。
     * 调用方（下载完成登记）传入的是任务开始时的快照，覆盖会把期间别处更新的资料和封面改回旧值。
     */
    public addMusicToPlaylist(
        musicItem: IMusic.IMusicItem | IMusicItemSlim,
        playlistId: string,
    ): void {
        const db = this.db.getDatabase();
        db.transaction(() => {
            const minOrder = (this.queries.getMinSortOrder.get(playlistId) as any).minOrder;
            const sid = String(musicItem.id);
            const now = Date.now();

            this.queries.upsertMusicItem.run(
                fillMusicItemRow(
                    musicItem,
                    this.queries.getMusicItemRow.get(musicItem.platform, sid) as
                        IStoredMusicRow | undefined,
                ),
            );
            this.queries.insertRelation.run({
                sheetId: playlistId,
                platform: musicItem.platform,
                musicId: sid,
                sortOrder: minOrder - 1,
                addedAt: now,
            });
            // 重新加回来时清墓碑，否则另一端会照着墓碑把它删掉
            this.clearTombstones([{ platform: musicItem.platform, id: sid }]);
        })();
        this.broadcastPlaylistEvent({ origin: 'internal', sheetId: playlistId });
    }

    /**
     * 从指定歌单移除歌曲。
     * 主进程内部调用，不通过 IPC。
     */
    public removeMusicFromPlaylist(platform: string, musicId: string, playlistId: string): void {
        this.queries.removeRelation.run({
            sheetId: playlistId,
            platform,
            musicId: String(musicId),
        });
        // 云同步：只有从用户歌单删除才算「主动删歌」；
        // 播放队列 / 已下载属于系统歌单，删掉不写墓碑
        if (playlistId !== PLAY_QUEUE_PLAYLIST_ID && playlistId !== DOWNLOADED_PLAYLIST_ID) {
            this.recordTombstones([{ platform, id: musicId }]);
        }
        this.scheduleOrphanCleanup();
        this.broadcastPlaylistEvent({ origin: 'internal', sheetId: playlistId });
    }


    /**
     * 返回 downloadManager 所需的 DI 适配器。
     * 封装了对 __downloaded__ 歌单的 addMusicToPlaylist / removeMusicFromPlaylist 调用。
     */
    public getDownloadedPlaylistProvider() {
        return {
            addMusicToDownloaded: (musicItem: IMusic.IMusicItem) => {
                this.addMusicToPlaylist(musicItem, DOWNLOADED_PLAYLIST_ID);
            },
            removeFromDownloaded: (platform: string, musicId: string) => {
                this.removeMusicFromPlaylist(platform, musicId, DOWNLOADED_PLAYLIST_ID);
            },
        };
    }

    /**
     * 返回 downloadManager 所需的歌曲完整数据查询适配器。
     * 用于将 slim 对象解析为完整 raw JSON。
     */
    public getMusicItemProvider() {
        return {
            getRawMusicItem: (platform: string, id: string): IMusic.IMusicItem | null => {
                const row = this.queries.getMusicItemRaw.get(platform, id) as
                    { raw: string | null } | undefined;
                return row?.raw ? safeParse<IMusic.IMusicItem>(row.raw) : null;
            },
        };
    }

    /**
     * 返回 backup 模块所需的 DI 适配器。
     * 封装了歌单导出和导入操作，主进程内直接调用，不经 IPC。
     */
    public getBackupProvider(): IBackupProvider {
        return {
            /** 获取所有可导出歌单的元数据（排除 system 类型） */
            getExportablePlaylists: (): Array<{ id: string; title: string }> => {
                return (this.queries.getAllPlaylists.all() as ILocalPlaylistMeta[]).filter(
                    (s) => s.type !== 'system',
                );
            },

            /**
             * 获取指定歌单的曲目标识序列（platform\0id），用于云同步比对。
             * 只读两列，不解析 raw——1785 首约 1ms。
             */
            getPlaylistKeys: (playlistId: string): string[] => {
                const rows = this.queries.getPlaylistKeys.all(playlistId) as Array<{
                    platform: string;
                    musicId: string;
                }>;
                return rows.map((row) => compositeKey(row.platform, String(row.musicId)));
            },

            /** 云同步用：读取全部删除墓碑 */
            getTombstones: (): Array<{
                platform: string;
                musicId: string;
                deletedAt: number;
            }> => {
                return this.queries.getTombstones.all() as Array<{
                    platform: string;
                    musicId: string;
                    deletedAt: number;
                }>;
            },

            /** 云同步用：清理早于指定时间的墓碑 */
            cleanExpiredTombstones: (before: number): void => {
                this.queries.cleanExpiredTombstones.run({ before });
                this.queries.cleanExpiredSheetTombstones.run({ before });
            },

            /** 云同步用：读取被删掉的歌单 id */
            getSheetTombstones: (): Array<{ sheetId: string; deletedAt: number }> => {
                return this.queries.getSheetTombstones.all() as Array<{
                    sheetId: string;
                    deletedAt: number;
                }>;
            },

            /** 获取指定歌单内全量数据；没有完整数据的 slim 条目用展示字段导出，不丢歌 */
            getPlaylistMusicRaw: (playlistId: string): IMusic.IMusicItem[] => {
                const rows = this.queries.getPlaylistMusicRaw.all(playlistId) as Array<
                    IMusicItemSlim & { raw: string | null }
                >;
                return rows.map(({ raw, ...slim }) => {
                    const full = raw ? safeParse<IMusic.IMusicItem>(raw) : null;
                    return full ? withShownArtwork(full, slim.artwork) : slimToMusicItem(slim);
                });
            },

            /**
             * 导入歌单数据。整个操作在单一 SQLite 事务中完成。
             * @param playlists - 待导入的歌单数组
             * @param mode - 'append' | 'overwrite'
             * @param onProgress - 进度回调（按歌单粒度）
             * @param options.preserveIds - 保留备份里的歌单 id（云同步用；默认 false，
             *   备份恢复仍按原行为生成新 id，避免影响 R2 与本地备份的既有逻辑）
             */
            importPlaylists: (
                playlists: IBackupPlaylist[],
                mode: RestoreMode,
                onProgress?: (current: number, total: number, playlistTitle: string) => void,
                options?: { preserveIds?: boolean },
            ): { sheetsCount: number; songsCount: number } => {
                const db = this.db.getDatabase();
                let totalSongs = 0;

                // overwrite 清理在单独事务中执行
                if (mode === 'overwrite') {
                    db.transaction(() => {
                        const userPlaylists = (
                            this.queries.getAllPlaylists.all() as ILocalPlaylistMeta[]
                        ).filter(
                            (s) => s.type !== 'system' && s.id !== DEFAULT_FAVORITE_PLAYLIST_ID,
                        );
                        for (const playlist of userPlaylists) {
                            this.queries.clearPlaylistRelations.run(playlist.id);
                            this.queries.deletePlaylist.run(playlist.id);
                        }
                        this.queries.clearPlaylistRelations.run(DEFAULT_FAVORITE_PLAYLIST_ID);
                    })();
                }

                // 按歌单粒度拆分事务，让进度事件能实时到达 renderer
                for (let i = 0; i < playlists.length; i++) {
                    const playlist = playlists[i];
                    onProgress?.(i + 1, playlists.length, playlist.title);

                    db.transaction(() => {
                        let targetPlaylistId: string;

                        if (playlist.id === DEFAULT_FAVORITE_PLAYLIST_ID) {
                            targetPlaylistId = DEFAULT_FAVORITE_PLAYLIST_ID;
                        } else if (
                            options?.preserveIds &&
                            playlist.id &&
                            !(this.queries.getAllPlaylists.all() as ILocalPlaylistMeta[]).some(
                                (existing) => existing.id === playlist.id,
                            )
                        ) {
                            // 云同步：沿用远端歌单 id，否则每次合并都会生成新 id，
                            // 下一轮比对就会把同一个歌单当成「云端有、本地没有」而重复创建
                            targetPlaylistId = playlist.id;
                            this.queries.insertPlaylist.run({
                                id: targetPlaylistId,
                                title: playlist.title,
                                artwork: null,
                                description: null,
                                type: 'user',
                                folderPath: null,
                                sortOrder: 0,
                                createdAt: Date.now(),
                                updatedAt: Date.now(),
                            });
                        } else {
                            targetPlaylistId = nanoid();
                            this.queries.insertPlaylist.run({
                                id: targetPlaylistId,
                                title: playlist.title,
                                artwork: null,
                                description: null,
                                type: 'user',
                                folderPath: null,
                                sortOrder: 0,
                                createdAt: Date.now(),
                                updatedAt: Date.now(),
                            });
                        }

                        let maxOrder = (this.queries.getMaxSortOrder.get(targetPlaylistId) as any)
                            .maxOrder;
                        const now = Date.now();
                        for (const item of playlist.musicList) {
                            const sid = String(item.id);
                            const merged = mergeRestoredItem(
                                { ...item, id: sid },
                                this.queries.getMusicItemRow.get(item.platform, sid) as
                                    IStoredMusicRow | undefined,
                            );
                            this.queries.upsertMusicItem.run({
                                platform: item.platform,
                                id: sid,
                                title: merged.title ?? '',
                                artist: merged.artist ?? '',
                                album: merged.album ?? '',
                                duration: merged.duration ?? null,
                                artwork: merged.artwork ?? null,
                                raw: safeStringify(merged),
                            });
                            this.queries.insertRelation.run({
                                sheetId: targetPlaylistId,
                                platform: item.platform,
                                musicId: sid,
                                sortOrder: ++maxOrder,
                                addedAt: now,
                            });
                            // 备份里恢复回来的歌，清掉对应墓碑（用户重新要了它）
                            this.queries.deleteTombstone.run({
                                platform: item.platform,
                                musicId: sid,
                            });
                        }
                        totalSongs += playlist.musicList.length;
                    })();
                }

                this.scheduleOrphanCleanup();
                this.broadcastPlaylistEvent({ origin: 'internal' });

                return { sheetsCount: playlists.length, songsCount: totalSongs };
            },
        };
    }

    /**
     * 记删除墓碑（云同步用）。
     * 同步时据此区分「本地主动删除」和「另一端新增」，否则删掉的歌会被补齐回来。
     */
    private recordTombstones(items: Array<{ platform: string; id: string | number }>): void {
        const now = Date.now();
        const write = this.db.getDatabase().transaction(() => {
            for (const item of items) {
                this.queries.upsertTombstone.run({
                    platform: item.platform,
                    musicId: String(item.id),
                    deletedAt: now,
                });
            }
        });
        write();
    }

    /**
     * 云同步：清掉整单墓碑。
     * 同 id 的歌单被重新创建时调用，否则另一端会照着墓碑把这个歌单删掉。
     */
    private clearSheetTombstone(sheetId: string): void {
        this.queries.deleteSheetTombstone.run({ sheetId });
    }

    /** 歌曲重新加入歌单时清掉墓碑，避免另一端照着墓碑把它误删 */
    private clearTombstones(items: Array<{ platform: string; id: string | number }>): void {
        for (const item of items) {
            this.queries.deleteTombstone.run({
                platform: item.platform,
                musicId: String(item.id),
            });
        }
    }

    private registerIpcHandlers() {
        // ─── 歌单 CRUD ────────────────────────

        ipcMain.handle(IPC.GET_ALL_PLAYLISTS, (): ILocalPlaylistMeta[] => {
            return (this.queries.getAllPlaylists.all() as ILocalPlaylistMeta[]).filter(
                (s) => s.type !== 'system',
            );
        });

        ipcMain.handle(
            IPC.GET_PLAYLIST_DETAIL,
            (_evt, playlistId: string): ILocalPlaylistDetail | null => {
                const playlist = this.queries.getPlaylistById.get(playlistId) as
                    ILocalPlaylistMeta | undefined;
                if (!playlist) return null;
                const musicList = this.queries.getPlaylistMusicSlim.all(playlistId);
                return { ...playlist, musicList } as ILocalPlaylistDetail;
            },
        );

        ipcMain.handle(
            IPC.CREATE_PLAYLIST,
            (_evt, params: ICreatePlaylistParams): ILocalPlaylistMeta => {
                const now = Date.now();
                const playlist = {
                    id: nanoid(),
                    title: params.title,
                    artwork: params.artwork ?? null,
                    description: params.description ?? null,
                    type: params.type ?? 'user',
                    folderPath: params.folderPath ?? null,
                    sortOrder: 0,
                    createdAt: now,
                    updatedAt: now,
                };
                this.queries.insertPlaylist.run(playlist);
                // 同 id 的歌单被重新建出来，清掉旧的整单墓碑
                this.clearSheetTombstone(playlist.id);
                this.broadcastPlaylistEvent({ origin: 'user' });
                return { ...playlist, worksNum: 0, latestArtwork: null } as ILocalPlaylistMeta;
            },
        );

        ipcMain.handle(IPC.DELETE_PLAYLIST, (_evt, playlistId: string) => {
            if (playlistId === DEFAULT_FAVORITE_PLAYLIST_ID) {
                throw new Error(i18n.t('playlist.cannot_delete_favorite'));
            }
            if (playlistId === PLAY_QUEUE_PLAYLIST_ID) {
                throw new Error(i18n.t('playlist.cannot_delete_system'));
            }
            this.queries.clearPlaylistRelations.run(playlistId);
            this.queries.deletePlaylist.run(playlistId);
            // 云同步：记住整个歌单被删了，否则另一端还留着的同名歌单会被重新上传回来
            this.queries.upsertSheetTombstone.run({
                sheetId: playlistId,
                deletedAt: Date.now(),
            });
            this.scheduleOrphanCleanup();
            this.broadcastPlaylistEvent({ origin: 'user' });
        });

        ipcMain.handle(IPC.UPDATE_PLAYLIST, (_evt, params: IUpdatePlaylistParams) => {
            const existing = this.queries.getPlaylistById.get(params.id) as
                Record<string, unknown> | undefined;
            if (!existing) return;

            this.queries.updatePlaylist.run({
                id: params.id,
                title: params.title ?? existing.title,
                artwork: params.artwork ?? existing.artwork,
                description: params.description ?? existing.description,
                sortOrder: params.sortOrder ?? existing.sort_order,
                updatedAt: Date.now(),
            });
            this.broadcastPlaylistEvent({ origin: 'user' });
        });

        ipcMain.handle(IPC.CLEAR_PLAYLIST, (_evt, playlistId: string) => {
            const db = this.db.getDatabase();
            db.transaction(() => {
                // 清空前先记墓碑：清掉的歌不能再被云端补回来
                if (
                    playlistId !== PLAY_QUEUE_PLAYLIST_ID &&
                    playlistId !== DOWNLOADED_PLAYLIST_ID
                ) {
                    const keys = this.queries.getPlaylistKeys.all(playlistId) as Array<{
                        platform: string;
                        musicId: string;
                    }>;
                    const deletedAt = Date.now();
                    for (const row of keys) {
                        this.queries.upsertTombstone.run({
                            platform: row.platform,
                            musicId: String(row.musicId),
                            deletedAt,
                        });
                    }
                }
                this.queries.clearPlaylistRelations.run(playlistId);
            })();
            this.scheduleOrphanCleanup();
            this.broadcastPlaylistEvent({ origin: 'user', sheetId: playlistId });
        });

        // ─── 歌曲操作 ────────────────────────

        ipcMain.handle(
            IPC.ADD_MUSIC,
            (
                _evt,
                playlistId: string,
                musicItems: Array<IMusic.IMusicItem | IMusicItemSlim>,
                options?: IAddMusicOptions,
            ): IAddMusicResult => {
                const currentCount = (this.queries.getPlaylistMusicCount.get(playlistId) as any)
                    .count;
                const remaining = MAX_MUSIC_PER_PLAYLIST - currentCount;
                // 歌单已满：一首都不写入，由调用方按 truncated 提示
                if (remaining <= 0) {
                    return { added: 0, truncated: musicItems.length };
                }
                const toAdd = musicItems.slice(0, remaining);

                const db = this.db.getDatabase();
                // 同一批里每一条都没传封面的歌：封面为 null 时 upsert 保留库里的值，写完后查出来告诉渲染层
                const keyOf = (item: IMusic.IMusicItem | IMusicItemSlim) =>
                    `${item.platform}\0${String(item.id)}`;
                const artworkCandidates = new Map<string, { platform: string; id: string }>();
                for (const item of options?.reportArtworks ? toAdd : []) {
                    if (musicItemArtwork(item) === null) {
                        artworkCandidates.set(keyOf(item), {
                            platform: item.platform,
                            id: String(item.id),
                        });
                    }
                }
                if (artworkCandidates.size > 0) {
                    for (const item of toAdd) {
                        // 显式传入的封面（含空串）会写入库里，渲染层已知
                        if (musicItemArtwork(item) !== null) artworkCandidates.delete(keyOf(item));
                    }
                }
                const keptArtworks: NonNullable<IAddMusicResult['keptArtworks']> = [];
                const addMany = db.transaction(
                    (items: Array<IMusic.IMusicItem | IMusicItemSlim>) => {
                        const minOrder = (this.queries.getMinSortOrder.get(playlistId) as any)
                            .minOrder;
                        const startOrder = minOrder - items.length;
                        const now = Date.now();
                        for (let i = 0; i < items.length; i++) {
                            const item = items[i];
                            const sid = String(item.id);
                            this.queries.upsertMusicItem.run(toMusicItemRow(item));
                            this.queries.insertRelation.run({
                                sheetId: playlistId,
                                platform: item.platform,
                                musicId: sid,
                                sortOrder: startOrder + i,
                                addedAt: now,
                            });
                            // 重新加回来时清墓碑
                            this.queries.deleteTombstone.run({
                                platform: item.platform,
                                musicId: sid,
                            });
                        }
                        for (const { platform, id } of artworkCandidates.values()) {
                            const row = this.queries.getMusicItemArtwork.get(platform, id) as
                                { artwork: string | null } | undefined;
                            // 空串也是库里的值（upsert 只在 null 时保留原值），同样返回
                            if (row && row.artwork !== null) {
                                keptArtworks.push({ platform, id, artwork: row.artwork });
                            }
                        }
                    },
                );
                addMany(toAdd);
                this.broadcastPlaylistEvent({ origin: 'user', sheetId: playlistId });

                return {
                    added: toAdd.length,
                    truncated: musicItems.length - toAdd.length,
                    ...(keptArtworks.length > 0 && { keptArtworks }),
                };
            },
        );

        ipcMain.handle(
            IPC.REMOVE_MUSIC,
            (_evt, playlistId: string, musicBases: IMedia.IMediaBase[]) => {
                const db = this.db.getDatabase();
                const removeMany = db.transaction((items: IMedia.IMediaBase[]) => {
                    for (const item of items) {
                        this.queries.removeRelation.run({
                            sheetId: playlistId,
                            platform: item.platform,
                            musicId: String(item.id),
                        });
                    }
                    // 云同步：从用户歌单主动移除才记墓碑
                    if (
                        playlistId !== PLAY_QUEUE_PLAYLIST_ID &&
                        playlistId !== DOWNLOADED_PLAYLIST_ID
                    ) {
                        const deletedAt = Date.now();
                        for (const item of items) {
                            this.queries.upsertTombstone.run({
                                platform: item.platform,
                                musicId: String(item.id),
                                deletedAt,
                            });
                        }
                    }
                });
                removeMany(musicBases);
                this.scheduleOrphanCleanup();
                this.broadcastPlaylistEvent({ origin: 'user', sheetId: playlistId });
            },
        );

        ipcMain.handle(IPC.REMOVE_FROM_ALL_PLAYLISTS, (_evt, musicBases: IMedia.IMediaBase[]) => {
            const db = this.db.getDatabase();
            db.transaction(() => {
                const deletedAt = Date.now();
                for (const item of musicBases) {
                    this.queries.removeFromAllPlaylists.run({
                        platform: item.platform,
                        musicId: String(item.id),
                        excludeSheetId: PLAY_QUEUE_PLAYLIST_ID,
                    });
                    // 删除本地文件也是主动删歌，记墓碑防止被云端补回
                    this.queries.upsertTombstone.run({
                        platform: item.platform,
                        musicId: String(item.id),
                        deletedAt,
                    });
                }
            })();
            this.scheduleOrphanCleanup();
            this.broadcastPlaylistEvent({ origin: 'user' });
        });

        ipcMain.handle(
            IPC.UPDATE_MUSIC_ORDER,
            (_evt, playlistId: string, orderedKeys: IMedia.IMediaBase[]) => {
                const db = this.db.getDatabase();
                const reorder = db.transaction((keys: IMedia.IMediaBase[]) => {
                    for (let i = 0; i < keys.length; i++) {
                        this.queries.updateRelationOrder.run({
                            sheetId: playlistId,
                            platform: keys[i].platform,
                            musicId: String(keys[i].id),
                            sortOrder: i,
                        });
                    }
                });
                reorder(orderedKeys);
            },
        );

        registerLegacyOrderFix(this.db, this.queries, (e) => this.broadcastPlaylistEvent(e));
        ipcMain.handle(
            IPC.GET_RAW_MUSIC_ITEM,
            (_evt, platform: string, id: string): IMusic.IMusicItem | null => {
                const row = this.queries.getMusicItemRaw.get(platform, id) as
                    { raw: string } | undefined;
                return row ? JSON.parse(row.raw) : null;
            },
        );

        ipcMain.handle(
            IPC.GET_RAW_MUSIC_ITEMS,
            (_evt, keys: IMedia.IMediaBase[]): IMusic.IMusicItem[] => {
                const results: IMusic.IMusicItem[] = [];
                for (const k of keys) {
                    const row = this.queries.getMusicItemRaw.get(k.platform, k.id) as
                        { raw: string } | undefined;
                    if (row) {
                        results.push(JSON.parse(row.raw));
                    }
                }
                return results;
            },
        );

        // ─── 星标远程歌单 ────────────────────

        ipcMain.handle(IPC.GET_STARRED_PLAYLISTS, () => {
            return this.queries.getAllStarredPlaylists.all();
        });

        ipcMain.handle(IPC.STAR_PLAYLIST, (_evt, playlist: IMusic.IPlaylistItem) => {
            this.queries.insertStarredPlaylist.run({
                platform: playlist.platform,
                id: String(playlist.id),
                title: playlist.title ?? null,
                artwork: playlist.artwork ?? null,
                raw: JSON.stringify(playlist),
                sortOrder: 0,
                starredAt: Date.now(),
            });
        });

        ipcMain.handle(IPC.UNSTAR_PLAYLIST, (_evt, platform: string, id: string) => {
            this.queries.deleteStarredPlaylist.run({ platform, id });
        });

        ipcMain.handle(IPC.SET_STARRED_ORDER, (_evt, orderedKeys: IMedia.IMediaBase[]) => {
            const db = this.db.getDatabase();
            const reorder = db.transaction((keys: IMedia.IMediaBase[]) => {
                for (let i = 0; i < keys.length; i++) {
                    this.queries.updateStarredOrder.run({
                        platform: keys[i].platform,
                        id: String(keys[i].id),
                        sortOrder: i,
                    });
                }
            });
            reorder(orderedKeys);
        });

        // ─── 播放队列 ────────────────────────

        ipcMain.handle(IPC.PLAY_QUEUE_GET_ALL, () => {
            return this.queries.getPlaylistMusicSlim.all(PLAY_QUEUE_PLAYLIST_ID);
        });

        ipcMain.handle(
            IPC.PLAY_QUEUE_SET,
            (_evt, items: IMusic.IMusicItem[], fromPlaylistId?: string) => {
                const db = this.db.getDatabase();
                db.transaction(() => {
                    this.queries.clearPlaylistRelations.run(PLAY_QUEUE_PLAYLIST_ID);

                    if (fromPlaylistId) {
                        // 性能优化：直接从源歌单复制 relation
                        this.queries.copyRelationsToQueue.run({
                            queueId: PLAY_QUEUE_PLAYLIST_ID,
                            fromSheetId: fromPlaylistId,
                            addedAt: Date.now(),
                        });
                    } else {
                        const now = Date.now();
                        const toAdd = items.slice(0, MAX_QUEUE_SIZE);
                        for (let i = 0; i < toAdd.length; i++) {
                            const item = toAdd[i];
                            const sid = String(item.id);
                            this.queries.upsertMusicItem.run(toMusicItemRow(item));
                            this.queries.insertRelation.run({
                                sheetId: PLAY_QUEUE_PLAYLIST_ID,
                                platform: item.platform,
                                musicId: sid,
                                sortOrder: i,
                                addedAt: now,
                            });
                        }
                    }
                })();
                this.scheduleOrphanCleanup();
            },
        );

        ipcMain.handle(
            IPC.PLAY_QUEUE_ADD,
            (_evt, items: IMusic.IMusicItem[], afterIndex: number) => {
                const db = this.db.getDatabase();
                db.transaction(() => {
                    const now = Date.now();
                    const count = items.length;

                    // 1. 去重：移除队列中已存在的同名歌曲（与 renderer 内存去重一致）
                    for (const item of items) {
                        this.queries.removeRelation.run({
                            sheetId: PLAY_QUEUE_PLAYLIST_ID,
                            platform: item.platform,
                            musicId: String(item.id),
                        });
                    }

                    // 2. 确定插入点：afterIndex 是去重后数组中的位置
                    const pivot = this.queries.getSortOrderAtPosition.get(
                        PLAY_QUEUE_PLAYLIST_ID,
                        afterIndex,
                    ) as { sortOrder: number } | undefined;

                    let startOrder: number;
                    if (pivot) {
                        // 将 afterIndex 及之后的歌曲后移 count 个位置，腾出空间
                        this.queries.shiftRelationsAfter.run({
                            sheetId: PLAY_QUEUE_PLAYLIST_ID,
                            pivotOrder: pivot.sortOrder,
                            count,
                        });
                        startOrder = pivot.sortOrder;
                    } else {
                        // afterIndex 超出范围 → 追加到末尾
                        startOrder =
                            (this.queries.getMaxSortOrder.get(PLAY_QUEUE_PLAYLIST_ID) as any)
                                .maxOrder + 1;
                    }

                    // 3. 在腾出的空位插入新歌曲
                    for (let i = 0; i < count; i++) {
                        const item = items[i];
                        const sid = String(item.id);
                        this.queries.upsertMusicItem.run(toMusicItemRow(item));
                        this.queries.insertRelation.run({
                            sheetId: PLAY_QUEUE_PLAYLIST_ID,
                            platform: item.platform,
                            musicId: sid,
                            sortOrder: startOrder + i,
                            addedAt: now,
                        });
                    }
                })();
            },
        );

        ipcMain.handle(IPC.PLAY_QUEUE_REMOVE, (_evt, musicBases: IMedia.IMediaBase[]) => {
            const db = this.db.getDatabase();
            db.transaction(() => {
                for (const item of musicBases) {
                    this.queries.removeRelation.run({
                        sheetId: PLAY_QUEUE_PLAYLIST_ID,
                        platform: item.platform,
                        musicId: String(item.id),
                    });
                }
            })();
            this.scheduleOrphanCleanup();
        });

        ipcMain.handle(IPC.PLAY_QUEUE_CLEAR, () => {
            this.queries.clearPlaylistRelations.run(PLAY_QUEUE_PLAYLIST_ID);
            this.scheduleOrphanCleanup();
        });

        /**
         * 原地替换队列中的某一首（自动换源用）：
         * 保留原 sort_order，只把 platform + music_id 换成新音源。
         */
        ipcMain.handle(
            IPC.PLAY_QUEUE_REPLACE,
            (_evt, oldBase: IMedia.IMediaBase, newItem: IMusic.IMusicItem) => {
                const db = this.db.getDatabase();
                db.transaction(() => {
                    const oldRow = this.queries.getRelationSortOrder.get(
                        PLAY_QUEUE_PLAYLIST_ID,
                        oldBase.platform,
                        String(oldBase.id),
                    ) as { sortOrder: number } | undefined;

                    this.queries.removeRelation.run({
                        sheetId: PLAY_QUEUE_PLAYLIST_ID,
                        platform: oldBase.platform,
                        musicId: String(oldBase.id),
                    });

                    this.queries.upsertMusicItem.run(toMusicItemRow(newItem));
                    this.queries.insertRelation.run({
                        sheetId: PLAY_QUEUE_PLAYLIST_ID,
                        platform: newItem.platform,
                        musicId: String(newItem.id),
                        sortOrder:
                            oldRow?.sortOrder ??
                            (this.queries.getMaxSortOrder.get(PLAY_QUEUE_PLAYLIST_ID) as any)
                                .maxOrder + 1,
                        addedAt: Date.now(),
                    });
                })();
                this.scheduleOrphanCleanup();
            },
        );

        /**
         * 换源成功后把歌单里的旧条目原地换成新音源（保留排序）。
         * 排除播放队列（队列由 trackPlayer 自行替换）与已下载歌单。
         * 返回实际被替换的歌单数量。
         */
        ipcMain.handle(
            IPC.REPLACE_MUSIC_IN_SHEETS,
            (_evt, oldBase: IMedia.IMediaBase, newItem: IMusic.IMusicItem): number => {
                const db = this.db.getDatabase();
                let replaced = 0;
                db.transaction(() => {
                    const rows = this.queries.getSheetsContaining.all(
                        oldBase.platform,
                        String(oldBase.id),
                    ) as Array<{ sheetId: string }>;

                    for (const { sheetId } of rows) {
                        if (sheetId === PLAY_QUEUE_PLAYLIST_ID) continue;
                        if (sheetId === DOWNLOADED_PLAYLIST_ID) continue;

                        const sortRow = this.queries.getRelationSortOrder.get(
                            sheetId,
                            oldBase.platform,
                            String(oldBase.id),
                        ) as { sortOrder: number } | undefined;
                        if (!sortRow) continue;

                        // 该歌单已经有新音源 → 只删旧条目，避免同一首歌出现两次
                        const dup = this.queries.hasRelation.get(
                            sheetId,
                            newItem.platform,
                            String(newItem.id),
                        );
                        this.queries.removeRelation.run({
                            sheetId,
                            platform: oldBase.platform,
                            musicId: String(oldBase.id),
                        });
                        if (dup) continue;

                        this.queries.upsertMusicItem.run(toMusicItemRow(newItem));
                        this.queries.insertRelation.run({
                            sheetId,
                            platform: newItem.platform,
                            musicId: String(newItem.id),
                            sortOrder: sortRow.sortOrder,
                            addedAt: Date.now(),
                        });
                        replaced++;
                    }
                })();
                this.scheduleOrphanCleanup();
                if (replaced > 0) {
                    // renderer 没有做对应的乐观更新，用 internal 让它重新拉取列表
                    this.broadcastPlaylistEvent({ origin: 'internal' });
                }
                return replaced;
            },
        );
    }

    /** 确保 __downloaded__ 系统歌单存在 */
    private ensureDownloadedPlaylist() {
        const exists = this.queries.getPlaylistById.get(DOWNLOADED_PLAYLIST_ID);
        if (!exists) {
            this.queries.insertPlaylist.run({
                id: DOWNLOADED_PLAYLIST_ID,
                title: i18n.t('common.downloaded'),
                artwork: null,
                description: null,
                type: 'system',
                folderPath: null,
                sortOrder: -998,
                createdAt: Date.now(),
                updatedAt: Date.now(),
            });
        }
    }

    /** 确保默认收藏歌单存在 */
    private ensureDefaultPlaylist() {
        const exists = this.queries.getPlaylistById.get(DEFAULT_FAVORITE_PLAYLIST_ID);
        if (!exists) {
            this.queries.insertPlaylist.run({
                id: DEFAULT_FAVORITE_PLAYLIST_ID,
                title: i18n.t('media.default_favorite_sheet_name'),
                artwork: null,
                description: null,
                type: 'user',
                folderPath: null,
                sortOrder: -1, // 永远排第一
                createdAt: Date.now(),
                updatedAt: Date.now(),
            });
        }
    }

    /** 确保播放队列虚拟歌单存在 */
    private ensurePlayQueuePlaylist() {
        const exists = this.queries.getPlaylistById.get(PLAY_QUEUE_PLAYLIST_ID);
        if (!exists) {
            this.queries.insertPlaylist.run({
                id: PLAY_QUEUE_PLAYLIST_ID,
                title: i18n.t('playback.queue_title'),
                artwork: null,
                description: null,
                type: 'system',
                folderPath: null,
                sortOrder: -999, // 系统歌单，不参与排序
                createdAt: Date.now(),
                updatedAt: Date.now(),
            });
        }
    }

    /**
     * 广播 playlist 事件。
     * - origin: 'user' 表示 renderer 用户操作触发，乐观更新已处理 musicList；
     * - origin: 'internal' 表示 main 内部模块触发，renderer 需拉取 musicList。
     */
    private broadcastPlaylistEvent(event: IPlaylistEvent) {
        // 用户手动改的才通知云同步；系统内部搬运（例如清理）不算
        if (event.origin === 'user') this.onChanged?.();
        this.windowManager.broadcast(IPC.PLAYLIST_EVENT, event);
    }

    /** 延迟清理不被任何歌单引用的歌曲（避免频繁执行） */
    private scheduleOrphanCleanup() {
        if (this.orphanCleanupTimer) return;
        this.orphanCleanupTimer = setTimeout(() => {
            this.queries.cleanOrphanMusic.run();
            this.orphanCleanupTimer = null;
        }, 5000);
    }
}

/** 库里已有歌曲的一行 */
interface IStoredMusicRow {
    platform: string;
    id: string;
    title: string;
    artist: string;
    album: string;
    duration: number | null;
    artwork: string | null;
    raw: string | null;
}

/**
 * 恢复备份时一首歌最终写库的数据，展示列与完整数据都用这一份：
 * 以库里已有的完整数据为底，叠加备份曲目的字段；标题、歌手、专辑、时长、封面
 * 依次取备份、已有展示列、已有完整数据中第一个可用的值（备份里的空标题不算可用）；都没有时展示列写空串，完整数据里标题写空串、歌手和专辑不写。
 */
function mergeRestoredItem(item: IMusic.IMusicItem, existing?: IStoredMusicRow): IMusic.IMusicItem {
    const backup = item as unknown as Record<string, unknown>;
    const raw = existing ? parseRaw(existing.raw) : {};
    const columns = existing ? (existing as unknown as Record<string, unknown>) : {};
    const merged: Record<string, unknown> = { ...raw, ...backup };
    // 逐字段取第一个可用的值：备份 → 已有展示列（每次写入都会更新）→ 已有完整数据；库里的空值视为没有
    const existingSources = [columns, raw];
    for (const key of ['title', 'artist', 'album'] as const) {
        // 标题没有「已清空」的含义，备份里的空标题按没有处理
        const fromBackup = toRestorableText(backup[key]);
        const value =
            (key === 'title' && fromBackup !== null ? nonEmpty(fromBackup) : fromBackup) ??
            firstOf(existingSources, key, (v) => nonEmpty(toRestorableText(v)));
        // 标题是歌曲条目的必填字段，取不到时写空串
        if (value !== null) merged[key] = value;
        else if (key === 'title') merged[key] = '';
        else delete merged[key];
    }
    const duration =
        toRestorableDuration(backup.duration) ??
        firstOf(existingSources, 'duration', toRestorableDuration);
    if (duration === null) delete merged.duration;
    else merged.duration = duration;
    const artwork = firstOf([backup, ...existingSources], 'artwork', (v) =>
        typeof v === 'string' ? nonEmpty(v) : null,
    );
    if (artwork === null) delete merged.artwork;
    else merged.artwork = artwork;
    return merged as unknown as IMusic.IMusicItem;
}

function nonEmpty(value: string | null): string | null {
    return value !== null && value.trim() !== '' ? value : null;
}

function firstOf<T>(
    sources: Record<string, unknown>[],
    key: string,
    convert: (value: unknown) => T | null,
): T | null {
    for (const source of sources) {
        const value = convert(source[key]);
        if (value !== null) return value;
    }
    return null;
}

/** 已有歌曲的完整数据；没有或无法解析为对象时为空 */
function parseRaw(raw: string | null): Record<string, unknown> {
    const parsed = raw ? safeParse<unknown>(raw) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
}

function toRestorableText(value: unknown): string | null {
    if (typeof value === 'string') return value;
    return Number.isFinite(value) ? String(value) : null;
}

function toRestorableDuration(value: unknown): number | null {
    const duration = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
    return Number.isFinite(duration) ? (duration as number) : null;
}

/** 写入 music_items 的一行（四处常规写入共用；备份恢复写的是合并后的数据，另行处理） */
function toMusicItemRow(item: IMusic.IMusicItem | IMusicItemSlim) {
    return {
        platform: item.platform,
        id: String(item.id),
        title: item.title ?? '',
        artist: item.artist ?? '',
        album: item.album ?? '',
        duration: item.duration ?? null,
        artwork: musicItemArtwork(item),
        raw: musicItemRaw(item),
    };
}

/**
 * 下载完成登记时写库的一行：库里已有的内容都保留，只用传入的快照补缺。
 * 展示列为空（歌手、专辑为空串且完整数据里没有该字段，时长或封面为 NULL）时取快照，标题为空串时依次取完整数据里的标题、快照；
 * 完整数据逐字段补，已有的字段（含空串）不动，
 * 缺少的歌手、专辑，缺少或为空串的标题，缺少或为 null 的时长、封面取补缺后的展示列，与列表显示一致（文本列的空串只表示没有，不写入；封面列的空串是已清空，照写），其余取快照。
 * 标题没有「已清空」的含义，空串一律当作缺少。
 */
function fillMusicItemRow(item: IMusic.IMusicItem | IMusicItemSlim, existing?: IStoredMusicRow) {
    const row = toMusicItemRow(item);
    if (!existing) return row;
    const base = parseRaw(existing.raw);
    // 完整数据里有歌手、专辑字段时，展示列的空串是清空后的结果
    const text = (key: 'artist' | 'album') =>
        nonEmpty(existing[key]) ?? (key in base ? existing[key] : row[key]);
    const baseTitle = typeof base.title === 'string' ? nonEmpty(base.title) : null;
    const filled = {
        ...row,
        title: nonEmpty(existing.title) ?? baseTitle ?? row.title,
        artist: text('artist'),
        album: text('album'),
        duration: existing.duration ?? row.duration,
        artwork: existing.artwork ?? row.artwork,
    };
    if (!row.raw && Object.keys(base).length === 0) return { ...filled, raw: existing.raw };
    const merged: Record<string, unknown> = { ...parseRaw(row.raw), ...base };
    for (const key of ['title', 'artist', 'album', 'duration', 'artwork'] as const) {
        const value = filled[key];
        const missing =
            key === 'duration' || key === 'artwork'
                ? base[key] == null
                : key === 'title'
                  ? baseTitle === null
                  : !(key in base);
        if (missing && value !== null && (value !== '' || key === 'artwork')) merged[key] = value;
    }
    return { ...filled, raw: safeStringify(merged) };
}

/** slim 展示列 → 歌曲条目（空值字段省略） */
function slimToMusicItem(slim: IMusicItemSlim): IMusic.IMusicItem {
    const { duration, artwork, ...rest } = slim;
    return {
        ...rest,
        ...(duration != null ? { duration } : {}),
        ...(artwork != null ? { artwork } : {}),
    } as IMusic.IMusicItem;
}

const playlistManager = new PlaylistManager();
export default playlistManager;
