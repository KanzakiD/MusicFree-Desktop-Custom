/**
 * 逐字歌词兜底 —— 把行级 LRC 估算成带逐字时间的结构化歌词。
 *
 * 背景：上游 1.0.1 的逐字高亮要求插件返回结构化歌词（lines + 带 start 的片段），
 * 但现有插件普遍只给老式 rawLrc（只有每行时间）。这里在宿主侧按字数把每行
 * 时长分给每个字/词，让所有插件都能显示逐字效果，不必逐个改插件。
 *
 * 三条硬规矩（不能破坏未来插件适配）：
 * 1. 只新增本文件 + 一层包装，不改插件文件、不改上游结构化歌词协议与校验逻辑
 * 2. 只要插件返回里带 `lines` 字段，整个对象原样透传（连副本都不建），
 *    插件以后适配了真结构化歌词，这里完全不介入
 * 3. 估算结果只存在于本次 IPC 返回的副本里；不写 mediaMeta、不写数据库、不回写缓存
 *
 * 局限：时间是按字数估的，长音、休止、拖拍处不会与演唱完全对齐，属于视觉增强。
 */

/** LRC 时间标签：[mm:ss.xx] / [mm:ss:xx]（分最多 3 位，秒 2 位，小数 1~3 位） */
const TIME_TAG_RE = /\[(\d{1,3}):(\d{2})[.:](\d{1,3})\]/g;

/** 形如 [ar:xxx] 的元数据行，去掉时间戳后剩下的 "ar:xxx" 不当歌词 */
const META_TEXT_RE = /^[\u4e00-\u9fffA-Za-z]{1,10}:/;

/** 中日韩逐字，拉丁字母/数字按词；空白与标点单独成 token（下面的切分会把空白并回前一片） */
const TOKEN_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]|[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*|[^\s]/gu;

const MAX_LINES = 3000;
const MAX_SEGMENTS_PER_LINE = 300;
/** 末行没有下一行时间，给一个固定的短时长，避免最后一个字瞬间唱完 */
const LAST_LINE_DURATION_MS = 4000;

interface IRawLine {
    start: number;
    text: string;
}

/** 解析行级 LRC；同一行有多个时间戳时按多次出现处理 */
function parseLrc(rawLrc: string): IRawLine[] {
    const result: IRawLine[] = [];
    for (const sourceLine of rawLrc.split(/\r?\n/)) {
        const tags = [...sourceLine.matchAll(TIME_TAG_RE)];
        if (!tags.length) continue;

        const text = sourceLine.replace(TIME_TAG_RE, '').trim();
        if (!text || META_TEXT_RE.test(text)) continue;

        for (const tag of tags) {
            const min = Number(tag[1]);
            const sec = Number(tag[2]);
            const fraction = Number(tag[3]) / 10 ** tag[3].length;
            result.push({ start: Math.round((min * 60 + sec + fraction) * 1000), text });
        }
    }
    result.sort((a, b) => a.start - b.start);
    return result;
}

/**
 * 把一行文字切成片段，空白并入前一片的 text，保证各片段拼接后与原文完全一致。
 */
function tokenize(text: string): string[] {
    const tokens: string[] = [];
    let cursor = 0;

    for (const match of text.matchAll(TOKEN_RE)) {
        const index = match.index ?? 0;
        if (index > cursor && tokens.length) {
            tokens[tokens.length - 1] += text.slice(cursor, index);
        }
        tokens.push(match[0]);
        cursor = index + match[0].length;
    }
    if (cursor < text.length && tokens.length) {
        tokens[tokens.length - 1] += text.slice(cursor);
    }
    return tokens;
}

/** 一行 → 逐字片段。时长按下一行起点计算；同时间戳的多行不估算，退回整行字符串 */
function toSegments(line: IRawLine, lineEnd: number): ILyric.ILyricSegment[] | undefined {
    const tokens = tokenize(line.text);
    if (!tokens.length) return undefined;

    const duration = lineEnd - line.start;
    if (duration <= 0) return undefined;

    // 以字符长度加权：英文单词比单个汉字占更长的演唱时间
    const weights = tokens.map((token) => Math.max(1, token.trim().length));
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    let consumed = 0;

    return tokens.map((text, index) => {
        const start = line.start + Math.round((duration * consumed) / total);
        consumed += weights[index];
        const end = line.start + Math.round((duration * consumed) / total);
        return { start, end: Math.max(start, end), text };
    });
}

/**
 * 从老式 LRC 生成结构化歌词。没有可用行、超限或全部无法切分时返回 undefined。
 */
export function buildEstimatedLines(rawLrc?: string): ILyric.ILyricLine[] | undefined {
    if (typeof rawLrc !== 'string' || !rawLrc) return undefined;

    const parsed = parseLrc(rawLrc);
    if (!parsed.length || parsed.length > MAX_LINES) return undefined;

    const lines: ILyric.ILyricLine[] = [];
    for (let i = 0; i < parsed.length; ++i) {
        const line = parsed[i];
        const lineEnd =
            i + 1 < parsed.length ? parsed[i + 1].start : line.start + LAST_LINE_DURATION_MS;
        const segments = toSegments(line, lineEnd);

        // 任何不合规的情况都退回整行字符串，保证歌词本身照样显示
        if (!segments || segments.length > MAX_SEGMENTS_PER_LINE) {
            lines.push({ start: line.start, end: lineEnd, original: line.text });
        } else {
            lines.push({ start: line.start, end: lineEnd, original: segments });
        }
    }
    return lines.length ? lines : undefined;
}

/**
 * 给行级歌词源补逐字片段；插件一旦提供了结构化歌词，原样返回，绝不介入。
 */
export function withEstimatedKaraoke(
    source: ILyric.ILyricSource | null | undefined,
): ILyric.ILyricSource | null {
    if (!source) return null;
    // 只要插件声明了 lines（哪怕是空数组），就认为它已适配新协议，原对象直接透传
    if (source.lines !== undefined) return source;

    const lines = buildEstimatedLines(source.rawLrc);
    if (!lines?.length) return source;
    return { ...source, lines };
}
