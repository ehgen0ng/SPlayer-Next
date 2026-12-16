/**
 * 下一首歌曲预载服务
 */

import type { Track } from "@shared/types/player";
import type { ResolvedTrackSource } from "@/services/audioSource";
import { resolveTrackSource } from "@/services/audioSource";
import { getQualityLevel } from "@/utils/quality";
import { isPlatform } from "@shared/types/platform";
import { preloadQueue } from "@shared/utils/playbackQueue";
import { getNextTrackCandidate } from "@/core/player/candidate";
import { invalidatePreloadedLyric, preloadLyricForTrack } from "@/services/lyric/preload";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { useStreamingStore } from "@/stores/streaming";
import { usePluginsStore } from "@/stores/plugins";
import { useMediaStore } from "@/stores/media";
import * as queue from "@/stores/queue";
import { isAutoMixReady, connectAutoMixComponents } from "@/services/automix";
import { AUTOMIX_ARM_LEAD_MS } from "@shared/constants/playback";

/** 预载结果 */
export interface NextTrackPreloadResult {
  trackId: string;
  /** 已就绪的原生槽位标识，缺省表示仅解析或缓存了音源 */
  preparedId?: string;
  /** 渐进缓存租约，在 PCM 尚未就绪时也交给正式播放接管 */
  cacheLeaseId?: string;
  /** 仅在 AutoMix 就绪时存在，使用当前曲的展示时间轴 */
  autoMixStartMs?: number;
  source: ResolvedTrackSource | null;
  /** 切歌早于选源完成时，由播放器继续等待并负责取消 */
  selection?: {
    abort: AbortController;
    result: Promise<{ source: ResolvedTrackSource | null; error?: string }>;
  };
  contextKey: string;
}

let currentToken = 0;
let nativePreloadId: string | null = null;
let preloadAbort: AbortController | null = null;
let preloadCompletion: Promise<void> | null = null;
let cachedResult: NextTrackPreloadResult | null = null;
let selecting: {
  contextKey: string;
  foreground: AbortController;
  selection: NonNullable<NextTrackPreloadResult["selection"]>;
} | null = null;
/** 当前播放轮次只持有已有队列引用和一个候选位置 */
let round: {
  queue: readonly Track[];
  anchor: number;
  first: Track;
  key: string;
  index: number;
  failed: boolean;
} | null = null;
let pendingCover: HTMLImageElement | null = null;
let transitionPreparedId: string | null = null;
let stopContextWatch: (() => void) | null = null;
let stopAutoMixComponents: (() => void) | null = null;

/**
 * 拼装上下文指纹，用于去重与作废
 * @param track - 下一曲候选及其本地文件或 CUE 信息
 * @returns 包含音源、音质和解析环境的上下文指纹
 */
const buildContextKey = (track: Track): string => {
  const settings = useSettingsStore();
  const streaming = useStreamingStore();
  const plugins = usePluginsStore();
  const status = useStatusStore();

  const parts = [
    track.id,
    track.source,
    track.extId ?? "",
    track.serverId ?? "",
    track.originalId ?? "",
    track.serverRevision ?? "",
    track.path ?? "",
    track.cueAudioPath ?? "",
    track.cueStartMs ?? "",
    track.cueEndMs ?? "",
    settings.system.cache.songCache.enabled,
    settings.system.cache.songCache.cacheStreaming,
    status.shuffleMode,
    settings.preset.skipKeywordsSongs,
    JSON.stringify(settings.preset.skipTrackKeywords),
    settings.player.songLevel,
    settings.player.preferPluginSource,
    settings.player.crossPlatformSource,
    settings.player.verifySourceArtist,
    settings.player.verifySourceDuration,
    settings.player.transitionMode,
    settings.player.transitionPreference,
    // 切歌时队列位置已前移，交接前仍以实际播放中的曲目为准
    ...(settings.player.transitionMode === "automix"
      ? [isAutoMixReady(), status.speed, status.pitch, useMediaStore().track?.id]
      : []),
    settings.player.allowTrialPlay,
    streaming.activeServerId ?? "",
    plugins.orderedList
      .map((plugin) =>
        JSON.stringify([
          plugin.manifest.id,
          plugin.enabled,
          plugin.status.state,
          plugin.status.state === "ready" ? plugin.status.sources : null,
        ]),
      )
      .join(";"),
  ];

  return parts.join("::");
};

/**
 * 提前解码封面图片，仅利用 Chromium 渲染引擎缓存
 * @param url - 要预载的封面地址
 */
const preloadCover = async (url: string): Promise<void> => {
  if (!url) return;
  if (pendingCover) pendingCover.src = "";
  const image = new Image();
  pendingCover = image;
  try {
    image.decoding = "async";
    image.src = url;
    await image.decode();
  } catch {
    // ignore
  } finally {
    if (pendingCover === image) pendingCover = null;
  }
};

/**
 * 作废当前的预载缓存
 */
const clearPreloadAttempt = (): void => {
  currentToken++;
  selecting = null;
  preloadAbort?.abort();
  preloadAbort = null;
  if (nativePreloadId) void window.api.player.cancelPrepared(nativePreloadId).catch(console.warn);
  nativePreloadId = null;
  cachedResult = null;
  if (pendingCover) {
    pendingCover.src = "";
    pendingCover = null;
  }
  invalidatePreloadedLyric();
};

/** 作废当前播放轮次和它持有的后台任务 */
export const invalidateNextTrackPreload = (): void => {
  round = null;
  preloadCompletion = null;
  clearPreloadAttempt();
};

/**
 * 读取失败顺延后的正式切歌位置，整轮失败时返回 -1
 * @returns 当前播放上下文没有预载失败记录时返回 undefined
 */
export const getPreloadPlaybackIndex = (): number | undefined => {
  if (!round?.failed) return undefined;
  const status = useStatusStore();
  const settings = useSettingsStore();
  if (
    !settings.player.preloadNextTrack ||
    status.fmMode ||
    status.playIndex !== round.anchor ||
    queue.queue.value !== round.queue ||
    buildContextKey(round.first) !== round.key
  )
    return undefined;
  return round.index;
};

/**
 * 消费预载结果
 * @param track - 正在切入播放的目标歌曲
 * @returns 可接管的选源任务、音源地址或预载槽位，未命中时为空
 */
export const consumePreloadedTrack = (track: Track): NextTrackPreloadResult | null => {
  if (!useSettingsStore().player.preloadNextTrack) {
    invalidateNextTrackPreload();
    return null;
  }
  const currentKey = buildContextKey(track);
  if (selecting && selecting.contextKey === currentKey && round?.queue === queue.queue.value) {
    const { foreground, selection } = selecting;
    // 切断后台回调对槽位的所有权，保留同一轮的请求和探测
    currentToken++;
    selecting = null;
    preloadAbort = null;
    preloadCompletion = null;
    nativePreloadId = null;
    round = null;
    foreground.abort();
    return { trackId: track.id, contextKey: currentKey, source: null, selection };
  }
  if (!cachedResult) {
    invalidateNextTrackPreload();
    return null;
  }
  if (cachedResult.trackId !== track.id) {
    invalidateNextTrackPreload();
    return null;
  }
  const refreshAt = cachedResult.source?.refreshAt;
  if (cachedResult.contextKey !== currentKey || (refreshAt != null && refreshAt <= Date.now())) {
    // 上下文已改变（如切换了音质），当前缓存作废
    invalidateNextTrackPreload();
    return null;
  }
  const result = cachedResult;
  const pendingId = nativePreloadId;
  if (!result.preparedId && !result.cacheLeaseId && pendingId) {
    if (result.source?.losslessFallback) preloadAbort?.abort();
    // 音源已选好但文件尚未下完时继续缓存，完成后释放预载租约
    if (result.source?.cacheRequest && preloadCompletion) {
      void preloadCompletion
        .finally(() => window.api.player.cancelPrepared(pendingId))
        .catch(console.warn);
    } else {
      void window.api.player.cancelPrepared(pendingId).catch(console.warn);
    }
  }
  nativePreloadId = null;
  preloadAbort = null;
  preloadCompletion = null;
  currentToken++;
  cachedResult = null;
  round = null;
  return result;
};

/**
 * 查询与候选曲目匹配的原生备用槽位，不改变其所有权
 * @param track - 即将交接的目标曲目
 * @returns 仍有效且原生 PCM 已就绪的预载结果
 */
export const peekPreparedTrack = (track: Track): NextTrackPreloadResult | null => {
  if (!useSettingsStore().player.preloadNextTrack) return null;
  if (cachedResult?.trackId !== track.id || !cachedResult.preparedId) return null;
  return cachedResult.contextKey === buildContextKey(track) ? cachedResult : null;
};

/**
 * 将可交接槽位交给在途过渡，无对拍计划时由调用方安排交叉过渡
 * @param track - 本次交接的目标曲目
 * @param expectedId - 后台通知对应的槽位标识
 * @param positionMs - 当前曲展示时间，用于只在入场前提交变速
 * @returns 已接管的预载结果，迟到通知或槽位失效时返回 null
 */
export const beginPreparedTransition = (
  track: Track,
  expectedId?: string,
  positionMs?: number,
): NextTrackPreloadResult | null => {
  if (transitionPreparedId) return null;
  const prepared = peekPreparedTrack(track);
  if (!prepared?.source || (expectedId && prepared.preparedId !== expectedId)) return null;
  if (
    positionMs != null &&
    prepared.autoMixStartMs != null &&
    positionMs < prepared.autoMixStartMs - AUTOMIX_ARM_LEAD_MS
  )
    return null;
  const activeRound = round;
  const result = consumePreloadedTrack(track);
  round = activeRound;
  if (!result?.preparedId) return null;
  transitionPreparedId = result.preparedId;
  return result;
};

/**
 * 释放交接所有权，再按最新设置调度下一曲
 * @param id - 本次交接持有的槽位标识
 * @param rejected - 交接失败时保留的音源缓存，同一上下文不再重建 PCM 重试
 */
export const finishPreparedTransition = (id: string, rejected?: NextTrackPreloadResult): void => {
  if (transitionPreparedId !== id) return;
  transitionPreparedId = null;
  if (rejected && !rejected.cacheLeaseId) {
    cachedResult = { ...rejected, preparedId: undefined, autoMixStartMs: undefined };
  } else {
    round = null;
  }
  void window.api.player.cancelPrepared(id).catch(console.warn);
  scheduleNextTrackPreload();
};

/**
 * 沿队列预载，当前候选失败时同步顺延正式切歌位置
 */
export const scheduleNextTrackPreload = (): void => {
  if (transitionPreparedId) return;
  const settings = useSettingsStore();
  if (!settings.player.preloadNextTrack) {
    invalidateNextTrackPreload();
    return;
  }

  const status = useStatusStore();
  if (status.state === "stopped" || status.state === "idle") {
    invalidateNextTrackPreload();
    return;
  }
  if (status.trackLoading || status.state === "loading") return;
  const currentTrack = status.currentTrack;
  if (!currentTrack || useMediaStore().track?.id !== currentTrack.id) {
    invalidateNextTrackPreload();
    return;
  }
  const context = {
    playIndex: status.playIndex,
    queue: queue.queue.value,
    fmMode: status.fmMode,
    skipKeywordsSongs: settings.preset.skipKeywordsSongs,
    skipTrackKeywords: settings.preset.skipTrackKeywords,
    shuffleMode: status.shuffleMode,
  };
  const first = getNextTrackCandidate(context);
  if (
    !first ||
    (first.track.source !== "local" &&
      (!settings.system.cache.songCache.enabled || !settings.system.cache.songCache.cacheStreaming))
  ) {
    invalidateNextTrackPreload();
    return;
  }
  const key = buildContextKey(first.track);
  if (
    round &&
    round.queue === context.queue &&
    round.anchor === context.playIndex &&
    round.key === key
  ) {
    const target = context.queue[round.index];
    if (target) preloadLyricForTrack(target);
    return;
  }

  invalidateNextTrackPreload();
  const active = {
    queue: context.queue,
    anchor: context.playIndex,
    first: first.track,
    key,
    index: first.index,
    failed: false,
  };
  round = active;
  preloadCompletion = preloadQueue(
    active.anchor,
    context.queue.length,
    {
      index: first.index,
      following: getNextTrackCandidate(context, first.index)?.index ?? -1,
    },
    async (index, fallback) => {
      if (round !== active) return null;
      const candidateTrack = context.queue[index];
      if (
        candidateTrack.source !== "local" &&
        (!settings.system.cache.songCache.enabled ||
          !settings.system.cache.songCache.cacheStreaming)
      )
        return null;
      const contextKey = buildContextKey(candidateTrack);
      preloadLyricForTrack(candidateTrack);
      const token = ++currentToken;
      const id = crypto.randomUUID();
      const abort = new AbortController();
      preloadAbort = abort;
      nativePreloadId = id;
      /**
       * 本轮预载失败后换下一首，已取消或已交给前台的请求不影响队列
       * @returns 后备曲目的后继位置，任务已作废时返回空
       */
      const advanceAfterFailure = (): number | null => {
        if (round !== active || token !== currentToken) return null;
        clearPreloadAttempt();
        active.failed = true;
        active.index = fallback;
        return fallback < 0 ? -1 : (getNextTrackCandidate(context, fallback)?.index ?? -1);
      };
      try {
        if (candidateTrack.cover) {
          void preloadCover(candidateTrack.cover);
        }
        // 音源预拉取
        let resolutionError: string | undefined;
        const foreground = new AbortController();
        const result = resolveTrackSource(candidateTrack, {
          waitForAll: true,
          foregroundSignal: foreground.signal,
          silent: true,
          signal: abort.signal,
          onError: (error) => {
            resolutionError = error;
          },
        }).then(
          (source) => ({ source, error: resolutionError }),
          (error: unknown) => ({
            source: null,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
        if (isPlatform(candidateTrack.source)) {
          selecting = { contextKey, foreground, selection: { abort, result } };
        }
        const resolved = await result;
        if (token !== currentToken) return null;
        selecting = null;
        let source = resolved.source;
        if (!source) return advanceAfterFailure();

        cachedResult = { trackId: candidateTrack.id, source, contextKey };
        const fallback = source.losslessFallback ? source : undefined;
        if (fallback) {
          // 补查期间切歌直接消费无损文件，直到更高音质的槽位就绪
          const upgrade = await resolveTrackSource(candidateTrack, {
            waitForAll: true,
            hiResOnly: true,
            skipDownloaded: true,
            skipCache: true,
            silent: true,
            signal: abort.signal,
          });
          if (token !== currentToken) return null;
          if (upgrade?.cacheRequest) source = upgrade;
        }
        if (source.cacheRequest) {
          const cachedPath = await source
            .cacheRequest(
              id,
              abort.signal,
              source.verifiedQuality ? getQualityLevel(source.verifiedQuality) : undefined,
              isPlatform(candidateTrack.source),
            )
            .catch((error) => {
              if (!fallback) throw error;
              return null;
            });
          if (token !== currentToken) return null;
          if (cachedPath)
            source = {
              ...source,
              source: cachedPath,
              refreshAt: cachedPath.startsWith("cache-stream://") ? source.refreshAt : undefined,
              fromCache: true,
              provider: "cache",
              cacheRequest: undefined,
            };
          else if (fallback) source = fallback;
          if (!fallback)
            cachedResult = {
              trackId: candidateTrack.id,
              source,
              contextKey,
              cacheLeaseId: source.source.startsWith("cache-stream://") ? id : undefined,
            };
        }
        let preparedId: string | undefined;
        let autoMixStartMs: number | undefined;
        if (source.provider === "local" || source.provider === "download" || source.fromCache) {
          const result = await window.api.player.prepareNext(
            id,
            source.source,
            candidateTrack.cueStartMs,
            settings.player.transitionMode !== "none"
              ? settings.player.transitionPreference
              : undefined,
            settings.player.transitionMode === "automix"
              ? { mode: "automix", endMs: candidateTrack.cueEndMs }
              : undefined,
          );
          if (token !== currentToken) return null;
          if (result.ready) preparedId = id;
          autoMixStartMs = result.autoMixStartMs;
        }
        if (!preparedId && fallback) source = fallback;
        if (!preparedId && source.source.startsWith("cache-stream://")) {
          return advanceAfterFailure();
        }
        if (!preparedId) {
          await window.api.player.cancelPrepared(id);
          if (token !== currentToken) return null;
          nativePreloadId = null;
        }
        cachedResult = {
          trackId: candidateTrack.id,
          source,
          contextKey,
          preparedId,
          cacheLeaseId: source.source.startsWith("cache-stream://") ? id : undefined,
          autoMixStartMs,
        };
        return null;
      } catch (err) {
        if (token !== currentToken) return null;
        console.warn("[player:preload] 下一曲预载失败", {
          trackId: candidateTrack.id,
          title: candidateTrack.title,
          error: err,
        });
        if (cachedResult?.source?.losslessFallback) {
          await window.api.player.cancelPrepared(id);
          if (token === currentToken) nativePreloadId = null;
          return null;
        }
        return advanceAfterFailure();
      }
    },
  ).finally(() => {
    if (round === active) preloadCompletion = null;
  });
};

/** 安装预载上下文监听 */
export const installNextTrackPreloadWatchers = (): void => {
  if (stopContextWatch) return;
  const settings = useSettingsStore();
  if (settings.player.transitionMode === "automix")
    stopAutoMixComponents = connectAutoMixComponents();
  const status = useStatusStore();
  const streaming = useStreamingStore();
  const plugins = usePluginsStore();
  stopContextWatch = watch(
    () => [
      settings.player.preloadNextTrack,
      settings.player.transitionMode,
      settings.player.transitionPreference,
      ...(settings.player.transitionMode === "automix"
        ? [isAutoMixReady(), status.speed, status.pitch]
        : []),
      settings.system.cache.songCache.enabled,
      settings.system.cache.songCache.cacheStreaming,
      settings.player.songLevel,
      settings.player.preferPluginSource,
      settings.player.crossPlatformSource,
      settings.player.verifySourceArtist,
      settings.player.verifySourceDuration,
      settings.player.allowTrialPlay,
      status.playIndex,
      status.state,
      status.trackLoading,
      status.fmMode,
      status.shuffleMode,
      settings.preset.skipKeywordsSongs,
      settings.preset.skipTrackKeywords.join(","),
      queue.queue.value,
      streaming.activeServerId,
      settings.lyric.lyricSourcePreference,
      settings.lyric.lyricSourceOrder.join(","),
      settings.lyric.lyricFormatOrder.join(","),
      settings.lyric.smartPreferOnline,
      settings.lyric.preferPluginLyric,
      settings.system.lyric.enableOnlineTTMLLyric,
      settings.system.localLyric.enableLocalLyricOverride,
      settings.system.localLyric.repoDirs.join(","),
      plugins.orderedList
        .map((plugin) =>
          JSON.stringify([
            plugin.manifest.id,
            plugin.enabled,
            plugin.status.state,
            plugin.status.state === "ready" ? plugin.status.sources : null,
          ]),
        )
        .join(";"),
    ],
    () => {
      if (settings.player.transitionMode === "automix") {
        stopAutoMixComponents ??= connectAutoMixComponents();
      } else {
        stopAutoMixComponents?.();
        stopAutoMixComponents = null;
      }
      scheduleNextTrackPreload();
    },
    { flush: "post" },
  );
};

/** 清理预载上下文监听 */
export const disposeNextTrackPreload = (): void => {
  stopContextWatch?.();
  stopContextWatch = null;
  stopAutoMixComponents?.();
  stopAutoMixComponents = null;
  invalidateNextTrackPreload();
};
