import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
    scoreNeteasePlugin,
    pickNeteasePlatform,
    listNeteasePlatforms,
} from './platformPicker';

describe('网易云插件识别', () => {
    it('用户指定的两个优先：Z·网易云 > netease', () => {
        const plugins = [
            { platform: 'netease', name: '网易云音乐' },
            { platform: 'Z·网易云' },
        ];
        assert.equal(pickNeteasePlatform(plugins), 'Z·网易云');
    });

    it('只有 netease 时用它', () => {
        assert.equal(pickNeteasePlatform([{ platform: 'netease' }]), 'netease');
    });

    it('社区插件的「网易云音乐」也能认出来', () => {
        assert.equal(pickNeteasePlatform([{ platform: '网易云音乐' }]), '网易云音乐');
    });

    it('社区插件的「网易云」也能认出来', () => {
        assert.equal(pickNeteasePlatform([{ platform: '网易云' }]), '网易云');
    });

    it('platform 混乱时靠 name 识别', () => {
        assert.equal(
            pickNeteasePlatform([{ platform: 'wy8888', name: '网易云音乐（增强版）' }]),
            'wy8888',
        );
    });

    it('排除网易云电台（播不了单曲）', () => {
        const plugins = [
            { platform: '网易云电台' },
            { platform: 'netease' },
        ];
        assert.equal(pickNeteasePlatform(plugins), 'netease');
        assert.equal(scoreNeteasePlugin({ platform: '网易云电台' }), -1);
    });

    it('排除歌词 / MV 类插件', () => {
        assert.equal(scoreNeteasePlugin({ platform: 'Z·QQ歌词' }), -1);
        assert.equal(scoreNeteasePlugin({ platform: '网易云MV' }), -1);
    });

    it('与网易云无关的插件不入选', () => {
        const plugins = [
            { platform: 'qq', name: 'QQ音乐' },
            { platform: 'kugou', name: '酷狗音乐' },
        ];
        assert.equal(pickNeteasePlatform(plugins), 'netease'); // 兜底
    });

    it('多个候选按分数排序', () => {
        const plugins = [
            { platform: '网易云', },
            { platform: 'netease' },
            { platform: 'Z·网易云' },
            { platform: '网易云音乐' },
        ];
        assert.deepEqual(listNeteasePlatforms(plugins), [
            'Z·网易云',
            'netease',
            '网易云音乐',
            '网易云',
        ]);
    });

    it('空列表走兜底', () => {
        assert.equal(pickNeteasePlatform([]), 'netease');
        assert.equal(pickNeteasePlatform(null as any), 'netease');
    });

    it('英文大小写不敏感', () => {
        assert.ok(scoreNeteasePlugin({ platform: 'NetEase' }) > 0);
        assert.ok(scoreNeteasePlugin({ platform: 'CloudMusic' }) > 0);
    });
});
