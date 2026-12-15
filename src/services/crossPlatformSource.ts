import type { Track } from "@shared/types/player";
import type { PluginInfo, PluginsApi, PluginQuality } from "@shared/types/plugin";
import { ALL_PLATFORMS, type Platform } from "@shared/types/platform";
import { searchSongs } from "@/apis/search";
import { matchesAudioSource, normalizeSourceName } from "./audioSourceSelection";
import { pluginSourceHealth } from "./pluginSourceHealth";

/** 在线平台对应的既有插件来源标识 */
export const PLATFORM_TO_PLUGIN_SOURCE: Record<Platform, string> = {
  netease: "wy",
  qqmusic: "tx",
  kugou: "kg",
};

/**
 * 保留歌名中的版本标记，在同名同歌手的结果中优先选择时长最接近的曲目
 * @param track - 用户选择的原曲
 * @param items - 目标平台或插件返回的候选
 * @returns 匹配的目标曲目，没有可靠匹配时为空
 */
const matchTrack = async (track: Track, items: Track[]): Promise<Track | null> => {
  if (!items.length) return null;
  const names = [track, ...items].flatMap((item) => [item.title, item.artists[0]?.name ?? ""]);
  const texts =
    typeof window !== "undefined" && window.api?.opencc?.convertBatch
      ? await window.api.opencc.convertBatch(names, "t2s").catch(() => names)
      : names;
  const title = normalizeSourceName(texts[0]);
  const expected = { artists: [{ name: texts[1] }], duration: track.duration };
  let best: Track | null = null;
  let bestDiff = Infinity;
  for (const [index, item] of items.entries()) {
    const artist = texts[index * 2 + 3];
    if (!item.id || !artist.trim() || normalizeSourceName(texts[index * 2 + 2]) !== title) continue;
    if (!matchesAudioSource(expected, { artist, duration: item.duration }, true, true)) continue;
    const diff =
      track.duration > 0 && item.duration > 0 ? Math.abs(item.duration - track.duration) : Infinity;
    if (!best || diff < bestDiff) {
      best = item;
      bestDiff = diff;
    }
  }
  return best;
};

interface CrossPlatformCandidate {
  pluginId: string;
  qualities?: PluginQuality[];
  match: Promise<Track | null>;
}

/**
 * 立即并发搜索各插件支持的其他平台，同一平台的内置搜索在本次选源中只请求一次
 * @param track - 原曲
 * @param original - 原曲的平台
 * @param plugins - 已排除本轮失败插件的有序列表
 * @param searchPlugin - 插件自带的搜索接口
 * @param signal - 播放或预载取消信号
 * @returns 按插件和来源区分的取址候选
 */
export const getCrossPlatformCandidates = (
  track: Track,
  original: Platform,
  plugins: PluginInfo[],
  searchPlugin: PluginsApi["search"],
  signal?: AbortSignal,
): Map<string, CrossPlatformCandidate> => {
  const candidates = new Map<string, CrossPlatformCandidate>();
  const artist = track.artists[0]?.name;
  if (!artist || !normalizeSourceName(artist) || !normalizeSourceName(track.title))
    return candidates;
  const keyword = `${track.title} ${artist}`.trim();
  const searches = new Map<Platform, Promise<Track | null>>();
  for (const plugin of plugins) {
    if (!plugin.enabled || plugin.status.state !== "ready") continue;
    const pluginId = plugin.manifest.id;
    for (const [source, capability] of Object.entries(plugin.status.sources)) {
      if (
        source === PLATFORM_TO_PLUGIN_SOURCE[original] ||
        !capability.actions.includes("musicUrl") ||
        !pluginSourceHealth.isAvailable(pluginId, source)
      )
        continue;
      const platform = ALL_PLATFORMS.find((key) => PLATFORM_TO_PLUGIN_SOURCE[key] === source);
      const canSearch = capability.actions.includes("musicSearch");
      if (!platform && !canSearch) continue;

      /**
       * 优先保留插件自有的歌曲标识和附加字段，内置搜索只用于获取目标平台的曲目信息
       * @returns 匹配的歌曲，搜索失败或取消时为空
       */
      const findTrack = async (): Promise<Track | null> => {
        if (signal?.aborted) return null;
        if (canSearch) {
          const match = await searchPlugin({ pluginId, source, keyword, page: 1, limit: 10 })
            .then(({ items }) => matchTrack(track, items))
            .catch(() => null);
          if (match) return match;
        }
        if (!platform || signal?.aborted) return null;
        let pending = searches.get(platform);
        if (!pending) {
          pending = searchSongs(platform, keyword, 0, 10)
            .then(({ items }) => matchTrack(track, items))
            .catch(() => null);
          searches.set(platform, pending);
        }
        return pending;
      };
      candidates.set(JSON.stringify([pluginId, source]), {
        pluginId,
        qualities: capability.qualities,
        match: findTrack().catch(() => null),
      });
    }
  }
  return candidates;
};
