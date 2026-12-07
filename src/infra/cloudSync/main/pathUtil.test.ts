import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { joinRemotePath } from './pathUtil';

describe('joinRemotePath 远端路径', () => {
    it('永远是绝对路径，不依赖当前工作目录', () => {
        // FTP 的 ensureDir 会把 cwd 切进 musicfree，相对路径会叠加成
        // musicfree/musicfree/xxx 导致 550，这里必须带前导斜杠
        assert.equal(joinRemotePath('musicfree', 'backup.json'), '/musicfree/backup.json');
    });

    it('目录为空时文件直接挂在根下', () => {
        assert.equal(joinRemotePath('', 'backup.json'), '/backup.json');
    });

    it('只给目录时返回目录绝对路径', () => {
        assert.equal(joinRemotePath('musicfree', ''), '/musicfree');
    });

    it('两端多余斜杠会被规整，不产生双斜杠', () => {
        assert.equal(joinRemotePath('/musicfree/', '/backup.json'), '/musicfree/backup.json');
    });

    it('多级子目录按顺序拼接', () => {
        assert.equal(joinRemotePath('musicfree', 'a/b/c.json'), '/musicfree/a/b/c.json');
    });

    it('全空时落到根目录', () => {
        assert.equal(joinRemotePath('', ''), '/');
    });
});
