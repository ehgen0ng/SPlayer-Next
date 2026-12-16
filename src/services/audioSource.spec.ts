import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";
import type { PluginInfo } from "@shared/types/plugin";
import { ErrorCode } from "@shared/types/errors";

const mocks = vi.hoisted(() => ({
  netease: vi.fn(),
  qqmusic: vi.fn(),
  kugou: vi.fn(),
  error: vi.fn(),
  lookup: vi.fn(),
  cacheLookup: vi.fn(),
  cacheFetch: vi.fn(),
  pluginResolve: vi.fn(),
  pluginSearch: vi.fn(),
  searchSongs: vi.fn(),
  probe: vi.fn(),
  plugins: [] as PluginInfo[],
  settings: {
    player: {
      songLevel: "hq",
      allowTrialPlay: false,
      preferPluginSource: false,
      crossPlatformSource: true,
      verifySourceArtist: false,
      verifySourceDuration: false,
    },
    system: { cache: { songCache: { enabled: false } } },
  },
}));
vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => mocks.settings,
}));
vi.mock("@/stores/plugins", () => ({
  usePluginsStore: () => ({ list: mocks.plugins, orderedList: mocks.plugins }),
}));
vi.mock("@/stores/user", () => ({ useUserStore: () => ({ isLoggedIn: false }) }));
vi.mock("@/apis/search", () => ({ searchSongs: mocks.searchSongs }));
vi.mock("@/apis/song/netease", () => ({ resolveNeteaseUrl: mocks.netease }));
vi.mock("@/apis/song/qqmusic", () => ({ resolveQQMusicUrl: mocks.qqmusic }));
vi.mock("@/apis/song/kugou", () => ({ resolveKugouUrl: mocks.kugou }));
vi.mock("@/utils/errors", () => ({ handleError: mocks.error }));
import { resolveTrackSource } from "./audioSource";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lookup.mockReset().mockResolvedValue(null);
  mocks.cacheLookup.mockReset().mockResolvedValue(null);
  mocks.cacheFetch.mockReset().mockResolvedValue("C:/cache/lossless.bin");
  mocks.pluginResolve.mockReset();
  mocks.pluginSearch.mockReset().mockResolvedValue({ items: [] });
  mocks.searchSongs.mockReset().mockResolvedValue({ items: [] });
  mocks.probe.mockReset().mockResolvedValue({
    success: true,
    data: { codec: "flac", sampleRate: 96000, bitsPerSample: 24, channels: 2, bitRate: 3000000 },
  });
  mocks.plugins = [];
  mocks.settings.player.crossPlatformSource = true;
  mocks.settings.player.preferPluginSource = false;
  mocks.settings.player.allowTrialPlay = false;
  mocks.settings.player.verifySourceArtist = false;
  mocks.settings.player.verifySourceDuration = false;
  mocks.settings.system.cache.songCache.enabled = false;
  Object.assign(window, {
    api: {
      download: { lookup: mocks.lookup },
      cache: { song: { lookup: mocks.cacheLookup, fetch: mocks.cacheFetch } },
      plugins: { resolveUrl: mocks.pluginResolve, search: mocks.pluginSearch },
      player: { probeSource: mocks.probe },
    },
  });
});

describe("优先播放下载文件", () => {
  it("远端流媒体只返回身份占位符，凭据和播放会话由主进程解析", async () => {
    const result = await resolveTrackSource({
      id: "server:remote",
      source: "streaming",
      serverId: "server",
      originalId: "remote",
      title: "歌曲",
      artists: [],
      duration: 1000,
    });
    expect(result?.source).toBe("streaming://server/remote");
  });
  it("命中下载后跳过缓存和在线地址解析", async () => {
    mocks.settings.system.cache.songCache.enabled = true;
    mocks.lookup.mockResolvedValueOnce("C:/downloads/song.flac");
    const track: Track = { id: "1", title: "test", source: "netease", artists: [], duration: 1000 };
    expect(await resolveTrackSource(track)).toEqual({
      source: "C:/downloads/song.flac",
      fromCache: false,
      provider: "download",
    });
    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith({ source: "netease", id: "1" });
    expect(mocks.cacheLookup).not.toHaveBeenCalled();
    expect(mocks.netease).not.toHaveBeenCalled();
  });

  it("流媒体下载按服务器身份查询，并跳过远端地址解析", async () => {
    mocks.lookup.mockResolvedValueOnce("C:/downloads/stream.flac");
    await resolveTrackSource({
      id: "song",
      source: "streaming",
      serverId: "server",
      originalId: "remote",
      title: "stream",
      artists: [],
      duration: 1000,
    });
    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith({
      source: "streaming",
      id: "song",
      serverId: "server",
      originalId: "remote",
    });
  });

  it("下载查询异常时继续在线解析", async () => {
    mocks.lookup.mockRejectedValueOnce(new Error("database error"));
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://music/song",
      isTrial: false,
    });
    const result = await resolveTrackSource({
      id: "1",
      source: "netease",
      title: "test",
      artists: [],
      duration: 1000,
    });
    expect(result?.source).toBe("https://music/song");
    expect(mocks.netease).toHaveBeenCalledOnce();
  });
});

describe("插件音源优先级", () => {
  const track: Track = {
    id: "song-mid",
    source: "qqmusic",
    title: "歌曲",
    artists: [],
    duration: 1000,
  };
  beforeEach(() => {
    mocks.settings.player.preferPluginSource = true;
    mocks.plugins = [
      {
        manifest: {
          id: "audio",
          name: "音源",
          version: "1.0.0",
          grant: [],
          apiLevel: 1,
          hash: "test",
          installedAt: 0,
          fileName: "audio.js",
        },
        enabled: true,
        status: {
          state: "ready",
          sources: {
            tx: { name: "QM", actions: ["musicUrl"] },
            wy: { name: "NCM", actions: ["musicUrl"] },
            kg: { name: "KG", actions: ["musicUrl"] },
          },
        },
      },
    ];
    mocks.pluginResolve.mockResolvedValue({ url: "https://plugin/song" });
    for (const source of ["netease", "qqmusic", "kugou"] as const) {
      mocks[source]
        .mockReset()
        .mockResolvedValue({ available: true, url: "https://official/song", isTrial: false });
    }
  });

  it.each(["netease", "qqmusic", "kugou"] as const)(
    "%s 开启后优先使用插件并传递所选音质",
    async (source) => {
      expect(await resolveTrackSource({ ...track, source })).toMatchObject({
        provider: "plugin",
        source: "https://plugin/song",
        pluginId: "audio",
      });
      expect(mocks.pluginResolve).toHaveBeenCalledWith(expect.objectContaining({ quality: "hq" }));
      expect(mocks[source]).not.toHaveBeenCalled();
    },
  );

  describe("跨平台找音源", () => {
    const original: Track = {
      ...track,
      title: "一再问究竟",
      artists: [{ name: "歌手" }],
      duration: 230000,
    };
    const wy: Track = { ...original, source: "netease", id: "123" };
    const kg: Track = { ...original, source: "kugou", id: "hash" };
    const full = {
      codec: "flac",
      sampleRate: 96000,
      bitsPerSample: 24,
      channels: 2,
      bitRate: 3000000,
      duration: original.duration,
    };
    beforeEach(() => {
      mocks.settings.player.verifySourceDuration = true;
      mocks.qqmusic.mockResolvedValue({ available: true, isTrial: true, url: "trial" });
      mocks.pluginResolve.mockImplementation(async ({ source }) => ({
        url: source === "tx" ? "clip" : source,
      }));
      mocks.probe.mockImplementation(async (url) => ({
        success: true,
        data: url === "clip" ? { ...full, duration: 60000 } : full,
      }));
      mocks.searchSongs.mockImplementation(async (platform) => ({
        items: platform === "netease" ? [wy] : [],
      }));
    });

    it("原平台先达标时无需等待任何跨平台搜索，迟到的匹配不再取址", async () => {
      const search = Promise.withResolvers<{ items: Track[] }>();
      mocks.searchSongs.mockReturnValue(search.promise);
      mocks.pluginResolve.mockResolvedValue({ url: "full" });
      expect(await resolveTrackSource(original)).toMatchObject({ source: "full" });
      expect(mocks.searchSongs.mock.calls.map(([platform]) => platform)).toEqual([
        "netease",
        "kugou",
      ]);
      search.resolve({ items: [wy] });
      await new Promise((done) => setTimeout(done, 0));
      expect(mocks.pluginResolve).toHaveBeenCalledOnce();
    });

    it.each(["hq", "hi-res"] as const)(
      "前台 %s 同时请求所有插件和平台，原平台未返回时即可播放酷狗",
      async (level) => {
        const hold = Promise.withResolvers<{ url: string }>();
        const plugin = mocks.plugins[0];
        mocks.plugins = Array.from({ length: 6 }, (_, i) => ({
          ...plugin,
          manifest: { ...plugin.manifest, id: "multi-" + i },
        }));
        mocks.searchSongs.mockImplementation(async (platform) => ({
          items: [platform === "netease" ? wy : kg],
        }));
        mocks.pluginResolve.mockImplementation(({ pluginId, source }) =>
          pluginId === "multi-5" && source === "kg"
            ? Promise.resolve({ url: "fast" })
            : hold.promise,
        );
        try {
          expect(await resolveTrackSource(original, { quality: level })).toMatchObject({
            source: "fast",
            pluginId: "multi-5",
          });
          expect(mocks.pluginResolve).toHaveBeenCalledTimes(18);
          for (const plugin of mocks.plugins) {
            const calls = mocks.pluginResolve.mock.calls.filter(
              ([args]) => args.pluginId === plugin.manifest.id,
            );
            expect(calls.map(([args]) => args.source).sort()).toEqual(["kg", "tx", "wy"]);
          }
          expect(mocks.searchSongs).toHaveBeenCalledTimes(2);
          expect(mocks.qqmusic).not.toHaveBeenCalled();
        } finally {
          hold.resolve({ url: "late" });
        }
        await new Promise((done) => setTimeout(done, 0));
        expect(mocks.probe).toHaveBeenCalledExactlyOnceWith("fast");
      },
    );

    it("补查 Hi-Res 仍同时启动六个插件的三个平台候选，同一地址只探测一次", async () => {
      const hold = Promise.withResolvers<{ url: string }>();
      const plugin = mocks.plugins[0];
      mocks.plugins = Array.from({ length: 6 }, (_, i) => ({
        ...plugin,
        manifest: { ...plugin.manifest, id: "upgrade-" + i },
      }));
      mocks.searchSongs.mockImplementation(async (platform) => ({
        items: [platform === "netease" ? wy : kg],
      }));
      mocks.pluginResolve.mockReturnValue(hold.promise);
      const selection = resolveTrackSource(original, {
        quality: "hi-res",
        waitForAll: true,
        hiResOnly: true,
        skipDownloaded: true,
        skipCache: true,
      });
      try {
        await vi.waitFor(() => expect(mocks.pluginResolve).toHaveBeenCalledTimes(18));
        expect(mocks.searchSongs).toHaveBeenCalledTimes(2);
        expect(mocks.pluginResolve.mock.calls.every(([args]) => args.quality === "hi-res")).toBe(
          true,
        );
      } finally {
        hold.resolve({ url: "same" });
      }
      expect(await selection).toMatchObject({ verifiedQuality: full });
      expect(mocks.probe).toHaveBeenCalledExactlyOnceWith("same");
    });

    it("预载转前台直接复用网易云的达标音源，不重复跨平台搜索和探测", async () => {
      const slow = Promise.withResolvers<{ url: string }>();
      const foreground = new AbortController();
      mocks.pluginResolve.mockImplementation(({ source }) =>
        source === "tx" ? slow.promise : Promise.resolve({ url: source }),
      );
      const settled = vi.fn();
      const selection = resolveTrackSource(original, {
        quality: "hi-res",
        waitForAll: true,
        foregroundSignal: foreground.signal,
      }).then(settled);
      await vi.waitFor(() => expect(mocks.probe).toHaveBeenCalledWith("wy"));
      expect(settled).not.toHaveBeenCalled();
      foreground.abort();
      await selection;
      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({ source: "wy", provider: "plugin", verifiedQuality: full }),
      );
      slow.resolve({ url: "late" });
      await new Promise((done) => setTimeout(done, 0));
      expect(mocks.searchSongs).toHaveBeenCalledTimes(2);
      expect(mocks.pluginResolve).toHaveBeenCalledTimes(2);
      expect(mocks.probe).toHaveBeenCalledOnce();
    });

    it("原平台超时和其他搜索未结束时，从选源开始计满三秒即用酷狗的真实无损", async () => {
      vi.useFakeTimers();
      const slow = Promise.withResolvers<{ url: string }>();
      const search = Promise.withResolvers<{ items: Track[] }>();
      mocks.searchSongs.mockImplementation((platform) =>
        platform === "kugou"
          ? new Promise((done) => setTimeout(() => done({ items: [kg] }), 1000))
          : search.promise,
      );
      mocks.pluginResolve.mockImplementation(({ source, quality }) =>
        source === "kg" ? Promise.resolve({ url: quality }) : slow.promise,
      );
      mocks.probe.mockImplementation(async (url) => ({
        success: true,
        data:
          url === "hi-res"
            ? { ...full, codec: "mp3", bitRate: 128000 }
            : { ...full, bitsPerSample: 16 },
      }));
      const settled = vi.fn();
      try {
        const selection = resolveTrackSource(original, { quality: "hi-res" }).then(settled);
        await vi.advanceTimersByTimeAsync(2999);
        expect(settled).not.toHaveBeenCalled();
        expect(mocks.pluginResolve.mock.calls.map(([args]) => [args.source, args.quality])).toEqual(
          [
            ["tx", "hi-res"],
            ["kg", "hi-res"],
            ["kg", "lossless"],
          ],
        );
        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toHaveBeenCalledWith(
          expect.objectContaining({ source: "lossless", provider: "plugin" }),
        );
        await selection;
      } finally {
        slow.resolve({ url: "late" });
        search.resolve({ items: [] });
        vi.useRealTimers();
      }
    });

    it("预载在原平台达标后仍等待其他平台，按实际音质选出更好的同档音源", async () => {
      const pending = Promise.withResolvers<{ items: Track[] }>();
      mocks.searchSongs.mockImplementation(async (platform) =>
        platform === "netease" ? pending.promise : { items: [] },
      );
      mocks.pluginResolve.mockImplementation(async ({ source }) => ({ url: source }));
      mocks.probe.mockImplementation(async (url) => ({
        success: true,
        data: { ...full, bitRate: url === "wy" ? 4000000 : 3000000 },
      }));
      const settled = vi.fn();
      const selection = resolveTrackSource(original, { waitForAll: true, quality: "hi-res" }).then(
        settled,
      );
      await new Promise((done) => setTimeout(done, 0));
      expect(mocks.probe).toHaveBeenCalledWith("tx");
      expect(settled).not.toHaveBeenCalled();
      pending.resolve({ items: [wy] });
      await selection;
      expect(settled).toHaveBeenCalledWith(
        expect.objectContaining({
          source: "wy",
          verifiedQuality: expect.objectContaining({ bitRate: 4000000 }),
        }),
      );
    });

    it("内置优先时并发搜索其他平台，原平台官方完整音源可用则无需插件取址", async () => {
      mocks.settings.player.preferPluginSource = false;
      const official = Promise.withResolvers<{
        available: boolean;
        url: string;
        isTrial: boolean;
      }>();
      mocks.qqmusic.mockReturnValue(official.promise);
      const pending = resolveTrackSource(original);
      await new Promise((done) => setTimeout(done, 0));
      expect(mocks.searchSongs).toHaveBeenCalledTimes(2);
      official.resolve({ available: true, url: "official", isTrial: false });
      expect(await pending).toMatchObject({ source: "official", provider: "official" });
      expect(mocks.pluginResolve).not.toHaveBeenCalled();
    });

    it.each([true, false])("插件优先 %s 时，关闭开关只保留原平台的试听兜底", async (prefer) => {
      mocks.settings.player.preferPluginSource = prefer;
      mocks.settings.player.allowTrialPlay = true;
      mocks.settings.player.crossPlatformSource = false;
      expect(await resolveTrackSource(original)).toMatchObject({
        provider: "trial",
        source: "trial",
      });
      expect(mocks.searchSongs).not.toHaveBeenCalled();
      expect(mocks.pluginSearch).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      "插件优先 %s 时，原平台仅有 60 秒片段则用目标平台 ID 取完整音源，缓存归原曲",
      async (prefer) => {
        mocks.settings.player.preferPluginSource = prefer;
        mocks.settings.player.allowTrialPlay = true;
        mocks.settings.system.cache.songCache.enabled = true;
        const result = await resolveTrackSource(original);
        expect(result).toMatchObject({
          source: "wy",
          provider: "plugin",
          pluginId: "audio",
          verifiedQuality: full,
        });
        expect(mocks.searchSongs).toHaveBeenCalledWith("netease", "一再问究竟 歌手", 0, 10);
        expect(mocks.pluginResolve).toHaveBeenCalledWith(
          expect.objectContaining({
            source: "wy",
            musicInfo: expect.objectContaining({ songmid: "123" }),
          }),
        );
        expect(mocks.netease).not.toHaveBeenCalled();
        await result?.cacheRequest?.("slot");
        expect(mocks.cacheFetch).toHaveBeenCalledWith(
          "o:qqmusic:v2:song-mid:hi-res",
          "qqmusic",
          "wy",
          "slot",
          undefined,
        );
      },
    );

    it("排除现场版、翻唱和时长冲突，在同曲中选择时长更接近的目标", async () => {
      mocks.searchSongs.mockImplementation(async (platform) => ({
        items:
          platform === "netease"
            ? [
                { ...wy, id: "live", title: "一再问究竟 (Live)" },
                { ...wy, id: "cover", artists: [{ name: "其他歌手" }] },
                { ...wy, id: "short", duration: 60000 },
                { ...wy, id: "other", duration: 234900 },
                { ...wy, title: "一再問究竟" },
              ]
            : [],
      }));
      Object.assign(window.api, {
        opencc: {
          convertBatch: async (names: string[]) => names.map((name) => name.replace("問", "问")),
        },
      });
      expect(await resolveTrackSource(original)).toMatchObject({ source: "wy" });
      expect(mocks.pluginResolve).toHaveBeenLastCalledWith(
        expect.objectContaining({ musicInfo: expect.objectContaining({ songmid: "123" }) }),
      );
      mocks.searchSongs.mockResolvedValue({
        items: [
          { ...wy, title: "一再问究竟 (伴奏)" },
          { ...wy, artists: [] },
          { ...wy, duration: 235001 },
        ],
      });
      expect(await resolveTrackSource(original, { silent: true })).toBeNull();
    });

    it("有搜索能力时用插件自己的候选和附加字段，跳过只能取址的未知平台", async () => {
      const plugin = mocks.plugins[0];
      if (plugin.status.state !== "ready") throw new Error("测试插件未就绪");
      plugin.status.sources = {
        other: { name: "其他平台", actions: ["musicSearch", "musicUrl"], qualities: ["sq"] },
        unknown: { name: "仅取址", actions: ["musicUrl"] },
      };
      const musicInfo = { id: "native-id", name: original.title, singer: "歌手", tokenId: "extra" };
      mocks.pluginSearch.mockResolvedValue({
        items: [
          {
            ...original,
            source: "plugin",
            plugin: { pluginId: "audio", source: "other", musicInfo },
          },
        ],
      });
      expect(await resolveTrackSource(original)).toMatchObject({
        source: "other",
        pluginId: "audio",
      });
      expect(mocks.pluginSearch).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ pluginId: "audio", source: "other", keyword: "一再问究竟 歌手" }),
      );
      expect(mocks.pluginResolve).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          source: "other",
          quality: "sq",
          musicInfo: { ...musicInfo, songmid: "native-id" },
        }),
      );
      expect(mocks.searchSongs).not.toHaveBeenCalled();
    });

    it("多个插件和降档共用一次平台搜索，跨平台的实际片段仍然被拒绝", async () => {
      const plugin = mocks.plugins[0];
      mocks.plugins.push({ ...plugin, manifest: { ...plugin.manifest, id: "second" } });
      mocks.pluginResolve.mockResolvedValue({ url: "clip" });
      mocks.settings.player.allowTrialPlay = true;
      expect(await resolveTrackSource(original, { waitForAll: true })).toMatchObject({
        source: "trial",
      });
      expect(mocks.searchSongs).toHaveBeenCalledTimes(2);
      const calls = mocks.pluginResolve.mock.calls.filter(([arg]) => arg.source === "wy");
      expect(calls.map(([arg]) => arg.pluginId)).toEqual([
        "audio",
        "second",
        "audio",
        "second",
        "audio",
        "second",
      ]);
    });

    it("同一插件的不同平台并发取址，预载按实际音质选择并保留酷狗哈希", async () => {
      mocks.searchSongs.mockImplementation(async (platform) => ({
        items: [platform === "netease" ? wy : kg],
      }));
      mocks.probe.mockImplementation(async (url) => ({
        success: true,
        data: {
          ...full,
          duration: url === "clip" ? 60000 : 230000,
          bitsPerSample: url === "wy" ? 16 : 24,
        },
      }));
      expect(await resolveTrackSource(original, { waitForAll: true })).toMatchObject({
        source: "kg",
        pluginId: "audio",
      });
      expect(mocks.pluginResolve).toHaveBeenCalledWith(
        expect.objectContaining({
          source: "kg",
          musicInfo: expect.objectContaining({ hash: "hash" }),
        }),
      );
    });

    it("前台达标即播，较慢的搜索返回后不再取址", async () => {
      let finish!: (result: { items: Track[] }) => void;
      const slow = new Promise((done) => {
        finish = done;
      });
      mocks.searchSongs.mockImplementation(async (platform) =>
        platform === "netease" ? slow : { items: [kg] },
      );
      expect(await resolveTrackSource(original)).toMatchObject({ source: "kg" });
      finish({ items: [wy] });
      await new Promise((done) => setTimeout(done, 0));
      expect(mocks.pluginResolve).not.toHaveBeenCalledWith(
        expect.objectContaining({ source: "wy" }),
      );
    });

    it("取消预载后，迟到的跨平台搜索结果不会继续取址", async () => {
      const abort = new AbortController();
      mocks.searchSongs.mockImplementation(async () => {
        abort.abort();
        return { items: [wy] };
      });
      expect(
        await resolveTrackSource(original, {
          signal: abort.signal,
          waitForAll: true,
          silent: true,
        }),
      ).toBeNull();
      expect(mocks.pluginResolve).not.toHaveBeenCalledWith(
        expect.objectContaining({ source: "wy" }),
      );
    });

    it("跳过的插件不会触发搜索，搜索失败保留原平台错误", async () => {
      const onError = vi.fn();
      await resolveTrackSource(original, { skipPluginIds: ["audio"], silent: true });
      expect(mocks.searchSongs).not.toHaveBeenCalled();
      mocks.searchSongs.mockRejectedValue(new Error("offline"));
      expect(await resolveTrackSource(original, { silent: true, onError })).toBeNull();
      expect(onError).toHaveBeenCalledWith(ErrorCode.NETEASE_TRIAL_DISABLED);
    });
  });

  it("QM 高音质请求保留歌曲标识并传递独立的媒体文件标识", async () => {
    await resolveTrackSource({ ...track, mediaId: "media-mid" }, { quality: "hi-res" });
    expect(mocks.pluginResolve).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        source: "tx",
        quality: "hi-res",
        musicInfo: expect.objectContaining({
          id: "song-mid",
          songmid: "song-mid",
          songId: "song-mid",
          strMediaMid: "media-mid",
          mediaMid: "media-mid",
          media_mid: "media-mid",
        }),
      }),
    );
  });

  it("自动选源按声明跳过 Hi-Res 请求，flac 返回真实 24 bit 时仍可直接选中", async () => {
    const plugin = mocks.plugins[0];
    if (plugin.status.state !== "ready") throw new Error("测试插件未就绪");
    plugin.status.sources.tx.qualities = ["lossless"];
    mocks.qqmusic.mockResolvedValue({ available: false, errorCode: ErrorCode.NETWORK_ERROR });
    expect(await resolveTrackSource(track, { quality: "hi-res" })).toMatchObject({
      provider: "plugin",
      verifiedQuality: { codec: "flac", bitsPerSample: 24 },
    });
    expect(mocks.pluginResolve).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ quality: "lossless" }),
    );
  });

  it("同平台连续超时暂停后续降档和下一首，另一平台仍可使用同一插件", async () => {
    mocks.plugins[0].manifest.id = "cooldown-integration";
    mocks.pluginResolve.mockRejectedValue(new Error("plugin request timeout"));
    mocks.qqmusic.mockResolvedValue({ available: false, errorCode: ErrorCode.NETWORK_ERROR });
    expect(await resolveTrackSource(track, { quality: "hi-res", silent: true })).toBeNull();
    expect(mocks.pluginResolve).toHaveBeenCalledTimes(3);
    expect(
      await resolveTrackSource({ ...track, id: "next" }, { quality: "hi-res", silent: true }),
    ).toBeNull();
    expect(mocks.pluginResolve).toHaveBeenCalledTimes(3);
    mocks.pluginResolve.mockResolvedValue({ url: "https://plugin/netease" });
    expect(await resolveTrackSource({ ...track, source: "netease" })).toMatchObject({
      provider: "plugin",
      source: "https://plugin/netease",
    });
  });

  it.each([
    ["netease", "o:netease:song-mid"],
    ["qqmusic", "o:qqmusic:v2:song-mid"],
    ["kugou", "o:kugou:song-mid:extra"],
  ] as const)("%s 点播 Hi-Res 可直接复用同曲无损，保留平台缓存身份", async (source, prefix) => {
    mocks.settings.system.cache.songCache.enabled = true;
    mocks.cacheLookup.mockResolvedValueOnce(null).mockResolvedValueOnce("cache/lossless");
    const song = { ...track, source, extId: "extra" };
    expect(await resolveTrackSource(song, { quality: "hi-res" })).toMatchObject({
      source: "cache/lossless",
      provider: "cache",
      losslessFallback: true,
    });
    expect(mocks.cacheLookup.mock.calls).toEqual([[`${prefix}:hi-res`], [`${prefix}:lossless`]]);
    expect(mocks.pluginResolve).not.toHaveBeenCalled();
    expect(mocks[source]).not.toHaveBeenCalled();
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it.each(["hi-res", "lossless", "hq", "sq", "lq"] as const)(
    "%s 精确命中直接返回，不触发补查",
    async (quality) => {
      mocks.settings.system.cache.songCache.enabled = true;
      mocks.cacheLookup.mockResolvedValueOnce("cache/exact");
      const result = await resolveTrackSource(track, { quality, waitForAll: true });
      expect(result?.source).toBe("cache/exact");
      expect(result?.losslessFallback).toBeUndefined();
      expect(mocks.cacheLookup).toHaveBeenCalledExactlyOnceWith(`o:qqmusic:v2:song-mid:${quality}`);
      expect(mocks.pluginResolve).not.toHaveBeenCalled();
    },
  );

  it.each(["lossless", "hq", "sq", "lq"] as const)(
    "%s 未命中时不再查询更低档缓存",
    async (quality) => {
      mocks.settings.system.cache.songCache.enabled = true;
      await resolveTrackSource(track, { quality });
      expect(mocks.cacheLookup).toHaveBeenCalledExactlyOnceWith(`o:qqmusic:v2:song-mid:${quality}`);
      expect(mocks.pluginResolve).toHaveBeenCalled();
    },
  );

  it("补查拒绝伪 Hi-Res，不再请求较低档位或重复查询本地文件", async () => {
    mocks.settings.system.cache.songCache.enabled = true;
    mocks.probe.mockResolvedValue({ success: true, data: { codec: "flac", bitsPerSample: 16 } });
    const result = await resolveTrackSource(track, {
      quality: "hi-res",
      waitForAll: true,
      hiResOnly: true,
      skipDownloaded: true,
      skipCache: true,
      silent: true,
    });
    expect(result).toBeNull();
    expect(mocks.cacheLookup).not.toHaveBeenCalled();
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.pluginResolve).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ quality: "hi-res" }),
    );
    expect(mocks.qqmusic).toHaveBeenCalledExactlyOnceWith(track, "hi-res");
    expect(mocks.cacheFetch).not.toHaveBeenCalled();
  });

  it("补查时内置接口必须探测到真实 Hi-Res 才能替换无损", async () => {
    mocks.settings.player.preferPluginSource = false;
    mocks.settings.system.cache.songCache.enabled = true;
    const options = {
      quality: "hi-res",
      waitForAll: true,
      hiResOnly: true,
      skipCache: true,
    } as const;
    mocks.probe.mockResolvedValueOnce({ success: true, data: { codec: "mp3", bitRate: 320000 } });
    expect(await resolveTrackSource(track, options)).toBeNull();
    const upgraded = await resolveTrackSource(track, options);
    await upgraded?.cacheRequest?.("slot");
    expect(mocks.cacheFetch.mock.calls[0][0]).toBe("o:qqmusic:v2:song-mid:hi-res");
  });

  it("无损以下的在线降档仍然可以播放，但不写入缓存", async () => {
    mocks.settings.system.cache.songCache.enabled = true;
    mocks.probe.mockResolvedValue({ success: true, data: { codec: "mp3", bitRate: 320000 } });
    const resolved = await resolveTrackSource(track, { quality: "hi-res", waitForAll: true });
    expect(resolved?.source).toBe("https://plugin/song");
    await resolved?.cacheRequest?.("slot");
    expect(mocks.cacheFetch).not.toHaveBeenCalled();
  });

  it("预载降级结果按实际音质写缓存，不污染 Hi-Res 缓存键", async () => {
    mocks.settings.system.cache.songCache.enabled = true;
    const resolved = await resolveTrackSource(track, { quality: "hi-res" });
    await resolved?.cacheRequest?.("slot", undefined, "lossless");
    expect(mocks.cacheFetch).toHaveBeenCalledExactlyOnceWith(
      "o:qqmusic:v2:song-mid:lossless",
      "qqmusic",
      "https://plugin/song",
      "slot",
      undefined,
    );
  });

  it("内置接口未给出音质时预载写入前补验，探测失败仍保留播放地址", async () => {
    mocks.settings.player.preferPluginSource = false;
    mocks.settings.system.cache.songCache.enabled = true;
    mocks.probe
      .mockResolvedValueOnce({ success: true, data: { codec: "flac", bitsPerSample: 16 } })
      .mockRejectedValueOnce(new Error("探测失败"));
    const result = await resolveTrackSource(track, { quality: "hi-res", waitForAll: true });
    expect(result?.provider).toBe("official");
    await result?.cacheRequest?.("slot");
    expect(mocks.cacheFetch.mock.calls[0][0]).toBe("o:qqmusic:v2:song-mid:lossless");
    expect(await result?.cacheRequest?.("retry")).toBeNull();
    expect(mocks.cacheFetch).toHaveBeenCalledOnce();
  });

  it("后台继续比较候选时跳过已确认未命中的下载和缓存查询", async () => {
    mocks.settings.system.cache.songCache.enabled = true;
    await resolveTrackSource(track, { skipDownloaded: true, skipCache: true });
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.cacheLookup).not.toHaveBeenCalled();
    expect(mocks.pluginResolve).toHaveBeenCalledOnce();
  });

  it.each(["netease", "qqmusic", "kugou"] as const)("%s 关闭后保持内置接口优先", async (source) => {
    mocks.settings.player.preferPluginSource = false;
    expect(await resolveTrackSource({ ...track, source })).toMatchObject({ provider: "official" });
    expect(mocks.pluginResolve).not.toHaveBeenCalled();
  });

  it.each(["无插件", "插件禁用", "插件异常", "无地址"])("%s 时继续使用内置接口", async (reason) => {
    if (reason === "无插件") mocks.plugins = [];
    if (reason === "插件禁用") mocks.plugins[0].enabled = false;
    if (reason === "插件异常") mocks.pluginResolve.mockRejectedValueOnce(new Error("unavailable"));
    if (reason === "无地址") mocks.pluginResolve.mockResolvedValueOnce({ url: "" });
    expect(await resolveTrackSource(track)).toMatchObject({ provider: "official" });
    expect(mocks.qqmusic).toHaveBeenCalledOnce();
  });

  it("双方失败时每档仅调用插件一次，并保留内置错误", async () => {
    mocks.pluginResolve.mockRejectedValue(new Error("unavailable"));
    mocks.qqmusic.mockResolvedValue({ available: false, errorCode: ErrorCode.NETWORK_ERROR });
    const onError = vi.fn();
    expect(await resolveTrackSource(track, { silent: true, onError })).toBeNull();
    expect(mocks.pluginResolve.mock.calls.map(([args]) => args.quality)).toEqual([
      "hq",
      "sq",
      "lq",
    ]);
    expect(onError).toHaveBeenCalledWith(ErrorCode.NETWORK_ERROR);
  });

  it("重试时跳过已失败插件并继续内置解析", async () => {
    expect(await resolveTrackSource(track, { skipPluginIds: ["audio"] })).toMatchObject({
      provider: "official",
    });
    expect(mocks.pluginResolve).not.toHaveBeenCalled();
  });

  it("内置失败后仍可通过插件回退", async () => {
    mocks.settings.player.preferPluginSource = false;
    mocks.qqmusic.mockResolvedValueOnce({
      available: false,
      errorCode: ErrorCode.URL_RESOLVE_FAILED,
    });
    expect(await resolveTrackSource(track)).toMatchObject({ provider: "plugin" });
    expect(mocks.qqmusic).toHaveBeenCalledOnce();
  });

  it.each(["verifySourceArtist", "verifySourceDuration"] as const)(
    "播放按 %s 开关排除不符插件，关闭时仍按音质择优",
    async (setting) => {
      const song = { ...track, title: "爱", artists: [{ name: "莫文蔚" }], duration: 300000 };
      mocks.probe.mockResolvedValue({
        success: true,
        data: {
          codec: "flac",
          sampleRate: 96000,
          bitsPerSample: 24,
          channels: 2,
          bitRate: 3000000,
          artist: "其他歌手",
          duration: 200000,
        },
      });
      expect(await resolveTrackSource(song)).toMatchObject({ provider: "plugin" });
      mocks.settings.player[setting] = true;
      expect(await resolveTrackSource(song)).toMatchObject({ provider: "official" });
      expect(mocks.pluginResolve).toHaveBeenLastCalledWith(
        expect.objectContaining({
          musicInfo: expect.objectContaining({ singer: "莫文蔚", interval: "05:00" }),
        }),
      );
    },
  );

  describe.each(["netease", "qqmusic"] as const)("%s 试听回退", (source) => {
    it.each([
      [false, false],
      [false, true],
      [true, false],
      [true, true],
    ])(
      "插件优先 %s、允许试听 %s 时遵守权限并豁免完整时长校验",
      async (preferPlugin, allowTrial) => {
        mocks.settings.player.preferPluginSource = preferPlugin;
        mocks.settings.player.allowTrialPlay = allowTrial;
        mocks.settings.player.verifySourceDuration = true;
        mocks.settings.system.cache.songCache.enabled = true;
        mocks.pluginResolve.mockResolvedValue({ url: "" });
        mocks.probe.mockResolvedValue({
          success: true,
          data: { codec: "mp3", bitRate: 128000, duration: 60000 },
        });
        mocks[source].mockResolvedValue({
          available: true,
          url: "https://official/RS02trial.mp3",
          isTrial: true,
        });
        const result = await resolveTrackSource(
          { ...track, source, duration: 269000 },
          { silent: true },
        );
        if (allowTrial) {
          expect(result).toMatchObject({ provider: "trial" });
          expect(result?.cacheRequest).toBeUndefined();
        } else expect(result).toBeNull();
        expect(mocks.probe).not.toHaveBeenCalled();
        expect(mocks.pluginResolve).toHaveBeenCalledTimes(preferPlugin ? 3 : 1);
      },
    );
  });

  it("QQ 试听不会抢占较低音质的完整插件音源", async () => {
    mocks.settings.player.allowTrialPlay = true;
    mocks.settings.player.verifySourceDuration = true;
    mocks.qqmusic.mockResolvedValue({
      available: true,
      url: "https://official/RS02trial.mp3",
      isTrial: true,
    });
    mocks.pluginResolve.mockImplementation(async ({ quality }) => ({
      url: quality === "sq" ? "https://plugin/full.mp3" : "",
    }));
    mocks.probe.mockResolvedValue({
      success: true,
      data: {
        codec: "mp3",
        sampleRate: 44100,
        bitsPerSample: 16,
        channels: 2,
        bitRate: 128000,
        duration: 269000,
      },
    });
    expect(await resolveTrackSource({ ...track, duration: 269000 })).toMatchObject({
      provider: "plugin",
      source: "https://plugin/full.mp3",
    });
    expect(mocks.probe).toHaveBeenCalledExactlyOnceWith("https://plugin/full.mp3");
  });

  it.each(["download", "cache"])("开启插件优先仍先播放 %s", async (provider) => {
    mocks.settings.system.cache.songCache.enabled = true;
    (provider === "download" ? mocks.lookup : mocks.cacheLookup).mockResolvedValue("C:/song.flac");
    expect(await resolveTrackSource(track)).toMatchObject({ provider, source: "C:/song.flac" });
    expect(mocks.pluginResolve).not.toHaveBeenCalled();
    expect(mocks.qqmusic).not.toHaveBeenCalled();
  });
});

describe("音源解析失败原因", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  it.each(["netease", "qqmusic", "kugou"] as const)(
    "%s API 异常不会被无插件覆盖",
    async (source) => {
      mocks[source].mockRejectedValue(new Error("fetch failed"));
      const onError = vi.fn();
      const track: Track = { id: "1", title: "test", source, artists: [], duration: 1000 };
      expect(await resolveTrackSource(track, { silent: true, onError })).toBeNull();
      expect(onError).toHaveBeenCalledExactlyOnceWith(ErrorCode.NETWORK_ERROR);
      expect(mocks.error).not.toHaveBeenCalled();
    },
  );
  it("歌曲无版权仍保留单曲错误", async () => {
    mocks.netease.mockResolvedValueOnce({
      available: false,
      errorCode: ErrorCode.NETEASE_UNAVAILABLE,
    });
    await resolveTrackSource({
      id: "1",
      title: "test",
      source: "netease",
      artists: [],
      duration: 1000,
    });
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(ErrorCode.NETEASE_UNAVAILABLE);
  });
});
