/**
 * playlist — Prepared Statements
 *
 * 封装所有 playlist 模块的预编译 SQL 语句。
 */
import type Database from 'better-sqlite3';

export function createQueries(db: Database.Database) {
    return {
        // ─── 歌单 ────────────────────────────

        getAllPlaylists: db.prepare(`
            SELECT s.*,
                   (SELECT COUNT(*) FROM sheet_music_relation r WHERE r.sheet_id = s.id) AS worksNum,
                   CASE WHEN s.artwork IS NOT NULL THEN NULL ELSE (
                       SELECT m.artwork
                       FROM music_items m
                       JOIN sheet_music_relation r ON m.platform = r.platform AND m.id = r.music_id
                       WHERE r.sheet_id = s.id AND m.artwork IS NOT NULL
                       ORDER BY r.added_at DESC
                       LIMIT 1
                   ) END AS latestArtwork
            FROM music_sheets s
            ORDER BY s.sort_order ASC, s.created_at DESC
        `),

        getPlaylistById: db.prepare(`
            SELECT s.*,
                   (SELECT COUNT(*) FROM sheet_music_relation r WHERE r.sheet_id = s.id) AS worksNum,
                   CASE WHEN s.artwork IS NOT NULL THEN NULL ELSE (
                       SELECT m.artwork
                       FROM music_items m
                       JOIN sheet_music_relation r ON m.platform = r.platform AND m.id = r.music_id
                       WHERE r.sheet_id = s.id AND m.artwork IS NOT NULL
                       ORDER BY r.added_at DESC
                       LIMIT 1
                   ) END AS latestArtwork
            FROM music_sheets s
            WHERE s.id = ?
        `),

        insertPlaylist: db.prepare(`
            INSERT INTO music_sheets (id, title, artwork, description, type, folder_path, sort_order, created_at, updated_at)
            VALUES (@id, @title, @artwork, @description, @type, @folderPath, @sortOrder, @createdAt, @updatedAt)
        `),

        deletePlaylist: db.prepare(`DELETE FROM music_sheets WHERE id = ?`),

        updatePlaylist: db.prepare(`
            UPDATE music_sheets SET title = @title, artwork = @artwork, description = @description,
                sort_order = @sortOrder, updated_at = @updatedAt
            WHERE id = @id
        `),

        // ─── 歌曲 ────────────────────────────

        upsertMusicItem: db.prepare(`
            INSERT INTO music_items (platform, id, title, artist, album, duration, artwork, raw)
            VALUES (@platform, @id, @title, @artist, @album, @duration, @artwork, @raw)
            ON CONFLICT(platform, id) DO UPDATE SET
                title = excluded.title,
                artist = excluded.artist,
                album = excluded.album,
                duration = excluded.duration,
                artwork = COALESCE(excluded.artwork, artwork),
                raw = COALESCE(excluded.raw, raw)
        `),

        /** 读取库里歌曲的封面 */
        getMusicItemArtwork: db.prepare(`
            SELECT artwork FROM music_items WHERE platform = ? AND id = ?
        `),

        /** 读取库里已有的同一首歌（展示列与完整数据），用于备份恢复与下载登记时的合并 */
        getMusicItemRow: db.prepare(`
            SELECT platform, CAST(id AS TEXT) AS id, title, artist, album, duration, artwork, raw
            FROM music_items WHERE platform = ? AND id = ?
        `),

        /** 全量加载歌单内歌曲（slim 列，不含 raw；含 $slim 标记供 upsert 判断） */
        getPlaylistMusicSlim: db.prepare(`
            SELECT m.platform, CAST(m.id AS TEXT) AS id, m.title, m.artist, m.album, m.duration, m.artwork,
                   1 AS "$slim"
            FROM music_items m
            JOIN sheet_music_relation r ON m.platform = r.platform AND m.id = r.music_id
            WHERE r.sheet_id = ?
            ORDER BY r.sort_order ASC
        `),

        /** 单条获取完整 raw JSON */
        getMusicItemRaw: db.prepare(`
            SELECT raw FROM music_items WHERE platform = ? AND id = ?
        `),

        getPlaylistMusicCount: db.prepare(`
            SELECT COUNT(*) AS count FROM sheet_music_relation WHERE sheet_id = ?
        `),

        // ─── 关联 ────────────────────────────

        insertRelation: db.prepare(`
            INSERT OR IGNORE INTO sheet_music_relation (sheet_id, platform, music_id, sort_order, added_at)
            VALUES (@sheetId, @platform, @musicId, @sortOrder, @addedAt)
        `),

        removeRelation: db.prepare(`
            DELETE FROM sheet_music_relation
            WHERE sheet_id = @sheetId AND platform = @platform AND music_id = @musicId
        `),

        clearPlaylistRelations: db.prepare(`
            DELETE FROM sheet_music_relation WHERE sheet_id = ?
        `),

        getMaxSortOrder: db.prepare(`
            SELECT COALESCE(MAX(sort_order), 0) AS maxOrder
            FROM sheet_music_relation WHERE sheet_id = ?
        `),

        getMinSortOrder: db.prepare(`
            SELECT COALESCE(MIN(sort_order), 0) AS minOrder
            FROM sheet_music_relation WHERE sheet_id = ?
        `),

        /** 更新关联的排序（单条） */
        updateRelationOrder: db.prepare(`
            UPDATE sheet_music_relation SET sort_order = @sortOrder
            WHERE sheet_id = @sheetId AND platform = @platform AND music_id = @musicId
        `),

        // ─── 星标远程歌单 ────────────────────

        getAllStarredPlaylists: db.prepare(`
            SELECT * FROM starred_sheets ORDER BY sort_order ASC, starred_at DESC
        `),

        insertStarredPlaylist: db.prepare(`
            INSERT OR REPLACE INTO starred_sheets (platform, id, title, artwork, raw, sort_order, starred_at)
            VALUES (@platform, @id, @title, @artwork, @raw, @sortOrder, @starredAt)
        `),

        deleteStarredPlaylist: db.prepare(`
            DELETE FROM starred_sheets WHERE platform = @platform AND id = @id
        `),

        updateStarredOrder: db.prepare(`
            UPDATE starred_sheets SET sort_order = @sortOrder WHERE platform = @platform AND id = @id
        `),

        // ─── 导出 ────────────────────────────

        /**
         * 某歌单内的曲目标识序列（云同步比对用）。
         * 只取两列、不碰 raw：1785 首约 1ms，而解析完整曲目要 5ms 以上。
         */
        getPlaylistKeys: db.prepare(`
            SELECT r.platform, CAST(r.music_id AS TEXT) AS musicId
            FROM sheet_music_relation r
            WHERE r.sheet_id = ?
            ORDER BY r.sort_order ASC
        `),

        /** 某歌单内全量歌曲（导出用）：raw 为空的 slim 条目带上展示列，由调用方补全 */
        getPlaylistMusicRaw: db.prepare(`
            SELECT m.raw, m.platform, CAST(m.id AS TEXT) AS id, m.title, m.artist, m.album,
                   m.duration, m.artwork
            FROM music_items m
            JOIN sheet_music_relation r ON m.platform = r.platform AND m.id = r.music_id
            WHERE r.sheet_id = ?
            ORDER BY r.sort_order ASC
        `),

        // ─── 孤儿清理 ────────────────────────

        /** 删除不被任何歌单引用的歌曲 */
        cleanOrphanMusic: db.prepare(`
            DELETE FROM music_items
            WHERE (platform, id) NOT IN (
                SELECT DISTINCT platform, music_id FROM sheet_music_relation
            )
        `),

        // ─── 播放队列 ───────────────────────

        /** 获取指定歌单中排在第 N 位（0-based）的 sort_order 值 */
        getSortOrderAtPosition: db.prepare(`
            SELECT sort_order AS sortOrder
            FROM sheet_music_relation
            WHERE sheet_id = ?
            ORDER BY sort_order ASC
            LIMIT 1 OFFSET ?
        `),

        /** 批量后移：将 sort_order >= @pivotOrder 的记录后移 @count 个位置 */
        shiftRelationsAfter: db.prepare(`
            UPDATE sheet_music_relation
            SET sort_order = sort_order + @count
            WHERE sheet_id = @sheetId AND sort_order >= @pivotOrder
        `),

        /** 从源歌单 relation 直接复制到播放队列（零数据传输优化） */
        copyRelationsToQueue: db.prepare(`
            INSERT INTO sheet_music_relation (sheet_id, platform, music_id, sort_order, added_at)
            SELECT @queueId, platform, music_id, sort_order, @addedAt
            FROM sheet_music_relation
            WHERE sheet_id = @fromSheetId
            ORDER BY sort_order ASC
        `),

        /** 从所有歌单中移除歌曲（排除播放队列，由 trackPlayer 自行管理） */
        removeFromAllPlaylists: db.prepare(`
            DELETE FROM sheet_music_relation
            WHERE platform = @platform AND music_id = @musicId
              AND sheet_id != @excludeSheetId
        `),

        // ─── 云同步删除墓碑 ──────────────────
        //
        // 只记录「用户主动删歌」，用于同步时区分「本地删除」与「另一端新增」。
        // 换源替换（REPLACE_MUSIC_IN_SHEETS）不写墓碑——那是替换不是删除。

        /** 记一条墓碑；同一首歌重复删除时更新删除时间 */
        upsertTombstone: db.prepare(`
            INSERT INTO cloud_sync_tombstone (platform, music_id, deleted_at)
            VALUES (@platform, @musicId, @deletedAt)
            ON CONFLICT(platform, music_id) DO UPDATE SET deleted_at = @deletedAt
        `),

        /** 批量记墓碑（清空歌单等场景） */
        upsertTombstones: db.prepare(`
            INSERT INTO cloud_sync_tombstone (platform, music_id, deleted_at)
            VALUES (@platform, @musicId, @deletedAt)
            ON CONFLICT(platform, music_id) DO UPDATE SET deleted_at = @deletedAt
        `),

        /** 同一首歌重新加回歌单时清掉墓碑，避免另一端被误删 */
        deleteTombstone: db.prepare(`
            DELETE FROM cloud_sync_tombstone
            WHERE platform = @platform AND music_id = @musicId
        `),

        /** 读全部墓碑（云同步比对用） */
        getTombstones: db.prepare(`
            SELECT platform, CAST(music_id AS TEXT) AS musicId, deleted_at AS deletedAt
            FROM cloud_sync_tombstone
        `),

        /** 清理过期墓碑：超过保留期的认为同步早已完成 */
        cleanExpiredTombstones: db.prepare(`
            DELETE FROM cloud_sync_tombstone WHERE deleted_at < @before
        `),

        /** 记一条歌单墓碑：用户删掉了整个歌单 */
        upsertSheetTombstone: db.prepare(`
            INSERT INTO cloud_sync_sheet_tombstone (sheet_id, deleted_at)
            VALUES (@sheetId, @deletedAt)
            ON CONFLICT(sheet_id) DO UPDATE SET deleted_at = @deletedAt
        `),

        /** 同 id 歌单重新建出来时清墓碑 */
        deleteSheetTombstone: db.prepare(`
            DELETE FROM cloud_sync_sheet_tombstone WHERE sheet_id = @sheetId
        `),

        /** 读全部歌单墓碑 */
        getSheetTombstones: db.prepare(`
            SELECT sheet_id AS sheetId, deleted_at AS deletedAt
            FROM cloud_sync_sheet_tombstone
        `),

        /** 清理过期歌单墓碑 */
        cleanExpiredSheetTombstones: db.prepare(`
            DELETE FROM cloud_sync_sheet_tombstone WHERE deleted_at < @before
        `),

        // ─── 换源写回 ────────────────────────

        /** 读取某条目在歌单中的排序值（不存在时为 undefined） */
        getRelationSortOrder: db.prepare(`
            SELECT sort_order AS sortOrder
            FROM sheet_music_relation
            WHERE sheet_id = ? AND platform = ? AND music_id = ?
        `),

        /** 某首歌曲被哪些歌单收录（可用于换源后批量写回） */
        getSheetsContaining: db.prepare(`
            SELECT sheet_id AS sheetId
            FROM sheet_music_relation
            WHERE platform = ? AND music_id = ?
        `),

        /** 判断某歌单是否已收录某首歌（换源写回前查重，避免新旧音源并存） */
        hasRelation: db.prepare(`
            SELECT 1 AS hit
            FROM sheet_music_relation
            WHERE sheet_id = ? AND platform = ? AND music_id = ?
        `),
    };
}

export type IPlaylistQueries = ReturnType<typeof createQueries>;

/**
 * 修正 1.0.0 迁移歌单顺序（一次性，见 legacyOrderFix）用到的读取查询，用到时再编译。
 * 改写复用 updateRelationOrder。
 */
export function createLegacyOrderQueries(db: Database.Database) {
    return {
        getRelationOrders: db.prepare(`
            SELECT platform, music_id AS musicId, sort_order AS sortOrder, added_at AS addedAt
            FROM sheet_music_relation
            WHERE sheet_id = ?
            ORDER BY sort_order ASC
        `),

        getPlaylistCreatedAt: db.prepare(`
            SELECT created_at AS createdAt FROM music_sheets WHERE id = ?
        `),
    };
}
