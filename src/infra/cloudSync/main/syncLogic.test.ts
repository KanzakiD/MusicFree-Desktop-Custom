import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { compareSheets, decideBranch, mergePlaylists } from './syncLogic';
import type { IBackupPlaylist } from '@appTypes/infra/backup';

const song = (platform: string, id: string, extra: Partial<IMusic.IMusicItem> = {}) =>
    ({ platform, id, title: `${platform}-${id}`, artist: '', ...extra }) as IMusic.IMusicItem;

const sheet = (id: string, list: IMusic.IMusicItem[]): IBackupPlaylist => ({
    id,
    title: `歌单${id}`,
    musicList: list,
});

describe('decideBranch 三种分支', () => {
    it('远端没有目录 → 全量上传', () => {
        assert.equal(decideBranch('noDir', 100), 'upload');
    });

    it('远端只有空目录 → 全量上传', () => {
        assert.equal(decideBranch('empty', 100), 'upload');
    });

    it('远端有备份、本地一首歌都没有 → 云端覆盖本地', () => {
        assert.equal(decideBranch('hasBackup', 0), 'download');
    });

    it('两边都有 → 交给用户选', () => {
        assert.equal(decideBranch('hasBackup', 1), 'ask');
    });
});

describe('mergePlaylists 合并规则', () => {
    it('云端曲目排在前面，本地独有追加在后', () => {
        const cloud = [sheet('favorite', [song('A', '1'), song('A', '2')])];
        const local = [sheet('favorite', [song('B', '3'), song('B', '4')])];
        const { sheets, stats } = mergePlaylists(cloud, local);

        assert.deepEqual(
            sheets[0].musicList.map((item) => `${item.platform}${item.id}`),
            ['A1', 'A2', 'B3', 'B4'],
        );
        assert.deepEqual(stats, { fromCloud: 2, fromLocal: 2 });
    });

    it('同一首歌（platform+id 相同）只保留一条，不重复', () => {
        const cloud = [sheet('favorite', [song('A', '1'), song('A', '2')])];
        const local = [sheet('favorite', [song('A', '2'), song('A', '3')])];
        const { sheets, stats } = mergePlaylists(cloud, local);

        assert.equal(sheets[0].musicList.length, 3);
        assert.deepEqual(stats, { fromCloud: 2, fromLocal: 1 });
    });

    it('重复项取本地更完整的元数据', () => {
        const cloud = [sheet('favorite', [song('A', '1', { title: '云端标题', album: '' })])];
        const local = [
            sheet('favorite', [song('A', '1', { title: '本地标题', album: '本地专辑' })]),
        ];
        const { sheets } = mergePlaylists(cloud, local);
        const merged = sheets[0].musicList[0];

        assert.equal(merged.title, '本地标题');
        assert.equal(merged.album, '本地专辑');
        assert.equal(sheets[0].musicList.length, 1);
    });

    it('只有本地有的歌单追加在云端歌单之后', () => {
        const cloud = [sheet('favorite', [song('A', '1')])];
        const local = [sheet('favorite', [song('A', '1')]), sheet('mine', [song('B', '9')])];
        const { sheets } = mergePlaylists(cloud, local);

        assert.deepEqual(
            sheets.map((item) => item.id),
            ['favorite', 'mine'],
        );
    });

    it('单个歌单内部的重复条目也会去重', () => {
        const cloud: IBackupPlaylist[] = [];
        const local = [sheet('mine', [song('B', '1'), song('B', '1')])];
        const { sheets, stats } = mergePlaylists(cloud, local);

        assert.equal(sheets[0].musicList.length, 1);
        assert.equal(stats.fromLocal, 1);
    });

    it('云端歌单保留标题；两边同名时优先云端标题', () => {
        const cloud = [{ id: 'favorite', title: '云端歌单名', musicList: [song('A', '1')] }];
        const local = [sheet('favorite', [song('A', '2')])];
        const { sheets } = mergePlaylists(cloud, local);

        assert.equal(sheets[0].title, '云端歌单名');
    });
});

describe('compareSheets 内容比对', () => {
    const K = (platform: string, id: string) => `${platform}\u0000${id}`;
    const s = (id: string, keys: string[]) => ({ id, keys });

    it('两边完全一致（含顺序）→ identical', () => {
        const cloud = [s('favorite', [K('A', '1'), K('A', '2')])];
        const local = [s('favorite', [K('A', '1'), K('A', '2')])];
        const r = compareSheets(cloud, local);
        assert.equal(r.state, 'identical');
        assert.equal(r.cloudOnly, 0);
        assert.equal(r.localOnly, 0);
        assert.equal(r.orderDiffers, false);
        assert.equal(decideBranch('hasBackup', 2, r), 'identical');
    });

    it('只有云端有新增 → cloudAhead，自动下载补齐', () => {
        const cloud = [s('favorite', [K('A', '1'), K('A', '2'), K('A', '3')])];
        const local = [s('favorite', [K('A', '1'), K('A', '2')])];
        const r = compareSheets(cloud, local);
        assert.equal(r.state, 'cloudAhead');
        assert.equal(r.cloudOnly, 1);
        assert.equal(r.localOnly, 0);
        assert.equal(decideBranch('hasBackup', 2, r), 'download');
    });

    it('只有本地有新增 → localAhead，自动上传补齐', () => {
        const cloud = [s('favorite', [K('A', '1')])];
        const local = [s('favorite', [K('A', '1'), K('B', '9')])];
        const r = compareSheets(cloud, local);
        assert.equal(r.state, 'localAhead');
        assert.equal(r.localOnly, 1);
        assert.equal(decideBranch('hasBackup', 2, r), 'upload');
    });

    it('两边各有对方没有的 → diverged，必须让用户选', () => {
        const cloud = [s('favorite', [K('A', '1'), K('A', '2')])];
        const local = [s('favorite', [K('A', '1'), K('B', '9')])];
        const r = compareSheets(cloud, local);
        assert.equal(r.state, 'diverged');
        assert.equal(r.cloudOnly, 1);
        assert.equal(r.localOnly, 1);
        assert.equal(decideBranch('hasBackup', 2, r), 'ask');
    });

    it('曲目相同但顺序不同 → orderDiffers + diverged（不悄悄改用户排序）', () => {
        const cloud = [s('favorite', [K('A', '2'), K('A', '1')])];
        const local = [s('favorite', [K('A', '1'), K('A', '2')])];
        const r = compareSheets(cloud, local);
        assert.equal(r.cloudOnly, 0);
        assert.equal(r.localOnly, 0);
        assert.equal(r.orderDiffers, true);
        assert.equal(r.state, 'diverged');
    });

    it('歌单只在一侧存在 → 该歌单曲目全部计入独有', () => {
        const cloud = [s('favorite', [K('A', '1')]), s('cloud-only', [K('C', '1')])];
        const local = [s('favorite', [K('A', '1')]), s('local-only', [K('D', '1')])];
        const r = compareSheets(cloud, local);
        assert.equal(r.cloudOnly, 1);
        assert.equal(r.localOnly, 1);
        assert.equal(r.state, 'diverged');
    });

    it('两边都为空 → identical', () => {
        const r = compareSheets([], []);
        assert.equal(r.state, 'identical');
        assert.equal(decideBranch('hasBackup', 0, r), 'download'); // 本地空仍走下载
    });
});
