/**
 * ChangeSourceModal — 手动换源弹窗
 *
 * 移植自 beta.4，适配 1.0.0 的 playlist 架构：
 * - 顶部横排插件源导航：点哪个源看哪个源的歌
 * - 每条候选：封面 / 标题 / VIP 标记 / 歌手 / 时长 / 试听 / 替换
 * - 试听：独立音频，与播放器音量同步；点试听暂停主播放器，点暂停/关闭恢复
 * - 替换：替换播放队列 + 同步所有本地歌单里的音源引用
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Play, Pause, RefreshCw, Crown } from 'lucide-react';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { ScrollArea } from '@renderer/mainWindow/components/ui/ScrollArea';
import { Artwork } from '@renderer/mainWindow/components/ui/Artwork';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';
import trackPlayer from '@renderer/mainWindow/core/trackPlayer';
import { recordLineage } from '@renderer/mainWindow/core/trackPlayer/sourceLineage';
import { store, playerStateAtom, volumeAtom } from '@renderer/mainWindow/core/trackPlayer/store';
import playlistManager from '@infra/playlist/renderer';
import {
    searchSameMusic,
    isVipMarkedMusicItem,
    getPlayableSource,
    type IChangeSourceGroup,
} from '@renderer/mainWindow/core/changeSource';
import { compositeKey } from '@common/mediaKey';
import formatDuration from '@common/formatDuration';
import { PlayerState } from '@common/constant';
import './index.scss';

export interface ChangeSourceModalProps {
    close: () => void;
    /** 要换源的歌曲 */
    musicItem: IMusic.IMusicItem;
}

export default function ChangeSourceModal({ close, musicItem }: ChangeSourceModalProps) {
    const { t } = useTranslation();

    const [groups, setGroups] = useState<IChangeSourceGroup[]>([]);
    const [loading, setLoading] = useState(true);
    const [selectedHash, setSelectedHash] = useState<string | null>(null);
    const [previewKey, setPreviewKey] = useState<string | null>(null);
    const [previewPlaying, setPreviewPlaying] = useState(false);

    const previewAudioRef = useRef<HTMLAudioElement | null>(null);
    /** 试听前主播放器是否在播放：用于关闭/暂停试听时恢复 */
    const wasMainPlayingRef = useRef(false);

    // 1. 搜索同名歌（先用完整数据，slim 里没有 fee 等字段，VIP 标记会丢）
    useEffect(() => {
        let mounted = true;
        (async () => {
            const fullItem = await playlistManager
                .getRawMusicItem(musicItem.platform, String(musicItem.id))
                .catch(() => null as IMusic.IMusicItem | null);
            const source = fullItem ?? musicItem;
            const result = await searchSameMusic(source);
            if (mounted) {
                setGroups(result);
                if (result.length && !selectedHash) {
                    setSelectedHash(result[0].pluginHash);
                }
                setLoading(false);
            }
        })();
        return () => {
            mounted = false;
        };
    }, [musicItem]);

    // 2. 默认选中第一个插件源
    useEffect(() => {
        if (!selectedHash && groups.length) {
            setSelectedHash(groups[0].pluginHash);
        }
    }, [groups, selectedHash]);

    /** 开始试听前暂停主播放器，并记住它原本是否在播放 */
    const pauseMainForPreview = useCallback(() => {
        if (store.get(playerStateAtom) === PlayerState.Playing) {
            wasMainPlayingRef.current = true;
            trackPlayer.pause();
        }
    }, []);

    /** 试听暂停/结束后，若主播放器原本在播放则恢复 */
    const resumeMainAfterPreview = useCallback(() => {
        if (wasMainPlayingRef.current) {
            wasMainPlayingRef.current = false;
            trackPlayer.resume();
        }
    }, []);

    // 3. 独立试听音频
    useEffect(() => {
        const audio = new Audio();
        audio.preload = 'auto';
        audio.volume = store.get(volumeAtom);
        audio.onplaying = () => setPreviewPlaying(true);
        audio.onpause = () => setPreviewPlaying(false);
        audio.onended = () => {
            setPreviewPlaying(false);
            setPreviewKey(null);
            resumeMainAfterPreview();
        };
        audio.onerror = () => {
            setPreviewPlaying(false);
            setPreviewKey(null);
            resumeMainAfterPreview();
        };
        previewAudioRef.current = audio;
        return () => {
            audio.pause();
            audio.src = '';
            audio.removeAttribute('src');
            previewAudioRef.current = null;
            // 关闭弹窗时，若主播放器因试听被暂停，则恢复播放
            resumeMainAfterPreview();
        };
    }, [resumeMainAfterPreview]);

    /** 切换试听 */
    const togglePreview = useCallback(
        async (item: IMusic.IMusicItem) => {
            const audio = previewAudioRef.current;
            if (!audio) return;
            const key = compositeKey(item.platform, String(item.id));

            // 同一首：切换播放/暂停
            if (previewKey === key) {
                if (audio.paused) {
                    pauseMainForPreview();
                    audio.play().catch(() => showToast(t('change_source.preview_fail')));
                } else {
                    audio.pause();
                    resumeMainAfterPreview();
                }
                return;
            }

            // 换一首试听
            audio.pause();
            pauseMainForPreview();
            setPreviewKey(key);

            const source = await getPlayableSource(item);
            if (!source?.url) {
                showToast(t('change_source.preview_fail'));
                setPreviewKey(null);
                resumeMainAfterPreview();
                return;
            }

            let url = source.url;
            const headers: Record<string, string> = { ...(source.headers ?? {}) };
            if (source.userAgent) headers['user-agent'] = source.userAgent;
            // 带 header 的源：用请求转发代理，否则直连
            if (Object.keys(headers).length) {
                const { default: requestForwarder } = await import(
                    '@infra/requestForwarder/renderer'
                );
                await requestForwarder.whenReady();
                const proxied = requestForwarder.buildProxyUrl(url, headers);
                if (proxied) url = proxied;
            }
            audio.src = url;
            audio.volume = store.get(volumeAtom);
            audio.play().catch(() => showToast(t('change_source.preview_fail')));
        },
        [previewKey, pauseMainForPreview, resumeMainAfterPreview, t],
    );

    /** 替换音源 */
    const handleReplace = useCallback(
        async (item: IMusic.IMusicItem) => {
            // 停试听，避免双重出声；记住试听前主播放器是否在播
            const wasPlaying = wasMainPlayingRef.current;
            previewAudioRef.current?.pause();
            wasMainPlayingRef.current = false;

            try {
                // 先记血缘再替换：列表里的还是原歌，高亮要靠它才不会断
                recordLineage(musicItem, item);
                const ok = await trackPlayer.replaceWith(musicItem, item, { autoPlay: wasPlaying });
                if (!ok) {
                    showToast(t('change_source.replace_fail'), { type: 'error' });
                    return;
                }

                // 同步本地歌单里的音源引用（主进程会处理所有包含这首歌的歌单）
                await playlistManager
                    .replaceMusicItemInSheets(musicItem, item)
                    .catch(() => 0);

                showToast(t('change_source.replace_success'), { type: 'success' });
                close();
            } catch {
                showToast(t('change_source.replace_fail'), { type: 'error' });
            }
        },
        [musicItem, close, t],
    );

    const currentGroup = useMemo(
        () => groups.find((g) => g.pluginHash === selectedHash) ?? null,
        [groups, selectedHash],
    );

    return (
        <Modal
            open
            onClose={close}
            title={t('change_source.title')}
            subtitle={musicItem.title}
            size="lg"
        >
            <div className="change-source-modal">
                {/* 横排插件源导航 */}
                {!loading && groups.length > 0 && (
                    <div className="change-source-modal__tabs">
                        {groups.map((group) => (
                            <button
                                key={group.pluginHash}
                                type="button"
                                className={`change-source-modal__tab ${
                                    selectedHash === group.pluginHash ? 'is-active' : ''
                                }`}
                                onClick={() => setSelectedHash(group.pluginHash)}
                            >
                                {group.platform}
                                <span className="change-source-modal__tab-count">
                                    {group.items.length}
                                </span>
                            </button>
                        ))}
                    </div>
                )}

                <ScrollArea className="change-source-modal__body">
                    {loading ? (
                        <div className="change-source-modal__status">
                            {t('change_source.loading')}
                        </div>
                    ) : groups.length === 0 ? (
                        <div className="change-source-modal__status">
                            {t('change_source.no_result')}
                        </div>
                    ) : currentGroup ? (
                        <div className="change-source-modal__list">
                            {currentGroup.items.map((item) => {
                                const key = compositeKey(item.platform, String(item.id));
                                const isPreviewing = previewKey === key;
                                return (
                                    <div key={key} className="change-source-modal__row">
                                        <Artwork
                                            src={item.artwork}
                                            alt={item.title}
                                            size="sm"
                                            className="change-source-modal__artwork"
                                        />
                                        <div className="change-source-modal__info">
                                            <div className="change-source-modal__title">
                                                {item.title}
                                                {isVipMarkedMusicItem(item) && (
                                                    <span className="change-source-modal__vip">
                                                        <Crown size={11} />
                                                        {t('change_source.vip_badge')}
                                                    </span>
                                                )}
                                            </div>
                                            <div className="change-source-modal__artist">
                                                {item.artist}
                                            </div>
                                        </div>
                                        <span className="change-source-modal__duration">
                                            {formatDuration(item.duration)}
                                        </span>
                                        <div className="change-source-modal__actions">
                                            <button
                                                type="button"
                                                className="change-source-modal__btn"
                                                onClick={() => togglePreview(item)}
                                                title={t('change_source.preview')}
                                            >
                                                {isPreviewing && previewPlaying ? (
                                                    <Pause size={15} />
                                                ) : (
                                                    <Play size={15} />
                                                )}
                                            </button>
                                            <button
                                                type="button"
                                                className="change-source-modal__btn change-source-modal__btn--primary"
                                                onClick={() => handleReplace(item)}
                                                title={t('change_source.replace')}
                                            >
                                                <RefreshCw size={15} />
                                            </button>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    ) : null}
                </ScrollArea>
            </div>
        </Modal>
    );
}
