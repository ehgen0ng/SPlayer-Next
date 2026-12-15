import type { AudioQuality, AudioSourceProbe, IpcResponse, Track } from "@shared/types/player";
import {
  compareAudioQuality,
  getQualityLevel,
  QUALITY_ORDER,
  type QualityLevel,
} from "@/utils/quality";

const FOREGROUND_HIRES_WAIT_MS = 3_000;

/** 一次选源所需的音质与已尝试来源 */
export interface SourceSelectionAttempt {
  /** 当前候选标识，同一个插件在不同平台可有多个候选 */
  candidateId?: string;
  quality: QualityLevel;
  skipPluginIds: readonly string[];
  skipOfficialOnline: boolean;
  signal?: AbortSignal;
}

/** 平台只提供候选顺序和实际音质探测，选择规则由公共流程负责 */
export interface SourceSelectionHost {
  pluginIds: readonly string[];
  pluginQualities?: ReadonlyMap<string, readonly QualityLevel[] | undefined>;
  /** 下载与后台预缓存等待全部候选，前台有候选达标即返回 */
  waitForAll?: boolean;
  /** 触发时将本次预载转为前台选源，独立于取消信号 */
  foregroundSignal?: AbortSignal;
  probe: (url: string) => Promise<IpcResponse<AudioSourceProbe>>;
  track?: Pick<Track, "artists" | "duration">;
  verifyArtist?: boolean;
  verifyDuration?: boolean;
  signal?: AbortSignal;
}

/**
 * 消除名称的大小写、空格和标点差异，保留版本文字
 * @param name - 音频标签、歌手名或歌名
 * @returns 用于精确比较的名称
 */
export const normalizeSourceName = (name: string): string =>
  name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[\p{M}\p{P}\p{S}\s]/gu, "");

/**
 * 排除歌手或时长明确冲突的音源，缺失标签不能证明匹配也不能证明串歌
 * @param track - 用户选中的歌曲
 * @param probe - 从候选音频读取的真实信息
 * @param verifyArtist - 是否检查歌手标签
 * @param verifyDuration - 是否检查实际时长
 * @returns 是否没有发现身份冲突
 */
export const matchesAudioSource = (
  track: Pick<Track, "artists" | "duration">,
  probe: Pick<AudioSourceProbe, "artist" | "duration">,
  verifyArtist = false,
  verifyDuration = false,
): boolean => {
  if (
    verifyDuration &&
    track.duration > 0 &&
    probe.duration != null &&
    Number.isFinite(probe.duration) &&
    probe.duration > 0 &&
    Math.abs(track.duration - probe.duration) > 5000
  )
    return false;
  if (!verifyArtist) return true;
  const expected = track.artists.map((artist) => normalizeSourceName(artist.name)).filter(Boolean);
  const actual = probe.artist?.trim();
  if (!actual || expected.length === 0) return true;
  const names = [
    actual,
    ...actual.split(/\s+(?:feat\.?|ft\.?|featuring|with)\s+|[、,，;/|&()（）]+/iu),
  ]
    .map(normalizeSourceName)
    .filter(Boolean);
  return expected.some((artist) => names.includes(artist));
};

/**
 * 后台等待全部候选择优，切入前台时复用已验证候选和在途请求
 * @param requested - 用户请求的音质
 * @param resolve - 按本轮重试状态解析下一个候选
 * @param host - 有序候选、平台探测、切歌和取消信号
 * @returns 选中的候选及原始音质，取消或全部失败时为空
 */
export const selectAudioSource = async <T extends { url: string; pluginId?: string }>(
  requested: QualityLevel,
  resolve: (attempt: SourceSelectionAttempt) => Promise<T | null>,
  host: SourceSelectionHost,
): Promise<{ source: T; quality: AudioQuality } | null> => {
  const { pluginIds, probe, signal } = host;
  const foreground = host.waitForAll ? host.foregroundSignal : undefined;
  const startedAt = Date.now();
  type Candidate = { source: T; quality: AudioQuality; rank: number };
  const reusable = new Map<string | null, Candidate>();
  const probes = new Map<string, Promise<AudioSourceProbe | null>>();
  let finished = false;

  /**
   * 解析一个指定来源，降级已达标时复用地址，同一 URL 共用探测请求
   * @param pluginId - 插件标识，null 表示官方来源
   * @param rank - 当前请求档位
   * @returns 本轮该来源已验证的最佳候选
   */
  const inspectSourceLevel = async (
    pluginId: string | null,
    rank: number,
  ): Promise<Candidate | null> => {
    if (finished || signal?.aborted) return null;
    const cached = reusable.get(pluginId);
    if (cached && cached.rank >= rank) return cached;
    const available = pluginId === null ? undefined : host.pluginQualities?.get(pluginId);
    if (available && !available.includes(QUALITY_ORDER[rank])) return cached ?? null;
    try {
      const source = await resolve({
        candidateId: pluginId ?? undefined,
        quality: QUALITY_ORDER[rank],
        skipPluginIds: pluginIds.filter((id) => id !== pluginId),
        skipOfficialOnline: pluginId !== null,
        signal,
      });
      if (finished || signal?.aborted) return null;
      if (!source) return cached ?? null;
      const url = source.url;
      let pending = probes.get(url);
      if (!pending) {
        pending = probe(url)
          .then((result) => (result.success ? (result.data ?? null) : null))
          .catch(() => null);
        probes.set(url, pending);
      }
      const quality = await pending;
      if (finished || signal?.aborted) return null;
      if (
        quality &&
        (!host.track ||
          !source.pluginId ||
          matchesAudioSource(host.track, quality, host.verifyArtist, host.verifyDuration)) &&
        (!cached || compareAudioQuality(quality, cached.quality) > 0)
      ) {
        const candidate = {
          source,
          quality,
          rank: QUALITY_ORDER.indexOf(getQualityLevel(quality)),
        };
        reusable.set(pluginId, candidate);
        return candidate;
      }
    } catch {
      // 单个来源失败不影响本档其他候选，下一档仍可重试
    }
    return cached ?? null;
  };

  const attempts = new Map<number, Map<string | null, Promise<Candidate | null>>>();
  /**
   * 接管时复用同档取址和探测，失败的请求也不重发
   * @param id - 插件候选标识，空值代表原平台官方
   * @param rank - 请求音质档位
   * @returns 此候选在该档位的唯一任务
   */
  const inspect = (id: string | null, rank: number): Promise<Candidate | null> => {
    if (!foreground) return inspectSourceLevel(id, rank);
    let level = attempts.get(rank);
    if (!level) {
      level = new Map();
      attempts.set(rank, level);
    }
    let task = level.get(id);
    if (!task) {
      task = inspectSourceLevel(id, rank);
      level.set(id, task);
    }
    return task;
  };

  /**
   * 并发检查本档全部插件，前台达标即返回，后台按音质和插件顺序择优
   * @param rank - 当前请求档位
   * @param waitForAll - 是否等待同档全部候选
   * @returns 本轮已完成候选中的最佳结果
   */
  const inspectPlugins = (rank: number, waitForAll: boolean): Promise<Candidate | null> =>
    new Promise((resolveRound) => {
      let settled = false;
      let best: Candidate | null = null;
      let bestIndex = Number.POSITIVE_INFINITY;
      /** 收尾本档比较并清理外部取消监听 */
      const complete = (): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", complete);
        if (waitForAll) foreground?.removeEventListener("abort", complete);
        resolveRound(signal?.aborted ? null : best);
      };
      if (signal?.aborted) return complete();
      signal?.addEventListener("abort", complete, { once: true });
      if (waitForAll) foreground?.addEventListener("abort", complete, { once: true });
      void Promise.all(
        pluginIds.map(async (id, index) => {
          const candidate = await inspect(id, rank);
          if (settled || !candidate) return;
          const comparison = best ? compareAudioQuality(candidate.quality, best.quality) : 0;
          if (!best || comparison > 0 || (comparison === 0 && index < bestIndex)) {
            best = candidate;
            bestIndex = index;
          }
          if (!waitForAll && candidate.rank >= rank) complete();
        }),
      ).then(complete);
    });

  /**
   * 按当前等待策略选择音源，接管时先检查本轮已通过校验的最佳结果
   * @param waitForAll - 是否仍在后台比较音质
   * @returns 可用音源及真实音质
   */
  const select = async (
    waitForAll: boolean,
  ): Promise<{ source: T; quality: AudioQuality } | null> => {
    let firstRank = QUALITY_ORDER.indexOf(requested);
    let verified: Candidate | null = null;
    if (!waitForAll && foreground?.aborted) {
      for (const id of [...pluginIds, null]) {
        const candidate = reusable.get(id);
        if (!candidate) continue;
        if (!verified || compareAudioQuality(candidate.quality, verified.quality) > 0)
          verified = candidate;
      }
      if (verified && verified.rank >= firstRank)
        return { source: verified.source, quality: verified.quality };
    }
    if (requested === "hi-res" && !waitForAll) {
      const losslessRank = QUALITY_ORDER.indexOf("lossless");
      const fallback = await new Promise<Candidate | null>((resolveForeground) => {
        let settled = false;
        const remaining = Math.max(0, FOREGROUND_HIRES_WAIT_MS - (Date.now() - startedAt));
        let expired = remaining === 0;
        let best: Candidate | null = verified;
        if (expired && best && best.rank >= losslessRank) return resolveForeground(best);
        const timer = setTimeout(() => {
          expired = true;
          if (best && best.rank >= losslessRank) complete();
        }, remaining);
        /** 返回已验证候选并释放本轮计时器和取消监听 */
        const complete = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", complete);
          resolveForeground(signal?.aborted ? null : best);
        };
        /**
         * 优先检查 Hi-Res，已有真实无损时跳过同一来源的无损请求
         * @param id - 插件标识，空值表示官方兜底
         */
        const inspectSource = async (id: string | null): Promise<void> => {
          for (const rank of [firstRank, losslessRank]) {
            const candidate = await inspect(id, rank);
            if (settled || signal?.aborted) return;
            if (candidate && (!best || compareAudioQuality(candidate.quality, best.quality) > 0)) {
              best = candidate;
            }
            if (best && (best.rank >= firstRank || (expired && best.rank >= losslessRank))) {
              complete();
              return;
            }
            if (candidate && candidate.rank >= losslessRank) return;
          }
        };
        if (signal?.aborted) return complete();
        signal?.addEventListener("abort", complete, { once: true });
        void Promise.all(pluginIds.map(inspectSource)).then(async () => {
          if (settled) return;
          await inspectSource(null);
          complete();
        });
      });
      if (signal?.aborted) return null;
      if (fallback && fallback.rank >= losslessRank) {
        return { source: fallback.source, quality: fallback.quality };
      }
      firstRank = losslessRank - 1;
    }
    for (let rank = firstRank; rank >= 0; rank--) {
      let best = await inspectPlugins(rank, waitForAll);
      if (signal?.aborted || (waitForAll && foreground?.aborted)) return null;
      if (best && best.rank >= rank) return { source: best.source, quality: best.quality };
      const official = await inspect(null, rank);
      if (signal?.aborted || (waitForAll && foreground?.aborted)) return null;
      if (official && (!best || compareAudioQuality(official.quality, best.quality) > 0))
        best = official;
      if (best && best.rank >= rank) return { source: best.source, quality: best.quality };
    }
    return null;
  };

  try {
    if (foreground && !foreground.aborted) {
      const wake = Promise.withResolvers<null>();
      /** 唤醒正在等待插件或官方接口的预载，保留底层请求 */
      const promote = (): void => wake.resolve(null);
      foreground.addEventListener("abort", promote, { once: true });
      signal?.addEventListener("abort", promote, { once: true });
      try {
        const result = await Promise.race([select(true), wake.promise]);
        if (signal?.aborted) return null;
        if (result || !foreground.aborted) return result;
      } finally {
        foreground.removeEventListener("abort", promote);
        signal?.removeEventListener("abort", promote);
      }
    }
    if (signal?.aborted) return null;
    return await select(Boolean(host.waitForAll && !foreground?.aborted));
  } finally {
    finished = true;
  }
};
