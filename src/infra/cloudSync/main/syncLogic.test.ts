import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { decideBranch, mergePlaylists } from './syncLogic';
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
