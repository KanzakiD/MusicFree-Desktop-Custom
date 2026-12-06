import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildEstimatedLines, withEstimatedKaraoke } from './estimateKaraoke';

const segmentsOf = (original: ILyric.ILyricText): ILyric.ILyricSegment[] => {
    assert.ok(Array.isArray(original), '应该是逐字片段');
    return original;
};

/** 拼接所有片段的文字，必须与原歌词逐字一致 */
const joinText = (segments: ILyric.ILyricSegment[]): string =>
    segments.map((segment) => segment.text).join('');

describe('estimateKaraoke', () => {
    it('行级 LRC 切成逐字片段，拼接后与原文完全一致', () => {
        const lines = buildEstimatedLines('[00:01.00]我爱吃苹果\n[00:04.00]hello world')!;
        assert.equal(lines.length, 2);

        const first = segmentsOf(lines[0].original);
        assert.equal(joinText(first), '我爱吃苹果');
        assert.equal(first.length, 5);

        const second = segmentsOf(lines[1].original);
        assert.equal(joinText(second), 'hello world');
        // 英文按词切，空白并入前一片，不能丢
        assert.equal(second.length, 2);
    });

    it('片段时间单调递增，且都落在所属行的区间内', () => {
        const lines = buildEstimatedLines('[00:01.00]一二三\n[00:03.50]四五六')!;
        for (const line of lines) {
            const segments = segmentsOf(line.original);
            let prev = line.start;
            for (const segment of segments) {
                assert.ok(segment.start >= prev, '起点不能倒退');
                assert.ok(segment.end >= segment.start, '终点不能早于起点');
                assert.ok(segment.start >= line.start, '不能早于行起点');
                assert.ok(segment.end <= (line.end ?? Infinity), '不能晚于行终点');
                prev = segment.start;
            }
        }
        assert.equal(lines[0].end, 3500, '行终点取下一起点');
    });

    it('同一行多个时间戳按多次出现处理', () => {
        const lines = buildEstimatedLines('[00:01.00][00:05.00]副歌')!;
        assert.equal(lines.length, 2);
        assert.deepEqual(
            lines.map((line) => line.start),
            [1000, 5000],
        );
    });

    it('元数据行不当歌词', () => {
        const lines = buildEstimatedLines('[ar:歌手]\n[ti:标题]\n[00:01.00]正文')!;
        assert.equal(lines.length, 1);
        assert.equal(joinText(segmentsOf(lines[0].original)), '正文');
    });

    it('没有时间戳时不生成，原样返回歌词源', () => {
        const source = { rawLrc: '这是一段没有时间的歌词' };
        assert.strictEqual(withEstimatedKaraoke(source), source);
        assert.equal(buildEstimatedLines(source.rawLrc), undefined);
    });

    it('同一时间戳的多行：前行退回整行字符串，末行仍能逐字，歌词不丢', () => {
        const lines = buildEstimatedLines('[00:01.00]甲\n[00:01.00]乙')!;
        assert.equal(lines.length, 2);
        assert.equal(lines[0].original, '甲'); // 与下一行同起点，没有时长可分配
        assert.equal(joinText(segmentsOf(lines[1].original)), '乙'); // 末行用默认时长
    });

    // ── 以下三条守护「未来插件适配后不受影响」 ──

    it('插件已给结构化歌词时，整个对象原样透传（同一引用）', () => {
        const pluginSource: ILyric.ILyricSource = {
            rawLrc: '[00:01.00]旧文本',
            lines: [{ start: 1000, original: [{ start: 1000, end: 2000, text: '真逐字' }] }],
        };
        assert.strictEqual(withEstimatedKaraoke(pluginSource), pluginSource);
        assert.equal(joinText(segmentsOf(pluginSource.lines![0].original)), '真逐字');
    });

    it('插件声明了空的 lines 也不介入', () => {
        const pluginSource: ILyric.ILyricSource = { rawLrc: '[00:01.00]x', lines: [] };
        assert.strictEqual(withEstimatedKaraoke(pluginSource), pluginSource);
        assert.equal(pluginSource.lines?.length, 0);
    });

    it('估算只生成新对象，不改动传入的歌词源', () => {
        const source = { rawLrc: '[00:01.00] hi', romanization: 'ro' };
        const before = { ...source };
        const result = withEstimatedKaraoke(source)!;
        assert.notStrictEqual(result, source);
        assert.deepEqual(source, before, '原对象不能被写入 lines');
        assert.equal(result.romanization, 'ro', '其它字段原样保留');
    });
});
