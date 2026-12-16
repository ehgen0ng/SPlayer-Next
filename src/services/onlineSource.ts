import type { AudioQuality, AudioSourceProbe, IpcResponse, Track } from "@shared/types/player";
import type { AudioSourcePreferences } from "@shared/types/audioSource";
import { isPlatform as isOnlinePlatform } from "@shared/types/platform";
import type { PluginInfo, PluginsApi } from "@shared/types/plugin";
import type { QualityLevel } from "@/utils/quality";
import { resolveNeteaseUrl, type NeteaseSessionRecovery } from "@/apis/song/netease";
import { resolveQQMusicUrl } from "@/apis/song/qqmusic";
import { resolveKugouUrl } from "@/apis/song/kugou";
import { ErrorCode } from "@shared/types/errors";
import { matchesAudioSource, selectAudioSource } from "./audioSourceSelection";
import { getCrossPlatformCandidates, PLATFORM_TO_PLUGIN_SOURCE } from "./crossPlatformSource";
import { pluginSourceHealth } from "./pluginSourceHealth";

export interface OnlineSourceHost {
  getSettings: () => AudioSourcePreferences;
  getPlugins: () => { list: PluginInfo[]; orderedList: PluginInfo[] };
  getNeteaseSession: () => NeteaseSessionRecovery;
  resolvePlugin: PluginsApi["resolveUrl"];
  searchPlugin: PluginsApi["search"];
}

export interface OnlineSourceOptions {
  /** 已有无损缓存时仅补查 Hi-Res，不向低档发起请求 */
  hiResOnly?: boolean;
  /** 后台预缓存等待同档全部候选择优 */
  waitForAll?: boolean;
  /** 触发时将本次预载转为前台选源，独立于取消信号 */
  foregroundSignal?: AbortSignal;
  signal?: AbortSignal;
  skipPluginIds?: readonly string[];
  skipOfficialOnline?: boolean;
}

/** 在线 URL 解析结果 */
export type OnlineResolveResult =
  | {
      ok: true;
      url: string;
      isTrial: boolean;
      refreshAt?: number;
      provider: "official" | "plugin" | "trial";
      pluginId?: string;
      verifiedQuality?: AudioQuality;
    }
  | { ok: false; errorCode: ErrorCode };

/**
 * 按既有排序筛选支持当前歌曲来源的可用插件
 * @param track - 待播放曲目
 * @param plugins - 已排序的插件列表
 * @returns 当前来源可用的候选，独立歌曲只返回所属插件
 */
export const getSourcePlugins = (track: Track, plugins: readonly PluginInfo[]): PluginInfo[] => {
  const source =
    track.source === "plugin"
      ? track.plugin?.source
      : isOnlinePlatform(track.source)
        ? PLATFORM_TO_PLUGIN_SOURCE[track.source]
        : undefined;
  return plugins.filter(
    (info) =>
      Boolean(source) &&
      info.enabled &&
      info.status.state === "ready" &&
      info.status.sources[source!]?.actions.includes("musicUrl") &&
      pluginSourceHealth.isAvailable(info.manifest.id, source!) &&
      (track.source !== "plugin" || info.manifest.id === track.plugin?.pluginId),
  );
};

/**
 * 通过插件解析曲目音频地址，独立来源直接调用所属插件
 * @param host - 平台提供的账号、插件和设置
 * @param track - 待播放曲目
 * @param quality - 请求的音质档位，默认 hq
 * @param skipPluginIds - 本轮音源恢复中已失败的插件标识
 * @param signal - 取消信号，停止后续插件尝试
 * @param onlyPluginId - 并发选源时仅调用当前候选对应的插件
 * @returns 音频地址或解析失败原因
 */
export const resolveByPlugin = async (
  host: OnlineSourceHost,
  track: Track,
  quality: QualityLevel = "hq",
  skipPluginIds: readonly string[] = [],
  signal?: AbortSignal,
  onlyPluginId?: string,
): Promise<OnlineResolveResult> => {
  const fail = (errorCode: ErrorCode): OnlineResolveResult => ({ ok: false, errorCode });
  if (signal?.aborted) return fail(ErrorCode.URL_RESOLVE_FAILED);
  const plugins = host.getPlugins();
  if (track.source === "plugin") {
    const origin = track.plugin;
    if (
      !origin ||
      (onlyPluginId !== undefined && origin.pluginId !== onlyPluginId) ||
      skipPluginIds.includes(origin.pluginId)
    ) {
      return fail(ErrorCode.NO_PLUGIN_AVAILABLE);
    }
    const plugin = plugins.list.find((info) => info.manifest.id === origin.pluginId);
    if (
      !plugin?.enabled ||
      plugin.status.state !== "ready" ||
      !plugin.status.sources[origin.source]?.actions.includes("musicUrl") ||
      !pluginSourceHealth.isAvailable(origin.pluginId, origin.source)
    ) {
      return fail(ErrorCode.NO_PLUGIN_AVAILABLE);
    }
    try {
      const res = await host.resolvePlugin({
        pluginId: origin.pluginId,
        source: origin.source,
        quality,
        musicInfo: { ...origin.musicInfo, songmid: origin.musicInfo.id },
      });
      if (res?.url) pluginSourceHealth.succeeded(origin.pluginId, origin.source);
      const current = plugins.list.find((info) => info.manifest.id === origin.pluginId);
      if (
        signal?.aborted ||
        !current?.enabled ||
        current.status.state !== "ready" ||
        !current.status.sources[origin.source]?.actions.includes("musicUrl")
      ) {
        return fail(ErrorCode.NO_PLUGIN_AVAILABLE);
      }
      return res?.url
        ? { ok: true, url: res.url, isTrial: false, provider: "plugin", pluginId: origin.pluginId }
        : fail(ErrorCode.URL_RESOLVE_FAILED);
    } catch (err) {
      if (!signal?.aborted) pluginSourceHealth.failed(origin.pluginId, origin.source, err);
      console.warn("[plugin] resolveUrl failed", origin.pluginId, err);
      return fail(ErrorCode.URL_RESOLVE_FAILED);
    }
  }
  if (!isOnlinePlatform(track.source)) return fail(ErrorCode.URL_RESOLVE_FAILED);
  const pluginSource = PLATFORM_TO_PLUGIN_SOURCE[track.source];
  if (!pluginSource) return fail(ErrorCode.URL_RESOLVE_FAILED);
  const skip = new Set(skipPluginIds);
  const candidates = getSourcePlugins(track, plugins.orderedList).filter(
    (info) =>
      (onlyPluginId === undefined || info.manifest.id === onlyPluginId) &&
      !skip.has(info.manifest.id),
  );
  if (candidates.length === 0) return fail(ErrorCode.NO_PLUGIN_AVAILABLE);
  // 补齐平台字段，QQ 的媒体文件标识不能用歌曲 ID 替代
  const totalSec = track.duration > 0 ? Math.round(track.duration / 1000) : 0;
  const interval =
    totalSec > 0
      ? `${Math.floor(totalSec / 60)
          .toString()
          .padStart(2, "0")}:${(totalSec % 60).toString().padStart(2, "0")}`
      : null;
  const singer = track.artists.map((artist) => artist.name).join("/");
  const songId = track.id;
  const isHash =
    typeof songId === "string" && songId.length === 32 && /^[0-9a-fA-F]{32}$/.test(songId);
  const hash = isHash || track.source === "kugou" ? songId : undefined;
  const musicInfo = {
    id: songId,
    songmid: songId,
    songId,
    ...(track.source === "qqmusic" && track.mediaId
      ? { strMediaMid: track.mediaId, mediaMid: track.mediaId, media_mid: track.mediaId }
      : {}),
    name: track.title,
    singer,
    source: pluginSource,
    interval,
    img: track.cover ?? null,
    ...(hash ? { hash } : {}),
    albumId: track.album?.id ?? "",
    albumName: track.album?.name ?? "",
    meta: {
      songId,
      albumName: track.album?.name ?? "",
      albumId: track.album?.id ?? "",
      picUrl: track.cover ?? null,
      ...(hash ? { hash } : {}),
    },
  };
  for (const plugin of candidates) {
    if (signal?.aborted) return fail(ErrorCode.URL_RESOLVE_FAILED);
    try {
      const res = await host.resolvePlugin({
        pluginId: plugin.manifest.id,
        source: pluginSource,
        quality,
        musicInfo,
      });
      if (res?.url && !signal?.aborted) {
        pluginSourceHealth.succeeded(plugin.manifest.id, pluginSource);
        return {
          ok: true,
          url: res.url,
          isTrial: false,
          provider: "plugin",
          pluginId: plugin.manifest.id,
        };
      }
    } catch (err) {
      if (!signal?.aborted) pluginSourceHealth.failed(plugin.manifest.id, pluginSource, err);
      console.warn("[plugin] resolveUrl failed", plugin.manifest.id, err);
    }
  }
  return fail(ErrorCode.URL_RESOLVE_FAILED);
};

/**
 * 仅向原平台请求内置音源，保留试听权限及平台错误
 * @param host - 平台账号与播放设置
 * @param track - 原始在线曲目
 * @param songLevel - 请求音质
 * @returns 内置音源、允许的试听或失败原因
 */
const resolveOfficialUrl = async (
  host: OnlineSourceHost,
  track: Track,
  songLevel: QualityLevel,
): Promise<OnlineResolveResult> => {
  let trial: { url: string; refreshAt?: number } | null = null;
  let officialErrorCode: ErrorCode | null = null;
  if (track.source === "netease") {
    try {
      const resolved = await resolveNeteaseUrl(track, songLevel, host.getNeteaseSession());
      if (!resolved.available) {
        officialErrorCode = resolved.errorCode;
      } else if (!resolved.isTrial) {
        return {
          ok: true,
          url: resolved.url,
          refreshAt: resolved.refreshAt,
          isTrial: false,
          provider: "official",
        };
      } else {
        trial = resolved;
      }
    } catch (err) {
      console.warn("[audio-source] official URL resolve failed:", err);
      officialErrorCode = ErrorCode.NETWORK_ERROR;
    }
  }
  if (track.source === "qqmusic") {
    try {
      const resolved = await resolveQQMusicUrl(track, songLevel);
      if (!resolved.available) {
        officialErrorCode = resolved.errorCode;
      } else if (!resolved.isTrial) {
        return { ok: true, url: resolved.url, isTrial: false, provider: "official" };
      } else {
        trial = resolved;
      }
    } catch (err) {
      console.warn("[audio-source] official QQMusic URL resolve failed:", err);
      officialErrorCode = ErrorCode.NETWORK_ERROR;
    }
  }
  if (track.source === "kugou") {
    try {
      const resolved = await resolveKugouUrl(track, songLevel);
      if (resolved.available) {
        return { ok: true, url: resolved.url, isTrial: false, provider: "official" };
      }
      officialErrorCode = resolved.errorCode;
    } catch (err) {
      console.warn("[audio-source] official Kugou URL resolve failed:", err);
      officialErrorCode = ErrorCode.NETWORK_ERROR;
    }
  }
  if (trial && host.getSettings().allowTrialPlay) {
    return {
      ok: true,
      url: trial.url,
      refreshAt: trial.refreshAt,
      isTrial: true,
      provider: "trial",
    };
  }
  if (trial) return { ok: false, errorCode: ErrorCode.NETEASE_TRIAL_DISABLED };
  return { ok: false, errorCode: officialErrorCode ?? ErrorCode.URL_RESOLVE_FAILED };
};

/**
 * 并发解析原平台与跨平台插件音源，共用一次音质比较和前台无损等待计时
 * @param host - 账号、插件列表与设置
 * @param track - 原始曲目，跨平台只替换取址信息
 * @param quality - 请求音质
 * @param probe - 实际音质与音频标签探测
 * @param options - 等待策略、失败来源及取消信号
 * @returns 选中的音源及实际音质，全部失败时保留原平台的试听或错误
 */
export const resolvePlaybackOnline = async (
  host: OnlineSourceHost,
  track: Track,
  quality: QualityLevel,
  probe: (url: string) => Promise<IpcResponse<AudioSourceProbe>>,
  options: OnlineSourceOptions = {},
): Promise<OnlineResolveResult> => {
  const cancelled = { ok: false, errorCode: ErrorCode.URL_RESOLVE_FAILED } as const;
  if (options.signal?.aborted) return cancelled;
  const settings = host.getSettings();
  const plugins = host
    .getPlugins()
    .orderedList.filter((plugin) => !options.skipPluginIds?.includes(plugin.manifest.id));
  const original = getSourcePlugins(track, plugins);
  const pending = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, pending.signal])
    : pending.signal;
  const cross =
    settings.crossPlatformSource && isOnlinePlatform(track.source)
      ? getCrossPlatformCandidates(track, track.source, plugins, host.searchPlugin, signal)
      : undefined;
  let fallback: OnlineResolveResult | undefined;
  try {
    if (
      !settings.preferPluginSource &&
      isOnlinePlatform(track.source) &&
      !options.skipOfficialOnline
    ) {
      const official = await resolveOfficialUrl(host, track, quality);
      if (signal.aborted) return cancelled;
      if (official.ok && !official.isTrial) {
        if (!options.hiResOnly) return official;
        const info = await probe(official.url);
        return info.success && info.data ? { ...official, verifiedQuality: info.data } : cancelled;
      }
      fallback = official;
    }

    // 独立插件曲目及仅用原平台的内置优先模式沿用单档解析
    if (track.source === "plugin" || (!settings.preferPluginSource && !cross?.size)) {
      const skipped = new Set(options.skipPluginIds);
      while (!signal.aborted) {
        const result = await resolveByPlugin(host, track, quality, [...skipped], signal);
        if (!result.ok) return fallback ?? result;
        if (!options.hiResOnly && !settings.verifySourceArtist && !settings.verifySourceDuration)
          return result;
        const info = await probe(result.url).catch(() => null);
        if (signal.aborted) return cancelled;
        if (
          info?.success &&
          info.data &&
          matchesAudioSource(
            track,
            info.data,
            settings.verifySourceArtist,
            settings.verifySourceDuration,
          )
        )
          return { ...result, verifiedQuality: info.data };
        if (!result.pluginId || skipped.has(result.pluginId)) break;
        skipped.add(result.pluginId);
      }
      return cancelled;
    }

    const source = isOnlinePlatform(track.source)
      ? PLATFORM_TO_PLUGIN_SOURCE[track.source]
      : undefined;
    const pluginQualities = new Map(
      original.map((plugin) => [
        plugin.manifest.id,
        plugin.status.state === "ready" && source
          ? plugin.status.sources[source]?.qualities
          : undefined,
      ]),
    );
    for (const [id, candidate] of cross ?? []) pluginQualities.set(id, candidate.qualities);
    const selected = await selectAudioSource(
      quality,
      async (attempt) => {
        if (options.hiResOnly && attempt.quality !== "hi-res") return null;
        if (attempt.candidateId === undefined) {
          if (!settings.preferPluginSource || options.skipOfficialOnline) return null;
          const official = await resolveOfficialUrl(host, track, attempt.quality);
          if (official.ok && !official.isTrial) return official;
          if (!fallback?.ok) fallback = official;
          return null;
        }
        const candidate = cross?.get(attempt.candidateId);
        const target = candidate ? await candidate.match : track;
        if (!target || signal.aborted) return null;
        const pluginId = candidate?.pluginId ?? attempt.candidateId;
        const result = await resolveByPlugin(host, target, attempt.quality, [], signal, pluginId);
        return result.ok ? result : null;
      },
      {
        pluginIds: [...pluginQualities.keys()],
        pluginQualities,
        waitForAll: options.waitForAll,
        foregroundSignal: options.foregroundSignal,
        probe,
        track,
        signal,
        verifyArtist: settings.verifySourceArtist,
        verifyDuration: settings.verifySourceDuration,
      },
    );
    if (signal.aborted) return cancelled;
    if (selected) return { ...selected.source, verifiedQuality: selected.quality };
    return (
      fallback ?? {
        ok: false,
        errorCode: pluginQualities.size
          ? ErrorCode.URL_RESOLVE_FAILED
          : ErrorCode.NO_PLUGIN_AVAILABLE,
      }
    );
  } finally {
    pending.abort();
  }
};
