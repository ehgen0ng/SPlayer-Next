import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { reactive } from "vue";
import type { Track } from "@shared/types/player";
import type { ResolveTrackSourceOptions } from "./audioSource";

const mocks = vi.hoisted(() => ({
  settings: {
    player: {
      preloadNextTrack: true,
      songLevel: "hq",
      preferPluginSource: false,
      crossPlatformSource: true,
      allowTrialPlay: false,
      transitionMode: "crossfade",
      transitionPreference: "standard",
    },
    system: {
      cache: { songCache: { enabled: true, cacheStreaming: true } },
      lyric: { enableOnlineTTMLLyric: false },
      localLyric: { enableLocalLyricOverride: false, repoDirs: [] },
    },
    lyric: {
      lyricSourcePreference: "auto",
      lyricSourceOrder: [],
      lyricFormatOrder: [],
      smartPreferOnline: false,
      preferPluginLyric: false,
    },
    preset: { skipKeywordsSongs: false, skipTrackKeywords: [] },
  },
  status: {
    currentTrack: { id: "current" },
    state: "playing",
    trackLoading: false,
    playIndex: 0,
    fmMode: false,
    shuffleMode: "off",
  },
  candidate: { track: { id: "next", source: "netease" } },
  queue: [] as Track[],
  resolve: vi.fn(),
  probe: vi.fn(),
  prepare: vi.fn(),
  cancel: vi.fn(),
  lyric: vi.fn(),
  componentStatus: vi.fn(),
  componentSubscribe: vi.fn(),
  componentUnsubscribe: vi.fn(),
}));
vi.mock("@/stores/settings", () => ({ useSettingsStore: () => mocks.settings }));
vi.mock("@/stores/status", () => ({ useStatusStore: () => mocks.status }));
vi.mock("@/stores/media", () => ({ useMediaStore: () => ({ track: { id: "current" } }) }));
vi.mock("@/stores/streaming", () => ({ useStreamingStore: () => ({ activeServerId: "server" }) }));
vi.mock("@/stores/plugins", () => ({ usePluginsStore: () => ({ list: [], orderedList: [] }) }));
vi.mock("@/stores/queue", () => ({
  queue: {
    get value() {
      return mocks.queue;
    },
  },
}));
vi.mock("@/services/audioSource", () => ({ resolveTrackSource: mocks.resolve }));
vi.mock("@/services/lyric/preload", () => ({
  preloadLyricForTrack: mocks.lyric,
  invalidatePreloadedLyric: vi.fn(),
}));

/**
 * 模拟官方明确返回歌曲不可用
 * @param _track - 预载候选
 * @param options - 预载方接收错误码的选项
 * @returns 无可用音源
 */
const unavailableTrack = async (_track: Track, options: ResolveTrackSourceOptions) => {
  options.onError?.("NETEASE_UNAVAILABLE");
  return null;
};

describe("下一曲真实预载", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.resolve.mockReset();
    mocks.probe.mockReset();
    mocks.status = reactive({
      ...mocks.status,
      currentTrack: { id: "current" },
      playIndex: 0,
      state: "playing",
      trackLoading: false,
    });
    mocks.settings = reactive(mocks.settings);
    mocks.settings.player.preloadNextTrack = true;
    mocks.settings.player.preferPluginSource = false;
    mocks.settings.player.crossPlatformSource = true;
    mocks.settings.player.songLevel = "hq";
    mocks.settings.player.transitionMode = "crossfade";
    mocks.settings.player.transitionPreference = "standard";
    mocks.settings.system.cache.songCache = { enabled: true, cacheStreaming: true };
    mocks.candidate.track = { id: "next", source: "netease" };
    mocks.queue = [mocks.status.currentTrack, mocks.candidate.track] as Track[];
    mocks.prepare.mockResolvedValue({ ready: true, autoMixStartMs: 20_000 });
    mocks.cancel.mockResolvedValue(undefined);
    mocks.componentStatus.mockResolvedValue({ state: "missing", models: [] });
    mocks.componentSubscribe.mockReturnValue(mocks.componentUnsubscribe);
    Object.assign(window, {
      api: {
        player: {
          prepareNext: mocks.prepare,
          cancelPrepared: mocks.cancel,
          probeSource: mocks.probe,
        },
        automix: {
          onStatus: mocks.componentSubscribe,
          getStatus: mocks.componentStatus,
        },
      },
    });
  });

  afterEach(async () => {
    const preloader = await import("./nextTrackPreloader");
    preloader.disposeNextTrackPreload();
  });

  it.each(["plugin", "official"])("缓存共享入口已校验的 %s 音源", async (provider) => {
    mocks.settings.player.preferPluginSource = true;
    mocks.settings.player.songLevel = "hi-res";
    const quality = {
      codec: "flac",
      sampleRate: 44100,
      bitsPerSample: 16,
      channels: 6,
      bitRate: 2595000,
    };
    mocks.probe.mockResolvedValue({ success: true, data: quality });
    const cacheRequest = vi.fn().mockResolvedValue("C:/cache/lossless.bin");
    mocks.resolve
      .mockResolvedValueOnce({
        source: "https://music/unknown",
        provider,
        pluginId: provider === "plugin" ? "a" : undefined,
        fromCache: false,
        cacheRequest,
        verifiedQuality: quality,
      })
      .mockResolvedValue(null);
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(mocks.probe).not.toHaveBeenCalled();
    expect(cacheRequest).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.any(AbortSignal),
      "lossless",
      true,
    );
    expect(mocks.resolve).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ waitForAll: true }),
    );
    expect(mocks.prepare).toHaveBeenCalledWith(
      expect.any(String),
      "C:/cache/lossless.bin",
      undefined,
      "standard",
      undefined,
    );
    expect(preloader.consumePreloadedTrack(mocks.candidate.track as Track)?.source).toMatchObject({
      source: "C:/cache/lossless.bin",
      verifiedQuality: quality,
      fromCache: true,
    });
  });

  describe("已有完整无损缓存时后台补查 Hi-Res", () => {
    const cached = {
      source: "cache/lossless",
      provider: "cache",
      fromCache: true,
      losslessFallback: true,
    };
    const upgrade = {
      source: "https://music/hi-res",
      provider: "plugin",
      verifiedQuality: { codec: "flac", bitsPerSample: 24 },
      cacheRequest: vi.fn(),
    };

    beforeEach(() => {
      mocks.settings.player.songLevel = "hi-res";
      mocks.resolve.mockResolvedValueOnce(cached);
      upgrade.cacheRequest.mockReset().mockResolvedValue("cache-stream://hi-res");
    });

    it("补查期间切歌立即交接已有文件，取消补查并忽略迟到的结果", async () => {
      const pending = Promise.withResolvers<typeof upgrade>();
      mocks.resolve.mockReturnValueOnce(pending.promise);
      const preloader = await import("./nextTrackPreloader");
      preloader.scheduleNextTrackPreload();
      await flushPromises();
      const options = mocks.resolve.mock.calls[1][1];
      expect(options).toMatchObject({
        waitForAll: true,
        hiResOnly: true,
        skipDownloaded: true,
        skipCache: true,
        silent: true,
      });
      const result = preloader.consumePreloadedTrack(mocks.candidate.track as Track);
      expect(result?.source).toEqual(cached);
      expect(result?.selection).toBeUndefined();
      expect(options.signal.aborted).toBe(true);
      pending.resolve(upgrade);
      await flushPromises();
      expect(upgrade.cacheRequest).not.toHaveBeenCalled();
      expect(mocks.prepare).not.toHaveBeenCalled();
    });

    it.each(["没有更高音质", "下载失败", "解码失败", "槽位尚未就绪"])(
      "%s 时仍可播放无损，不能跳曲",
      async (failure) => {
        mocks.resolve.mockResolvedValueOnce(failure === "没有更高音质" ? null : upgrade);
        if (failure === "下载失败")
          upgrade.cacheRequest.mockRejectedValueOnce(new Error("下载失败"));
        if (failure === "解码失败") mocks.prepare.mockRejectedValueOnce(new Error("解码失败"));
        if (failure === "槽位尚未就绪") mocks.prepare.mockResolvedValueOnce({ ready: false });
        const preloader = await import("./nextTrackPreloader");
        preloader.scheduleNextTrackPreload();
        await flushPromises();
        expect(preloader.getPreloadPlaybackIndex()).toBeUndefined();
        const result = preloader.consumePreloadedTrack(mocks.candidate.track as Track);
        expect(result?.source).toEqual(cached);
        expect(result?.cacheLeaseId).toBeUndefined();
        expect(mocks.resolve).toHaveBeenCalledTimes(2);
      },
    );

    it.each([false, true])("Hi-Res 解码就绪为 %s 时交接正确的文件和租约", async (ready) => {
      const prepared = Promise.withResolvers<{ ready: boolean }>();
      mocks.resolve.mockResolvedValueOnce(upgrade);
      mocks.prepare.mockReturnValueOnce(prepared.promise);
      const preloader = await import("./nextTrackPreloader");
      preloader.scheduleNextTrackPreload();
      await flushPromises();
      if (ready) prepared.resolve({ ready: true });
      await flushPromises();
      const result = preloader.consumePreloadedTrack(mocks.candidate.track as Track);
      expect(result?.source?.source).toBe(ready ? "cache-stream://hi-res" : cached.source);
      expect(Boolean(result?.preparedId)).toBe(ready);
      expect(Boolean(result?.cacheLeaseId)).toBe(ready);
      if (!ready) prepared.resolve({ ready: true });
      await flushPromises();
      expect(preloader.consumePreloadedTrack(mocks.candidate.track as Track)).toBeNull();
    });
  });

  it("共用已选链接，缓存未完成时交接链接并让下载继续", async () => {
    mocks.settings.player.preferPluginSource = true;
    mocks.settings.player.songLevel = "lossless";
    const quality = {
      codec: "flac",
      sampleRate: 44100,
      bitsPerSample: 16,
      channels: 2,
      bitRate: 1033000,
    };
    mocks.probe.mockResolvedValueOnce({ success: true, data: quality }).mockResolvedValueOnce({
      success: true,
      data: { ...quality, bitRate: 2595000, channels: 6 },
    });
    let finish!: (file: string) => void;
    const bestCache = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    mocks.resolve.mockResolvedValueOnce({
      source: "https://music/b",
      provider: "plugin",
      pluginId: "b",
      fromCache: false,
      verifiedQuality: { ...quality, bitRate: 2595000, channels: 6 },
      cacheRequest: bestCache,
    });
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(mocks.resolve).toHaveBeenCalledOnce();
    expect(bestCache).toHaveBeenCalledOnce();
    expect(mocks.prepare).not.toHaveBeenCalled();
    const result = preloader.consumePreloadedTrack(mocks.candidate.track as Track);
    expect(result?.source).toMatchObject({
      source: "https://music/b",
      verifiedQuality: { bitRate: 2595000 },
    });
    expect(result?.preparedId).toBeUndefined();
    expect(mocks.cancel).not.toHaveBeenCalled();
    finish("C:/cache/b.bin");
    await flushPromises();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.cancel).toHaveBeenCalledOnce();
    expect(preloader.consumePreloadedTrack(mocks.candidate.track as Track)).toBeNull();
  });

  it("半成品缓存可以交接，PCM 未就绪也保留下载租约", async () => {
    const cacheRequest = vi.fn().mockResolvedValue("cache-stream://pending");
    mocks.resolve.mockResolvedValue({
      source: "https://music/pending",
      fromCache: false,
      provider: "plugin",
      cacheRequest,
    });
    let finish!: (result: { ready: boolean }) => void;
    mocks.prepare.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    const id = mocks.prepare.mock.calls[0]![0];
    expect(mocks.prepare.mock.calls[0]![1]).toBe("cache-stream://pending");
    const result = preloader.consumePreloadedTrack(mocks.candidate.track as Track);
    expect(result).toMatchObject({
      cacheLeaseId: id,
      source: { source: "cache-stream://pending", fromCache: true },
    });
    expect(result?.preparedId).toBeUndefined();
    expect(mocks.cancel).not.toHaveBeenCalled();
    finish({ ready: false });
    await flushPromises();
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it.each(["crossfade", "automix"])(
    "%s 切到同一首歌时仅移交一次选源，后台不再启动缓存和解码",
    async (mode) => {
      mocks.settings.player.transitionMode = mode;
      const pending = Promise.withResolvers<unknown>();
      mocks.resolve.mockReturnValueOnce(pending.promise);
      const preloader = await import("./nextTrackPreloader");
      preloader.scheduleNextTrackPreload();
      await flushPromises();
      const options = mocks.resolve.mock.calls[0]![1];
      expect(options.waitForAll).toBe(true);
      expect(options.foregroundSignal.aborted).toBe(false);
      mocks.status.playIndex = 1;
      mocks.status.currentTrack = mocks.candidate.track;
      const result = preloader.consumePreloadedTrack(mocks.candidate.track as Track);
      expect(result?.selection?.abort.signal).toBe(options.signal);
      expect(options.foregroundSignal.aborted).toBe(true);
      expect(preloader.consumePreloadedTrack(mocks.candidate.track as Track)).toBeNull();
      expect(options.signal.aborted).toBe(false);
      const source = { source: "https://music/a", provider: "plugin", cacheRequest: vi.fn() };
      pending.resolve(source);
      await expect(result?.selection?.result).resolves.toMatchObject({ source });
      await flushPromises();
      expect(source.cacheRequest).not.toHaveBeenCalled();
      expect(mocks.prepare).not.toHaveBeenCalled();
      expect(mocks.resolve).toHaveBeenCalledOnce();
    },
  );

  it("已移交的选源失败后将错误交给当前播放请求", async () => {
    const pending = Promise.withResolvers<null>();
    mocks.resolve.mockReturnValueOnce(pending.promise);
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    const result = preloader.consumePreloadedTrack(mocks.candidate.track as Track);
    pending.reject(new Error("URL_RESOLVE_FAILED"));
    await expect(result?.selection?.result).resolves.toEqual({
      source: null,
      error: "URL_RESOLVE_FAILED",
    });
    expect(mocks.resolve).toHaveBeenCalledOnce();
  });

  it.each(["歌曲", "音质", "队列"])("%s 不匹配时取消后台选源", async (change) => {
    const pending = Promise.withResolvers<null>();
    mocks.resolve.mockReturnValueOnce(pending.promise);
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    const options = mocks.resolve.mock.calls[0]![1];
    if (change === "音质") mocks.settings.player.songLevel = "lossless";
    if (change === "队列") mocks.queue = [...mocks.queue];
    const track = change === "歌曲" ? mocks.queue[0]! : (mocks.candidate.track as Track);
    expect(preloader.consumePreloadedTrack(track)).toBeNull();
    expect(options.signal.aborted).toBe(true);
    expect(options.foregroundSignal.aborted).toBe(false);
    pending.resolve(null);
  });

  it("选源期间作废后，迟到结果不能继续缓存", async () => {
    let finish!: (result: unknown) => void;
    const cacheRequest = vi.fn();
    mocks.resolve.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    const options = mocks.resolve.mock.calls[0]![1];
    preloader.invalidateNextTrackPreload();
    expect(options.signal.aborted).toBe(true);
    finish({
      source: "https://music/a",
      provider: "plugin",
      pluginId: "a",
      fromCache: false,
      cacheRequest,
    });
    await flushPromises();
    expect(cacheRequest).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.resolve).toHaveBeenCalledOnce();
  });

  it.each(["preferPluginSource", "crossPlatformSource"] as const)(
    "切换 %s 后取消旧预载并重新解析",
    async (key) => {
      mocks.resolve.mockResolvedValue({
        source: "C:/cache/next.bin",
        provider: "cache",
        fromCache: true,
      });
      const preloader = await import("./nextTrackPreloader");
      preloader.installNextTrackPreloadWatchers();
      preloader.scheduleNextTrackPreload();
      await flushPromises();
      const previous = preloader.peekPreparedTrack(mocks.candidate.track as Track)!;
      mocks.settings.player[key] = !mocks.settings.player[key];
      await flushPromises();
      expect(mocks.resolve).toHaveBeenCalledTimes(2);
      expect(mocks.cancel).toHaveBeenCalledWith(previous.preparedId);
      expect(preloader.peekPreparedTrack(mocks.candidate.track as Track)?.preparedId).not.toBe(
        previous.preparedId,
      );
    },
  );

  it("已下载歌曲直接准备原生预载槽位", async () => {
    mocks.resolve.mockResolvedValueOnce({
      source: "C:/downloads/next.flac",
      provider: "download",
      fromCache: false,
    });
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(mocks.prepare).toHaveBeenCalledWith(
      expect.any(String),
      "C:/downloads/next.flac",
      undefined,
      "standard",
      undefined,
    );
    expect(preloader.consumePreloadedTrack(mocks.candidate.track as Track)?.preparedId).toEqual(
      expect.any(String),
    );
  });

  it("AutoMix 分析不可用时将 PCM 交给交叉过渡，在途检查不能反复消费和重建槽位", async () => {
    mocks.settings.player.transitionMode = "automix";
    mocks.prepare.mockResolvedValue({ ready: true });
    mocks.resolve.mockResolvedValue({
      source: "C:/cache/next.bin",
      provider: "cache",
      fromCache: true,
    });
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    const prepared = preloader.beginPreparedTransition(mocks.candidate.track as Track);
    expect(prepared?.preparedId).toBeTruthy();
    expect(prepared?.autoMixStartMs).toBeUndefined();
    expect(mocks.prepare.mock.calls[0][3]).toBe("standard");
    for (let i = 0; i < 3; i++) {
      expect(preloader.beginPreparedTransition(mocks.candidate.track as Track)).toBeNull();
      preloader.scheduleNextTrackPreload();
      await flushPromises();
    }
    expect(mocks.prepare).toHaveBeenCalledOnce();
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(preloader.consumePreloadedTrack(mocks.candidate.track as Track)).toBeNull();
  });

  it("AutoMix 提前准备完成时不提前变速，按显示时间在计划前两秒提交", async () => {
    mocks.settings.player.transitionMode = "automix";
    mocks.prepare.mockResolvedValue({ ready: true, autoMixStartMs: 20_000 });
    mocks.resolve.mockResolvedValue({ source: "next.flac", provider: "local", fromCache: false });
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    const track = mocks.candidate.track as Track;
    expect(preloader.beginPreparedTransition(track, undefined, 10_000)).toBeNull();
    expect(preloader.beginPreparedTransition(track, undefined, 17_999)).toBeNull();
    expect(preloader.peekPreparedTrack(track)?.preparedId).toBeTruthy();
    expect(preloader.beginPreparedTransition(track, undefined, 18_000)?.preparedId).toBeTruthy();
    expect(mocks.prepare).toHaveBeenCalledOnce();
  });

  it("原生交接拒绝后保留音源等待正常切歌，后续进度检查不再创建 PCM", async () => {
    mocks.resolve.mockResolvedValue({ source: "next.flac", provider: "local", fromCache: false });
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    const prepared = preloader.beginPreparedTransition(mocks.candidate.track as Track)!;
    preloader.finishPreparedTransition(prepared.preparedId!, prepared);
    for (let i = 0; i < 3; i++) {
      preloader.scheduleNextTrackPreload();
      expect(preloader.beginPreparedTransition(mocks.candidate.track as Track)).toBeNull();
      await flushPromises();
    }
    expect(mocks.prepare).toHaveBeenCalledOnce();
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith(prepared.preparedId);
    expect(preloader.consumePreloadedTrack(mocks.candidate.track as Track)?.source?.source).toBe(
      "next.flac",
    );
  });

  it("下载进度不作废 PCM，全部组件就绪后重新准备 AutoMix", async () => {
    mocks.settings.player.transitionMode = "automix";
    mocks.resolve.mockResolvedValue({ source: "next.flac", provider: "local", fromCache: false });
    const service = await import("./automix");
    service.autoMixComponentStatus.value = {
      state: "missing",
      models: [
        { id: "beat", state: "ready", received: 1, total: 1 },
        { id: "runtime", state: "ready", received: 1, total: 1 },
      ],
    };
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    for (const received of [0, 50, 99]) {
      service.autoMixComponentStatus.value = {
        state: received === 99 ? "ready" : "downloading",
        models: [
          { id: "beat", state: "ready", received: 1, total: 1 },
          { id: "runtime", state: "ready", received: 1, total: 1 },
          {
            id: "demucs",
            state: received === 99 ? "ready" : "downloading",
            received,
            total: 99,
          },
        ],
      };
      preloader.scheduleNextTrackPreload();
      await flushPromises();
    }
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
    expect(mocks.cancel).toHaveBeenCalledOnce();
  });

  it.each([
    "NETWORK_ERROR",
    "NETWORK_TIMEOUT",
    "URL_RESOLVE_FAILED",
    "MEDIA_URL_EXPIRED",
    undefined,
  ])("B 预载返回 %s 后准备 C，重复调度不再取址 B", async (error) => {
    const third = { id: "third", source: "local" } as Track;
    mocks.queue.push(third);
    mocks.resolve
      .mockImplementationOnce(async (_, options) => {
        if (error) options.onError?.(error);
        return null;
      })
      .mockResolvedValueOnce({ source: "third.flac", provider: "local", fromCache: false });
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(mocks.resolve.mock.calls.map(([track]) => track.id)).toEqual(["next", "third"]);
    expect(preloader.getPreloadPlaybackIndex()).toBe(2);
    expect(preloader.consumePreloadedTrack(third)?.preparedId).toBeTruthy();
  });

  it("连续遇到不可播放和渐进缓存中断后直接预载第四首", async () => {
    const third = { id: "third", source: "netease" } as Track;
    const fourth = { id: "fourth", source: "local" } as Track;
    mocks.queue.push(third, fourth);
    mocks.resolve
      .mockImplementationOnce(unavailableTrack)
      .mockResolvedValueOnce({
        source: "https://music/third",
        provider: "official",
        fromCache: false,
        cacheRequest: async () => "cache-stream://third",
      })
      .mockResolvedValueOnce({ source: "fourth.flac", provider: "local", fromCache: false });
    mocks.prepare.mockResolvedValueOnce({ ready: false });
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(preloader.getPreloadPlaybackIndex()).toBe(3);
    expect(preloader.consumePreloadedTrack(fourth)?.preparedId).toBeTruthy();
    expect(mocks.cancel).toHaveBeenCalledTimes(2);
  });

  it("所有候选都取址失败时只遍历一轮，不回到当前曲或重新取址", async () => {
    mocks.queue.push({ id: "third", source: "qqmusic" } as Track);
    mocks.resolve.mockRejectedValue(new Error("NETWORK_TIMEOUT"));
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(mocks.resolve.mock.calls.map(([track]) => track.id)).toEqual(["next", "third"]);
    expect(preloader.getPreloadPlaybackIndex()).toBe(-1);
  });

  it("首个候选失败，切歌可直接接管仍在选源的后继", async () => {
    const third = { id: "third", source: "qqmusic" } as Track;
    mocks.queue.push(third);
    const pending = Promise.withResolvers<unknown>();
    mocks.resolve.mockResolvedValueOnce(null).mockReturnValueOnce(pending.promise);
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(preloader.getPreloadPlaybackIndex()).toBe(2);
    const result = preloader.consumePreloadedTrack(third);
    expect(mocks.resolve.mock.calls[1]![1].foregroundSignal.aborted).toBe(true);
    const source = { source: "https://music/third", provider: "plugin", fromCache: false };
    pending.resolve(source);
    await expect(result?.selection?.result).resolves.toMatchObject({ source });
    expect(mocks.resolve).toHaveBeenCalledTimes(2);
  });

  it("本轮全部失败后停止，显式作废后允许重新尝试", async () => {
    mocks.resolve.mockImplementationOnce(unavailableTrack).mockResolvedValueOnce({
      source: "C:/cache/next.bin",
      provider: "cache",
      fromCache: true,
    });
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(preloader.getPreloadPlaybackIndex()).toBe(-1);
    preloader.scheduleNextTrackPreload();
    expect(mocks.resolve).toHaveBeenCalledOnce();
    preloader.invalidateNextTrackPreload();
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(mocks.resolve).toHaveBeenCalledTimes(2);
    expect(mocks.prepare).toHaveBeenCalledOnce();
    expect(
      preloader.consumePreloadedTrack(mocks.candidate.track as Track)?.preparedId,
    ).toBeTruthy();
  });

  it("B 找不到音源时立即预载 C，下一首接管 C，旧队列失效后不沿用跳曲位置", async () => {
    const third = { id: "third", source: "local" } as Track;
    mocks.queue.push(third);
    mocks.resolve.mockImplementationOnce(unavailableTrack).mockResolvedValueOnce({
      source: "/music/third.flac",
      provider: "local",
      fromCache: false,
    });
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(mocks.resolve.mock.calls.map(([track]) => track.id)).toEqual(["next", "third"]);
    expect(preloader.getPreloadPlaybackIndex()).toBe(2);
    expect(preloader.peekPreparedTrack(third)?.preparedId).toBeTruthy();
    mocks.queue = [...mocks.queue];
    expect(preloader.getPreloadPlaybackIndex()).toBeUndefined();
  });

  it("当前歌曲加载完成前不启动下一曲预载", async () => {
    mocks.status.state = "loading";
    mocks.resolve.mockResolvedValue({
      source: "C:/cache/next.bin",
      provider: "cache",
      fromCache: true,
    });
    const preloader = await import("./nextTrackPreloader");
    preloader.installNextTrackPreloadWatchers();
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(mocks.resolve).not.toHaveBeenCalled();
    mocks.status.state = "playing";
    await flushPromises();
    expect(mocks.prepare).toHaveBeenCalledOnce();
  });

  it("停止播放会取消在途下载，迟到结果不能创建槽位，恢复后可重新预载", async () => {
    let finish!: (path: string) => void;
    const cacheRequest = vi.fn(
      (_id: string, _signal: AbortSignal) =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    mocks.resolve.mockResolvedValueOnce({
      source: "https://music/next",
      provider: "official",
      fromCache: false,
      cacheRequest,
    });
    const preloader = await import("./nextTrackPreloader");
    preloader.installNextTrackPreloadWatchers();
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    mocks.status.state = "stopped";
    await flushPromises();
    const [id, signal] = cacheRequest.mock.calls[0]!;
    expect(signal.aborted).toBe(true);
    expect(mocks.cancel).toHaveBeenCalledWith(id);
    finish("C:/cache/next.bin");
    await flushPromises();
    expect(mocks.prepare).not.toHaveBeenCalled();
    mocks.resolve.mockResolvedValue({
      source: "C:/cache/next.bin",
      provider: "cache",
      fromCache: true,
    });
    mocks.status.state = "playing";
    await flushPromises();
    expect(mocks.prepare).toHaveBeenCalledOnce();
  });

  it("停止后迟到的解析结果不能恢复预载", async () => {
    let finish!: (source: unknown) => void;
    mocks.resolve.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const preloader = await import("./nextTrackPreloader");
    preloader.installNextTrackPreloadWatchers();
    preloader.scheduleNextTrackPreload();
    mocks.status.state = "stopped";
    await flushPromises();
    finish({ source: "C:/cache/next.bin", provider: "cache", fromCache: true });
    await flushPromises();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(preloader.consumePreloadedTrack(mocks.candidate.track as Track)).toBeNull();
  });

  it("暂停保留在途预载，暂停后的结果仍可消费", async () => {
    let finish!: (source: unknown) => void;
    mocks.resolve.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const preloader = await import("./nextTrackPreloader");
    preloader.installNextTrackPreloadWatchers();
    preloader.scheduleNextTrackPreload();
    mocks.status.state = "paused";
    await flushPromises();
    expect(mocks.resolve).toHaveBeenCalledOnce();
    expect(mocks.cancel).not.toHaveBeenCalled();
    finish({ source: "C:/cache/next.bin", provider: "cache", fromCache: true });
    await flushPromises();
    expect(
      preloader.consumePreloadedTrack(mocks.candidate.track as Track)?.preparedId,
    ).toBeTruthy();
  });

  it("旧任务返回空值不会清理新任务的预载结果", async () => {
    let finish!: (source: null) => void;
    mocks.resolve.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    preloader.invalidateNextTrackPreload();
    mocks.resolve.mockResolvedValueOnce({
      source: "C:/cache/next.bin",
      provider: "cache",
      fromCache: true,
    });
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    const id = mocks.prepare.mock.calls[0]![0];
    finish(null);
    await flushPromises();
    expect(mocks.cancel).not.toHaveBeenCalledWith(id);
    expect(preloader.consumePreloadedTrack(mocks.candidate.track as Track)?.preparedId).toBe(id);
  });

  it("替换播放列表后等待当前曲加载完成，再准备下一首槽位", async () => {
    mocks.candidate.track.source = "local";
    mocks.resolve.mockResolvedValue({
      source: "C:/music/next.flac",
      provider: "local",
      fromCache: false,
    });
    const preloader = await import("./nextTrackPreloader");

    mocks.status.trackLoading = true;
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();

    mocks.status.trackLoading = false;
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(mocks.prepare).toHaveBeenCalledOnce();
    expect(preloader.peekPreparedTrack(mocks.candidate.track as Track)?.preparedId).toBeDefined();
  });

  it.each([
    { enabled: false, cacheStreaming: false },
    { enabled: true, cacheStreaming: false },
    { enabled: false, cacheStreaming: true },
  ])("本地歌曲不依赖网络缓存开关：%j", async (cache) => {
    mocks.settings.system.cache.songCache = cache;
    mocks.candidate.track.source = "local";
    mocks.resolve.mockResolvedValue({
      source: "C:/music/next.flac",
      provider: "local",
      fromCache: false,
    });
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(mocks.prepare).toHaveBeenCalledWith(
      expect.any(String),
      "C:/music/next.flac",
      undefined,
      "standard",
      undefined,
    );
    expect(preloader.peekPreparedTrack(mocks.candidate.track as Track)?.preparedId).toBeDefined();
  });

  it("关闭缓存时本地 CUE 仍按片段起点准备", async () => {
    mocks.settings.system.cache.songCache = { enabled: false, cacheStreaming: false };
    Object.assign(mocks.candidate.track, {
      source: "local",
      cueAudioPath: "C:/music/album.flac",
      cueStartMs: 120000,
      cueEndMs: 240000,
    });
    mocks.resolve.mockResolvedValue({
      source: "C:/music/album.flac",
      provider: "local",
      fromCache: false,
    });
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(mocks.prepare).toHaveBeenCalledWith(
      expect.any(String),
      "C:/music/album.flac",
      120000,
      "standard",
      undefined,
    );
    expect(preloader.peekPreparedTrack(mocks.candidate.track as Track)?.preparedId).toBeDefined();
  });

  it("等待缓存完成后才准备原生槽位，并将缓存路径与代次交给切歌", async () => {
    let finish!: (path: string) => void;
    const cacheRequest = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    mocks.resolve.mockResolvedValue({
      source: "https://music/next",
      refreshAt: Date.now() + 60_000,
      provider: "official",
      fromCache: false,
      cacheRequest,
    });
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(mocks.prepare).not.toHaveBeenCalled();
    finish("C:/cache/next.bin");
    await flushPromises();
    const id = mocks.prepare.mock.calls[0]![0];
    expect(mocks.prepare).toHaveBeenCalledWith(
      id,
      "C:/cache/next.bin",
      undefined,
      "standard",
      undefined,
    );
    const result = preloader.consumePreloadedTrack(mocks.candidate.track as Track);
    expect(result?.preparedId).toBe(id);
    expect(result?.source?.source).toBe("C:/cache/next.bin");
    expect(result?.source?.refreshAt).toBeUndefined();
    expect(preloader.consumePreloadedTrack(mocks.candidate.track as Track)).toBeNull();
  });

  it("队列作废会取消缓存消费者，迟到下载不得打开原生槽位", async () => {
    let finish!: (path: string) => void;
    const cacheRequest = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    mocks.resolve.mockResolvedValue({
      source: "https://music/next",
      provider: "official",
      fromCache: false,
      cacheRequest,
    });
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    preloader.invalidateNextTrackPreload();
    const [id, signal] = cacheRequest.mock.calls[0] as unknown as [string, AbortSignal];
    expect(signal.aborted).toBe(true);
    expect(mocks.cancel).toHaveBeenCalledWith(id);
    finish("C:/cache/next.bin");
    await flushPromises();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(preloader.consumePreloadedTrack(mocks.candidate.track as Track)).toBeNull();
  });

  it("PCM 未准备完时仍可消费完整缓存，并取消未就绪槽位", async () => {
    let finish!: (ready: boolean) => void;
    mocks.resolve.mockResolvedValue({
      source: "C:/cache/next.bin",
      provider: "cache",
      fromCache: true,
    });
    mocks.prepare.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
    );
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    const consumed = preloader.consumePreloadedTrack(mocks.candidate.track as Track);
    expect(consumed?.source?.source).toBe("C:/cache/next.bin");
    expect(consumed?.preparedId).toBeUndefined();
    expect(mocks.cancel).toHaveBeenCalledWith(mocks.prepare.mock.calls[0]![0]);
    finish(true);
    await flushPromises();
    expect(preloader.consumePreloadedTrack(mocks.candidate.track as Track)).toBeNull();
  });

  it("关闭缓存后不再启动预载", async () => {
    mocks.settings.system.cache.songCache.enabled = false;
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(mocks.resolve).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it("试听和缓存失败仍保留正常加载路径，不假报原生预载成功", async () => {
    mocks.resolve.mockResolvedValue({
      source: "https://music/trial",
      provider: "trial",
      fromCache: false,
    });
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(
      preloader.consumePreloadedTrack(mocks.candidate.track as Track)?.preparedId,
    ).toBeUndefined();
  });

  it.each(["关闭过渡", "修改倾向", "关闭预载"])("%s 时保留已提交交接的所有权", async (change) => {
    mocks.resolve.mockResolvedValue({
      source: "C:/cache/next.bin",
      provider: "cache",
      fromCache: true,
    });
    const preloader = await import("./nextTrackPreloader");
    preloader.installNextTrackPreloadWatchers();
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    const prepared = preloader.beginPreparedTransition(mocks.candidate.track as Track)!;
    expect(prepared.preparedId).toBeTruthy();
    if (change === "关闭过渡") mocks.settings.player.transitionMode = "none";
    if (change === "修改倾向") mocks.settings.player.transitionPreference = "eager";
    if (change === "关闭预载") mocks.settings.player.preloadNextTrack = false;
    await flushPromises();
    expect(mocks.cancel).not.toHaveBeenCalled();
    expect(mocks.prepare).toHaveBeenCalledOnce();
    expect(preloader.consumePreloadedTrack(mocks.candidate.track as Track)).toBeNull();
    expect(mocks.cancel).not.toHaveBeenCalled();
    preloader.finishPreparedTransition(prepared.preparedId!);
    await flushPromises();
    expect(mocks.cancel).toHaveBeenCalledWith(prepared.preparedId);
    expect(mocks.prepare).toHaveBeenCalledTimes(change === "关闭预载" ? 1 : 2);
  });

  it("迟到槽位通知不能取走当前备用槽位", async () => {
    mocks.resolve.mockResolvedValue({
      source: "C:/cache/next.bin",
      provider: "cache",
      fromCache: true,
    });
    const preloader = await import("./nextTrackPreloader");
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    expect(
      preloader.beginPreparedTransition(mocks.candidate.track as Track, "old-slot"),
    ).toBeNull();
    expect(preloader.peekPreparedTrack(mocks.candidate.track as Track)?.preparedId).toBeTruthy();
  });
});
