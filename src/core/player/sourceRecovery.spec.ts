import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioQuality, PlayerEvent, Track } from "@shared/types/player";
import type { PluginInfo } from "@shared/types/plugin";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  load: vi.fn(),
  probe: vi.fn(),
  play: vi.fn(),
  pause: vi.fn(),
  seek: vi.fn(),
  stop: vi.fn(),
  toast: vi.fn(),
  warning: vi.fn(),
  pluginResolve: vi.fn(),
  recordMusicSuccess: vi.fn(),
  songCache: { enabled: false },
  cacheLookup: vi.fn(),
  cacheFetch: vi.fn(),
  consume: vi.fn(),
  plugins: [] as PluginInfo[],
  playerSettings: { songLevel: "hq", allowTrialPlay: false, preferPluginSource: false },
  systemPlayer: { rememberLastTrack: true, autoPlay: false },
}));

vi.mock("@/apis/netease", () => ({ netease: {}, neteaseCall: mocks.request }));
vi.mock("@/apis/song/qqmusic", () => ({ resolveQQMusicUrl: vi.fn() }));
vi.mock("@/apis/song/kugou", () => ({ resolveKugouUrl: vi.fn() }));
vi.mock("@/stores/user", () => ({
  useUserStore: () => ({ isLoggedIn: true, fetchStatus: async () => true }),
}));
vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({
    preset: { skipKeywordsSongs: false, skipTrackKeywords: [] },
    player: mocks.playerSettings,
    system: { cache: { songCache: mocks.songCache }, player: mocks.systemPlayer },
    lyric: { cjkTransform: "none" },
  }),
}));
vi.mock("@/stores/plugins", () => ({
  usePluginsStore: () => ({
    list: mocks.plugins,
    orderedList: mocks.plugins,
    recordMusicSuccess: mocks.recordMusicSuccess,
  }),
}));
vi.mock("@/stores/streaming", () => ({ useStreamingStore: vi.fn() }));
vi.mock("@/stores/history", () => ({ useHistoryStore: () => ({ record: vi.fn() }) }));
vi.mock("@/stores/library", () => ({ useLibraryStore: vi.fn() }));
vi.mock("localforage", () => ({
  default: { createInstance: () => ({ setItem: async () => null }) },
}));
vi.mock("./fm", () => ({}));
vi.mock("./stats", () => ({ installPlayStats: vi.fn(), onTrackEnded: vi.fn() }));
vi.mock("@/services/nextTrackPreloader", () => ({
  getPreloadPlaybackIndex: vi.fn(),
  consumePreloadedTrack: mocks.consume,
  invalidateNextTrackPreload: vi.fn(),
  scheduleNextTrackPreload: vi.fn(),
}));
vi.mock("@/services/lyric/loader", () => ({
  beginLoad: vi.fn(),
  loadForTrack: vi.fn(),
  watchLyricPreference: vi.fn(),
}));
vi.mock("@/services/coverLoader", () => ({ loadCoverForTrack: vi.fn() }));
vi.mock("@/services/abLoop", () => ({ reset: vi.fn() }));
vi.mock("@/services/deviceVolume", () => ({ getDeviceVolume: vi.fn(), setDeviceVolume: vi.fn() }));
vi.mock("@/composables/useFavorite", () => ({ useFavorite: vi.fn() }));
vi.mock("@/composables/useToast", () => ({
  toast: { error: mocks.toast, warning: mocks.warning },
}));
vi.mock("@/composables/useDialog", () => ({ dialog: { alert: async () => undefined } }));
vi.mock("@/utils/color", () => ({ extractColorFromUrl: vi.fn() }));
vi.mock("@/i18n", () => ({
  default: { global: { t: (key: string) => key, te: () => true } },
}));

const tracks: Track[] = ["current", "next", "last"].map((id) => ({
  id,
  title: id,
  source: "netease",
  artists: [{ name: "测试歌手" }],
  duration: 180000,
}));
const oldUrl = "https://music.example/current?token=expired";
const newUrl = "https://music.example/current?token=fresh";
const resumePosition = 42000;
const sourceFailure = {
  type: "sourceError",
  data: { error: "MEDIA_URL_EXPIRED", position: resumePosition, generation: 1, httpStatus: 403 },
} satisfies PlayerEvent;

let player: typeof import("./index");
let events: typeof import("./events");
let playback: typeof import("@/services/playback");
let status: ReturnType<typeof import("@/stores/status").useStatusStore>;
let media: ReturnType<typeof import("@/stores/media").useMediaStore>;

beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  mocks.playerSettings.songLevel = "hq";
  mocks.playerSettings.preferPluginSource = false;
  mocks.songCache.enabled = false;
  mocks.consume.mockReturnValue(null);
  mocks.systemPlayer.autoPlay = false;
  mocks.plugins = [];
  const { createPinia, setActivePinia } = await import("pinia");
  setActivePinia(createPinia());
  Object.assign(window, {
    api: {
      player: {
        load: mocks.load,
        probeSource: mocks.probe,
        play: mocks.play,
        pause: mocks.pause,
        seek: mocks.seek,
        stop: mocks.stop,
      },
      download: { lookup: async () => null },
      cache: { song: { lookup: mocks.cacheLookup, fetch: mocks.cacheFetch } },
      plugins: { resolveUrl: mocks.pluginResolve },
      nowPlaying: { update: vi.fn() },
    },
  });
  mocks.load.mockResolvedValue({
    success: true,
    data: { detail: {}, mediaInfo: { duration: 180000 } },
  });
  mocks.play.mockResolvedValue({ success: true });
  mocks.pause.mockResolvedValue({ success: true });
  mocks.seek.mockResolvedValue({ success: true });
  mocks.stop.mockResolvedValue({ success: true });
  mocks.request.mockResolvedValue({ data: [{ url: newUrl, freeTrialInfo: null }] });
  const queue = await import("@/stores/queue");
  queue.setQueue(tracks);
  status = (await import("@/stores/status")).useStatusStore();
  media = (await import("@/stores/media")).useMediaStore();
  media.setTrack(tracks[0]!);
  status.playIndex = 0;
  status.state = "paused";
  status.position = resumePosition;
  status.duration = 180000;
  status.currentSource = oldUrl;
  playback = await import("@/services/playback");
  playback.setDuration(180000);
  playback.setCurrentTime(resumePosition, { force: true });
  playback.setPlaying(false);
  player = await import("./index");
  events = await import("./events");
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("插件优先按实际解码音质换源", () => {
  const mp3: AudioQuality = {
    codec: "mp3",
    bitRate: 128000,
    sampleRate: 44100,
    bitsPerSample: 32,
    channels: 2,
  };
  const lossless: AudioQuality = { ...mp3, codec: "flac", bitRate: 900000, bitsPerSample: 16 };
  const hires: AudioQuality = { ...lossless, sampleRate: 96000, bitsPerSample: 24 };
  let qualities: Record<string, AudioQuality>;

  beforeEach(() => {
    mocks.playerSettings.preferPluginSource = true;
    mocks.playerSettings.songLevel = "lossless";
    qualities = { a: mp3, b: lossless, c: hires, official: mp3 };
    mocks.plugins = ["a", "b", "c"].map((id) => ({
      manifest: {
        id,
        name: id,
        version: "1.0.0",
        grant: [],
        apiLevel: 1,
        hash: "test",
        installedAt: 0,
        fileName: `${id}.js`,
      },
      enabled: true,
      status: {
        state: "ready",
        sources: {
          wy: { name: "NCM", actions: ["musicUrl"] },
          tx: { name: "QM", actions: ["musicUrl"] },
          kg: { name: "KG", actions: ["musicUrl"] },
        },
      },
    }));
    // 地址后缀和插件自报音质均不可信，以加载返回的编码信息为准
    mocks.pluginResolve.mockImplementation(async ({ pluginId }) => ({
      url: `https://plugin/${pluginId}.flac`,
      quality: "hi-res",
    }));
    mocks.probe.mockImplementation(async (url: string) => ({
      success: true,
      data: qualities[/\/([abc])\.flac$/.exec(url)?.[1] ?? "official"],
    }));
    mocks.load.mockImplementation(async (url: string) => {
      const id = /\/([abc])\.flac$/.exec(url)?.[1] ?? "official";
      const quality = qualities[id];
      return {
        success: true,
        data: { detail: { quality }, mediaInfo: { duration: 180000, quality } },
      };
    });
  });

  it.each([false, true])("接管预载不重复取址，接管后停止为 %s", async (stop) => {
    const abort = new AbortController();
    const pending = Promise.withResolvers<unknown>();
    mocks.consume.mockReturnValueOnce({
      trackId: "next",
      source: null,
      selection: { abort, result: pending.promise },
    });
    const loading = player.playAtIndex(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.load).not.toHaveBeenCalled();
    if (stop) await player.stop();
    expect(abort.signal.aborted).toBe(stop);
    pending.resolve({
      source: {
        source: "https://plugin/b.flac",
        provider: "plugin",
        pluginId: "b",
        verifiedQuality: lossless,
        fromCache: false,
      },
    });
    await loading;
    expect(mocks.pluginResolve).not.toHaveBeenCalled();
    expect(mocks.request).not.toHaveBeenCalled();
    expect(mocks.load).toHaveBeenCalledTimes(stop ? 0 : 1);
    expect(mocks.play).toHaveBeenCalledTimes(stop ? 0 : 1);
    if (!stop) expect(status.currentSource).toBe("https://plugin/b.flac");
  });

  it("连续切歌时迟到的预载结果不能抢回播放", async () => {
    const abort = new AbortController();
    const pending = Promise.withResolvers<unknown>();
    mocks.consume.mockReturnValueOnce({
      trackId: "next",
      source: null,
      selection: { abort, result: pending.promise },
    });
    const first = player.playAtIndex(1);
    await vi.advanceTimersByTimeAsync(0);
    await player.playAtIndex(0);
    expect(abort.signal.aborted).toBe(true);
    pending.resolve({
      source: { source: "https://plugin/late.flac", provider: "plugin", fromCache: false },
    });
    await first;
    expect(mocks.load).toHaveBeenCalledOnce();
    expect(mocks.play).toHaveBeenCalledOnce();
    expect(status.playIndex).toBe(0);
    expect(status.currentSource).not.toBe("https://plugin/late.flac");
  });

  it.each(["netease", "qqmusic", "kugou"] as const)(
    "%s 跳过伪装成 FLAC 的 MP3，实际无损达标后直接起播",
    async (source) => {
      const queue = await import("@/stores/queue");
      queue.setQueue([tracks[0]!, { ...tracks[1]!, source }]);
      await player.playAtIndex(1);
      expect(mocks.pluginResolve).toHaveBeenCalledWith(expect.objectContaining({ pluginId: "a" }));
      expect(mocks.pluginResolve).toHaveBeenCalledWith(expect.objectContaining({ pluginId: "b" }));
      expect(mocks.probe).toHaveBeenCalledWith("https://plugin/b.flac");
      expect(mocks.load).toHaveBeenCalledExactlyOnceWith(
        "https://plugin/b.flac",
        expect.objectContaining({ autoPlay: false }),
      );
      expect(mocks.load.mock.calls.every(([, options]) => options.autoPlay === false)).toBe(true);
      expect(mocks.play).toHaveBeenCalledOnce();
      expect(mocks.play.mock.invocationCallOrder[0]).toBeGreaterThan(
        mocks.load.mock.invocationCallOrder[0]!,
      );
      expect(media.detail?.quality.codec).toBe("flac");
      expect(mocks.warning).not.toHaveBeenCalled();
      expect(mocks.recordMusicSuccess).toHaveBeenCalledExactlyOnceWith("b");
    },
  );

  it("比较多个候选和等待开始播放时只显示一段连续加载", async () => {
    const { watch } = await import("vue");
    const changes: boolean[] = [];
    const stopWatching = watch(
      () => status.trackLoading,
      (value) => changes.push(value),
      {
        flush: "sync",
      },
    );
    let finish!: (value: unknown) => void;
    mocks.play.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    try {
      const loading = player.playAtIndex(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.load).toHaveBeenCalledOnce();
      expect(status.trackLoading).toBe(true);
      expect(changes).toEqual([true]);
      finish({ success: true });
      await loading;
      expect(changes).toEqual([true, false]);
      expect(status.state).toBe("playing");
    } finally {
      stopWatching();
    }
  });

  it("换源请求异常结束时清除加载状态", async () => {
    mocks.load.mockRejectedValueOnce(new Error("加载请求中断"));
    await expect(player.reloadCurrentTrack()).rejects.toThrow("加载请求中断");
    expect(status.trackLoading).toBe(false);
  });

  it.each(["netease", "qqmusic", "kugou"] as const)(
    "%s 前台复用 Hi-Res 返回的真实无损，三秒后起播且忽略迟到结果",
    async (source) => {
      mocks.playerSettings.songLevel = "hi-res";
      mocks.plugins = mocks.plugins.slice(0, 2);
      qualities.a = lossless;
      const queue = await import("@/stores/queue");
      queue.setQueue([tracks[0]!, { ...tracks[1]!, source }]);
      let finish!: (result: { url: string }) => void;
      mocks.pluginResolve.mockImplementation(({ pluginId }) =>
        pluginId === "a"
          ? Promise.resolve({ url: "https://plugin/a.flac" })
          : new Promise((resolve) => {
              finish = resolve;
            }),
      );
      const loading = player.playAtIndex(1);
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2999);
      expect(mocks.load).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await loading;
      expect(status.currentSource).toBe("https://plugin/a.flac");
      expect(mocks.load).toHaveBeenCalledOnce();
      expect(mocks.play).toHaveBeenCalledOnce();
      expect(mocks.pluginResolve.mock.calls.every(([args]) => args.quality === "hi-res")).toBe(
        true,
      );
      expect(mocks.warning).toHaveBeenCalledExactlyOnceWith("player.qualityFallback");
      finish({ url: "https://plugin/b.flac" });
      await vi.advanceTimersByTimeAsync(0);
      expect(status.currentSource).toBe("https://plugin/a.flac");
      expect(mocks.load).toHaveBeenCalledOnce();
      expect(mocks.probe).toHaveBeenCalledExactlyOnceWith("https://plugin/a.flac");
    },
  );

  it("Hi-Res 请求按真实档位过滤，取得达标候选后才播放", async () => {
    mocks.playerSettings.songLevel = "hi-res";
    await player.playAtIndex(1);
    expect(mocks.pluginResolve).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: "c", quality: "hi-res" }),
    );
    expect(
      mocks.pluginResolve.mock.calls
        .filter(([args]) => args.pluginId === "b")
        .map(([args]) => args.quality),
    ).toEqual(["hi-res"]);
    expect(status.currentSource).toBe("https://plugin/c.flac");
    expect(mocks.play).toHaveBeenCalledOnce();
    expect(mocks.warning).not.toHaveBeenCalled();
    const lyrics = await import("@/services/lyric/loader");
    expect(lyrics.loadForTrack).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("前台实际无损达标即播，六声道高码率仍保留真实 16 bit", async () => {
    qualities.a = { ...lossless, bitRate: 2595000, channels: 6 };
    qualities.b = { ...lossless, bitRate: 1033000 };
    qualities.c = { ...lossless, bitRate: 1500000 };
    await player.playAtIndex(1);
    expect(status.currentSource).toBe("https://plugin/a.flac");
    expect(media.detail?.quality).toEqual(qualities.a);
    expect(mocks.recordMusicSuccess).toHaveBeenCalledExactlyOnceWith("a");
    expect(mocks.play).toHaveBeenCalledOnce();
  });

  it.each([true, false])(
    "后台已完成选源时切歌只加载一次，不再轮询插件，完整缓存=%s",
    async (cached) => {
      mocks.playerSettings.songLevel = "hi-res";
      const source = cached ? "C:/cache/next.flac" : "https://plugin/b.flac";
      mocks.consume.mockReturnValue({
        trackId: "next",
        preparedId: cached ? "slot" : undefined,
        source: {
          source,
          provider: cached ? "cache" : "plugin",
          fromCache: cached,
          pluginId: "b",
          verifiedQuality: lossless,
        },
      });
      mocks.load.mockResolvedValueOnce({
        success: true,
        data: { detail: { quality: lossless }, mediaInfo: { duration: 180000 } },
      });
      await player.playAtIndex(1);
      expect(mocks.pluginResolve).not.toHaveBeenCalled();
      expect(mocks.request).not.toHaveBeenCalled();
      expect(mocks.load).toHaveBeenCalledOnce();
      expect(status.currentSource).toBe(source);
      expect(mocks.play).toHaveBeenCalledOnce();
      expect(mocks.recordMusicSuccess).toHaveBeenCalledExactlyOnceWith("b");
      expect(mocks.warning).toHaveBeenCalledExactlyOnceWith("player.qualityFallback");
    },
  );

  it("PCM 尚未准备好时直接交接半成品缓存，不先停止并取消它", async () => {
    mocks.consume.mockReturnValue({
      trackId: "next",
      cacheLeaseId: "pending",
      source: {
        source: "cache-stream://next",
        provider: "cache",
        fromCache: true,
        pluginId: "b",
        verifiedQuality: lossless,
      },
    });
    mocks.load.mockResolvedValueOnce({
      success: true,
      data: { detail: { quality: lossless }, mediaInfo: { duration: 180000 } },
    });
    await player.playAtIndex(1);
    expect(mocks.stop).not.toHaveBeenCalled();
    expect(mocks.load).toHaveBeenCalledWith(
      "cache-stream://next",
      expect.objectContaining({ cacheLeaseId: "pending" }),
    );
    expect(mocks.pluginResolve).not.toHaveBeenCalled();
    expect(status.currentSource).toBe("cache-stream://next");
  });

  it("预载缓存文件损坏时才重新解析在线音源", async () => {
    mocks.consume.mockReturnValue({
      trackId: "next",
      source: {
        source: "C:/cache/broken.flac",
        provider: "cache",
        fromCache: true,
        pluginId: "b",
        verifiedQuality: lossless,
      },
    });
    mocks.load.mockResolvedValueOnce({ success: false, error: "FILE_DECODE_ERROR" });
    await player.playAtIndex(1);
    expect(mocks.pluginResolve).toHaveBeenCalled();
    expect(status.currentSource).toBe("https://plugin/b.flac");
    expect(mocks.play).toHaveBeenCalledOnce();
  });

  it("冷启动恢复同样筛选音质，校验完成后恢复自动播放和记忆进度", async () => {
    mocks.systemPlayer.autoPlay = true;
    await player.restoreLastTrack();
    expect(mocks.pluginResolve).toHaveBeenCalledWith(expect.objectContaining({ pluginId: "b" }));
    expect(mocks.play).toHaveBeenCalledOnce();
    expect(mocks.load).toHaveBeenCalledWith(
      "https://plugin/b.flac",
      expect.objectContaining({ startPosition: resumePosition, autoPlay: false }),
    );
    expect(mocks.seek).not.toHaveBeenCalled();
    expect(status.position).toBe(resumePosition);
    expect(status.state).toBe("playing");
    expect(status.currentSource).toBe("https://plugin/b.flac");
  });

  it("插件音源播放中返回 403 时重新校验音质，从故障位置续播同一首歌", async () => {
    await player.playAtIndex(1);
    mocks.load.mockClear();
    mocks.play.mockClear();
    mocks.pluginResolve.mockImplementation(async ({ pluginId }) => ({
      url: `https://fresh/${pluginId}.flac`,
      quality: "hi-res",
    }));
    await events.handleEvent(sourceFailure);
    expect(mocks.probe).toHaveBeenCalledWith("https://fresh/b.flac");
    expect(mocks.load).toHaveBeenCalledExactlyOnceWith(
      "https://fresh/b.flac",
      expect.objectContaining({
        autoPlay: false,
        startPosition: resumePosition,
        preservePlayback: true,
      }),
    );
    expect(mocks.play).toHaveBeenCalledOnce();
    expect(status.position).toBe(resumePosition);
    expect(status.state).toBe("playing");
    expect(status.playIndex).toBe(1);
  });

  it("插件校验后等待播放响应时收到本次音源故障，仍按故障位置重新加载", async () => {
    mocks.load.mockResolvedValueOnce({
      success: true,
      data: { generation: 1, detail: { quality: lossless }, mediaInfo: { duration: 180000 } },
    });
    mocks.play.mockImplementationOnce(async () => {
      await events.handleEvent(sourceFailure);
      return { success: true };
    });
    await player.playAtIndex(1);
    expect(mocks.load).toHaveBeenCalledTimes(2);
    expect(mocks.load).toHaveBeenLastCalledWith(
      "https://plugin/b.flac",
      expect.objectContaining({ startPosition: resumePosition }),
    );
    expect(status.position).toBe(resumePosition);
    expect(status.state).toBe("playing");
  });

  it("同档换源不会重复调用前面已经报错的插件", async () => {
    qualities.b = mp3;
    mocks.pluginResolve.mockImplementation(async ({ pluginId }) => {
      if (pluginId === "a") throw new Error("source unavailable");
      return { url: `https://plugin/${pluginId}.flac` };
    });
    await player.playAtIndex(1);
    expect(mocks.pluginResolve.mock.calls.map(([args]) => args.pluginId)).toEqual(["a", "b", "c"]);
    expect(status.currentSource).toBe("https://plugin/c.flac");
    expect(mocks.play).toHaveBeenCalledOnce();
  });

  it("未取得 Hi-Res 时保留真实无损兜底，提示降级且不重复请求已验证来源", async () => {
    mocks.playerSettings.songLevel = "hi-res";
    qualities.c = { ...mp3, bitRate: 320000 };
    await player.playAtIndex(1);
    expect(mocks.load.mock.calls.map(([url]) => url)).toEqual(["https://plugin/b.flac"]);
    expect(mocks.probe).toHaveBeenCalledTimes(4);
    expect(
      mocks.pluginResolve.mock.calls
        .filter(([args]) => args.pluginId === "b")
        .map(([args]) => args.quality),
    ).toEqual(["hi-res"]);
    expect(
      mocks.pluginResolve.mock.calls.every(([args]) =>
        ["hi-res", "lossless"].includes(args.quality),
      ),
    ).toBe(true);
    expect(mocks.play).toHaveBeenCalledOnce();
    expect(mocks.warning).toHaveBeenCalledExactlyOnceWith("player.qualityFallback");
    expect(mocks.recordMusicSuccess).toHaveBeenCalledExactlyOnceWith("b");
  });

  it.each([true, false])(
    "插件优先 %s 时，首次播放无损满 20 秒写入实际档位，再次点播放本地",
    async (prefer) => {
      mocks.songCache.enabled = true;
      mocks.playerSettings.songLevel = "hi-res";
      mocks.playerSettings.preferPluginSource = prefer;
      qualities.c = mp3;
      qualities.official = lossless;
      const files = new Map<string, string>();
      mocks.cacheLookup.mockImplementation(async (key: string) => files.get(key) ?? null);
      mocks.cacheFetch.mockImplementation(async (key: string) => files.set(key, "cache/next.flac"));
      const scheduler = await import("@/services/cacheScheduler");
      await player.playAtIndex(1);
      scheduler.tick(19_999);
      expect(mocks.cacheFetch).not.toHaveBeenCalled();
      scheduler.tick(20_000);
      expect(mocks.cacheFetch).toHaveBeenCalledExactlyOnceWith(
        "o:netease:next:lossless",
        "netease",
        expect.any(String),
        undefined,
        undefined,
      );
      await player.playAtIndex(0);
      mocks.pluginResolve.mockClear();
      mocks.request.mockClear();
      await player.playAtIndex(1);
      expect(status.currentSource).toBe("cache/next.flac");
      expect(mocks.pluginResolve).not.toHaveBeenCalled();
      expect(mocks.request).not.toHaveBeenCalled();
    },
  );

  it("插件只有 MP3 时仍尝试内置无损音源", async () => {
    qualities.b = mp3;
    qualities.c = mp3;
    qualities.official = lossless;
    await player.playAtIndex(1);
    expect(status.currentSource).toBe(newUrl);
    expect(mocks.load).toHaveBeenCalledOnce();
    expect(mocks.play).toHaveBeenCalledOnce();
    expect(mocks.warning).not.toHaveBeenCalled();
  });

  it("Hi-Res 全部拒绝后使用无损参数从首个插件重试，不改用户的音质设置", async () => {
    mocks.playerSettings.songLevel = "hi-res";
    mocks.request.mockResolvedValue({ data: [{ url: null, fee: 0 }] });
    qualities.c = { ...lossless, bitRate: 1800000 };
    mocks.pluginResolve.mockImplementation(async ({ pluginId, quality }) => {
      if (quality === "hi-res" || pluginId === "a") throw new Error("unsupported quality");
      return { url: `https://plugin/${pluginId}.flac` };
    });
    await player.playAtIndex(1);
    for (const id of ["a", "b", "c"]) {
      expect(
        mocks.pluginResolve.mock.calls
          .filter(([args]) => args.pluginId === id)
          .map(([args]) => args.quality),
      ).toEqual(["hi-res", "lossless"]);
    }
    expect(status.currentSource).toBe("https://plugin/c.flac");
    expect(mocks.playerSettings.songLevel).toBe("hi-res");
    expect(mocks.warning).toHaveBeenCalledOnce();
  });

  it("Hi-Res 和无损均不可用时再以 HQ 参数尝试插件", async () => {
    mocks.playerSettings.songLevel = "hi-res";
    mocks.request.mockResolvedValue({ data: [{ url: null, fee: 0 }] });
    qualities.a = { ...mp3, bitRate: 320000 };
    qualities.b = mp3;
    qualities.c = mp3;
    mocks.pluginResolve.mockImplementation(async ({ pluginId, quality }) => {
      if (quality !== "hq") throw new Error("unsupported quality");
      return { url: `https://plugin/${pluginId}.flac` };
    });
    await player.playAtIndex(1);
    for (const id of ["a", "b", "c"]) {
      const attempts = mocks.pluginResolve.mock.calls
        .filter(([args]) => args.pluginId === id)
        .map(([args]) => args.quality);
      expect(attempts.slice(0, 2)).toEqual(["hi-res", "lossless"]);
    }
    expect(mocks.pluginResolve).toHaveBeenCalledWith(
      expect.objectContaining({ pluginId: "a", quality: "hq" }),
    );
    expect(status.currentSource).toBe("https://plugin/a.flac");
    expect(mocks.play).toHaveBeenCalledOnce();
  });

  it("内置源加载失败后仍能回到已验证可播放的候选", async () => {
    mocks.playerSettings.songLevel = "hi-res";
    qualities.c = mp3;
    const load = mocks.load.getMockImplementation()!;
    mocks.load.mockImplementation((url, options) =>
      url === newUrl
        ? Promise.resolve({ success: false, error: "NETWORK_ERROR" })
        : load(url, options),
    );
    await player.playAtIndex(1);
    expect(status.currentSource).toBe("https://plugin/b.flac");
    expect(mocks.play).toHaveBeenCalledOnce();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it.each(["暂停", "停止"])("换源期间手动%s不被迟到结果恢复播放", async (action) => {
    qualities.c = mp3;
    let finish!: (result: unknown) => void;
    mocks.pluginResolve.mockImplementation(({ pluginId }) =>
      pluginId === "b"
        ? new Promise((resolve) => {
            finish = resolve;
          })
        : Promise.resolve({ url: `https://plugin/${pluginId}.flac` }),
    );
    const loading = player.playAtIndex(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.load).not.toHaveBeenCalled();
    if (action === "暂停") await player.pause();
    else await player.stop();
    finish({ url: "https://plugin/b.flac" });
    await loading;
    expect(mocks.play).not.toHaveBeenCalled();
    expect(status.state).toBe(action === "暂停" ? "paused" : "stopped");
    expect(mocks.load).toHaveBeenCalledTimes(action === "暂停" ? 1 : 0);
  });
});

describe("在线歌曲暂停后地址失效恢复", () => {
  it("暂停数小时后恢复，重新获取官方地址并从原进度续播当前歌曲", async () => {
    await vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000);
    expect(playback.getCurrentTime()).toBe(resumePosition);
    expect(mocks.request).not.toHaveBeenCalled();

    await player.play();
    let finish!: (result: unknown) => void;
    mocks.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const recovery = events.handleEvent(sourceFailure);
    await vi.advanceTimersByTimeAsync(0);
    expect(status.trackLoading).toBe(true);
    await events.handleEvent({
      type: "status",
      data: {
        state: "stopped",
        position: resumePosition,
        duration: 180000,
        volume: 1,
        speed: 1,
        isFinished: false,
      },
    });
    finish({ data: [{ url: newUrl, freeTrialInfo: null }] });
    await recovery;

    expect(mocks.request).toHaveBeenCalledExactlyOnceWith(
      "song_url",
      { id: "current", level: "exhigh" },
      { notifyAuthFailure: false },
    );
    expect(mocks.load).toHaveBeenCalledExactlyOnceWith(
      newUrl,
      expect.objectContaining({ autoPlay: true, startPosition: resumePosition }),
    );
    expect(mocks.seek).not.toHaveBeenCalled();
    expect(mocks.play).toHaveBeenCalledOnce();
    expect(media.track?.id).toBe("current");
    expect(status.playIndex).toBe(0);
    expect(status.currentSource).toBe(newUrl);
    expect(status.state).toBe("playing");
    expect(status.position).toBe(resumePosition);
    expect(playback.getCurrentTime()).toBe(resumePosition);
    expect(status.trackLoading).toBe(false);
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("保持暂停时收到源失效，刷新地址和进度但不自动播放", async () => {
    await events.handleEvent(sourceFailure);
    expect(status.state).toBe("paused");
    expect(status.position).toBe(resumePosition);
    expect(media.track?.id).toBe("current");
    expect(mocks.load).toHaveBeenCalledWith(
      newUrl,
      expect.objectContaining({ startPosition: resumePosition }),
    );
    expect(mocks.play).not.toHaveBeenCalled();
  });

  it.each([false, true])("重新取址仍无音源时保留当前歌曲，恢复播放=%s", async (resume) => {
    if (resume) await player.play();
    mocks.request.mockResolvedValueOnce({ data: [{ url: null, fee: 0 }] });
    await events.handleEvent(sourceFailure);
    await vi.advanceTimersByTimeAsync(2000);
    expect(media.track?.id).toBe("current");
    expect(status.state).toBe("paused");
    expect(mocks.request.mock.calls.map((call) => call[1].id)).toEqual(["current"]);
    expect(mocks.seek).not.toHaveBeenCalled();
  });

  it.each(["停止", "切歌"])("取址期间手动%s，旧地址返回后不复活旧歌曲", async (action) => {
    await player.play();
    let finish!: (result: unknown) => void;
    mocks.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const recovery = events.handleEvent(sourceFailure);
    await vi.advanceTimersByTimeAsync(0);
    if (action === "停止") await player.stop();
    else await player.nextTrack();
    mocks.load.mockClear();
    mocks.play.mockClear();
    finish({ data: [{ url: newUrl, freeTrialInfo: null }] });
    await recovery;
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.seek).not.toHaveBeenCalled();
    expect(mocks.play).not.toHaveBeenCalled();
    expect(status.state).toBe(action === "停止" ? "stopped" : "playing");
    expect(media.track?.id).toBe(action === "停止" ? "current" : "next");
  });

  it("换源加载期间手动停止，迟到的加载响应不能重新播放", async () => {
    await player.play();
    let finish!: (result: unknown) => void;
    mocks.load.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const recovery = events.handleEvent(sourceFailure);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.load).toHaveBeenCalledOnce();
    await player.stop();
    mocks.load.mockClear();
    mocks.play.mockClear();
    finish({ success: true, data: { detail: {}, mediaInfo: { duration: 180000 } } });
    await recovery;
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.play).not.toHaveBeenCalled();
    expect(status.state).toBe("stopped");
  });

  it.each([false, true])("重新取址期间用户暂停，音源可用=%s 时仍保持暂停", async (available) => {
    await player.play();
    let finish!: (result: unknown) => void;
    mocks.request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const recovery = events.handleEvent(sourceFailure);
    await vi.advanceTimersByTimeAsync(0);
    await player.pause();
    mocks.play.mockClear();
    finish({ data: [{ url: available ? newUrl : null, freeTrialInfo: null }] });
    await recovery;
    expect(mocks.play).not.toHaveBeenCalled();
    expect(status.state).toBe("paused");
    expect(status.position).toBe(resumePosition);
    expect(media.track?.id).toBe("current");
  });

  it("同一个原生故障只重新取址一次，过期换址成功后不提示", async () => {
    await events.handleEvent(sourceFailure);
    await events.handleEvent(sourceFailure);
    expect(mocks.request).toHaveBeenCalledOnce();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("按接口有效期静默换址重播，直接从本曲开头加载", async () => {
    const start = Date.now();
    mocks.request.mockResolvedValueOnce({ data: [{ url: oldUrl, expi: 2 }] });
    expect(await player.reloadCurrentTrack(false)).toBe(true);
    expect(mocks.load).toHaveBeenCalledWith(
      oldUrl,
      expect.objectContaining({ refreshAt: start + 2000 }),
    );
    await player.play();
    await vi.advanceTimersByTimeAsync(2000);
    mocks.seek.mockResolvedValueOnce({ success: false, error: "MEDIA_URL_EXPIRED" });
    await player.restartCurrentTrack();
    expect(mocks.load).toHaveBeenLastCalledWith(
      newUrl,
      expect.objectContaining({ startPosition: 0, autoPlay: true }),
    );
    expect(mocks.seek).toHaveBeenCalledExactlyOnceWith(0, true);
    expect(mocks.play).toHaveBeenCalledOnce();
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("没有有效期的 QQ 音乐地址遭拒时只刷新一次", async () => {
    const qq = vi.mocked((await import("@/apis/song/qqmusic")).resolveQQMusicUrl);
    qq.mockResolvedValue({ available: true, url: newUrl, isTrial: false });
    media.setTrack({ ...tracks[0]!, source: "qqmusic" });
    status.repeatMode = "one";
    await player.play();
    const failure = { ...sourceFailure.data, error: "PLAYBACK_FAILED" };
    await events.handleEvent({ type: "sourceError", data: failure });
    expect(mocks.load).toHaveBeenCalledWith(
      newUrl,
      expect.objectContaining({ autoPlay: true, startPosition: resumePosition }),
    );
    expect(mocks.toast).not.toHaveBeenCalled();
    await events.handleEvent({ type: "sourceError", data: { ...failure, generation: 2 } });
    expect(qq).toHaveBeenCalledOnce();
    expect(mocks.toast).toHaveBeenCalledOnce();
  });

  it("等待下一首取址期间暂停，加载时直接保持静音", async () => {
    const url = Promise.withResolvers<unknown>();
    mocks.request.mockReturnValueOnce(url.promise);
    const loading = player.nextTrack();
    await vi.advanceTimersByTimeAsync(0);
    await player.pause();
    url.resolve({ data: [{ url: newUrl }] });
    await loading;
    expect(mocks.load).toHaveBeenCalledWith(newUrl, expect.objectContaining({ autoPlay: false }));
    expect(status.state).toBe("paused");
  });

  it.each(["取址", "加载"])("换源%s期间先暂停再播放，最后一次操作生效", async (stage) => {
    const pending = Promise.withResolvers<unknown>();
    await player.play();
    if (stage === "取址") mocks.request.mockReturnValueOnce(pending.promise);
    else mocks.load.mockReturnValueOnce(pending.promise);
    const recovery = events.handleEvent(sourceFailure);
    await vi.advanceTimersByTimeAsync(0);
    await player.pause();
    await player.play();
    pending.resolve(
      stage === "取址"
        ? { data: [{ url: newUrl }] }
        : {
            success: true,
            data: {
              detail: {},
              mediaInfo: { duration: 180000 },
              playback: {
                position: resumePosition,
                state: "paused",
                speed: 1,
                timestamp: Date.now(),
              },
            },
          },
    );
    await recovery;
    if (stage === "取址") expect(mocks.load.mock.lastCall?.[1].autoPlay).toBe(true);
    else expect(mocks.play).toHaveBeenCalledTimes(2);
    expect(status.state).toBe("playing");
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("过期预检后未取得新地址，保留正在播放的旧流与实际位置", async () => {
    await player.play();
    mocks.seek.mockResolvedValueOnce({ success: false, error: "MEDIA_URL_EXPIRED" });
    mocks.request.mockResolvedValueOnce({ data: [{ url: null, fee: 0 }] });
    await player.seek(65000);
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.pause).not.toHaveBeenCalled();
    expect(status.state).toBe("playing");
    expect(status.position).toBe(resumePosition);
  });

  it.each([1, 2])("提前收到故障时仅恢复本次加载的代次 %s", async (generation) => {
    mocks.load.mockImplementationOnce(async () => {
      await events.handleEvent(sourceFailure);
      return { success: true, data: { generation, detail: {}, mediaInfo: { duration: 180000 } } };
    });
    await player.nextTrack();
    expect(mocks.load).toHaveBeenCalledTimes(generation === sourceFailure.data.generation ? 2 : 1);
    expect(status.state).toBe("playing");
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("极短曲在加载响应前结束时只前进一首", async () => {
    mocks.load.mockImplementationOnce(async () => {
      await events.handleEvent({ type: "ended", generation: 7 });
      return { success: true, data: { generation: 7, detail: {}, mediaInfo: { duration: 1 } } };
    });
    await player.nextTrack();
    await vi.advanceTimersByTimeAsync(0);
    expect(media.track?.id).toBe("last");
    expect(mocks.load).toHaveBeenCalledTimes(2);
  });

  it("外部定位等待换源完成后返回成功", async () => {
    const respond = vi.fn();
    window.api.player.respondSeek = respond;
    await player.play();
    mocks.seek.mockResolvedValueOnce({ success: false, error: "MEDIA_URL_EXPIRED" });
    await events.handleEvent({ type: "seekTo", data: { position: 65000, requestId: "seek-1" } });
    expect(mocks.load).toHaveBeenCalledWith(
      newUrl,
      expect.objectContaining({ autoPlay: true, startPosition: 65000 }),
    );
    expect(respond).toHaveBeenCalledExactlyOnceWith("seek-1", true);
  });
});
