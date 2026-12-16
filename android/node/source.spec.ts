import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import type { Track } from "@shared/types/player";

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  postNative: vi.fn(),
  prepare: vi.fn(),
  events: new Map<string, (value?: string) => void>(),
}));
vi.mock("./bridge", () => ({
  invokeNative: mocks.prepare,
  postNative: mocks.postNative,
  setInvokeHandler: vi.fn(),
  nativeEvents: {
    on: (event: string, handler: (value?: string) => void) => mocks.events.set(event, handler),
  },
}));
vi.mock("@/services/onlineSource", () => ({ resolvePlaybackOnline: mocks.resolve }));
vi.mock("@/apis/login/netease", () => ({ fetchLoginStatus: vi.fn() }));
vi.mock("@/apis/netease", () => ({ NeteaseApiError: class extends Error {} }));
vi.mock("@/apis/neteaseAuth", () => ({ isExplicitNeteaseAuthFailure: vi.fn() }));
vi.mock("@main/apis/netease", () => ({
  clearNeteaseCookies: vi.fn(),
  getNeteaseCookies: () => ({}),
}));
vi.mock("@main/plugins/registry", () => ({
  pluginRegistry: { listInfo: () => [], init: vi.fn() },
}));
vi.mock("@main/plugins/router", () => ({ resolveUrl: vi.fn() }));
vi.mock("@main/store", () => ({ store: { get: vi.fn() } }));
vi.mock("@main/utils/broadcast", () => ({ broadcast: vi.fn() }));
vi.mock("@main/database", () => ({ initDatabase: vi.fn(), searchTracks: vi.fn() }));
vi.mock("@main/services/music/onlineSearch", () => ({ searchOnlineTracks: vi.fn() }));
vi.mock("@main/ipc/apis", () => ({ registerApisIpc: vi.fn() }));
vi.mock("@main/ipc/comments", () => ({ registerCommentsIpc: vi.fn() }));
vi.mock("@main/ipc/lyrics", () => ({ registerLyricsIpc: vi.fn() }));
vi.mock("@main/ipc/nowPlaying", () => ({ registerNowPlayingIpc: vi.fn() }));
vi.mock("@main/ipc/playlist", () => ({ registerPlaylistIpc: vi.fn() }));
vi.mock("@main/ipc/plugin", () => ({ registerPluginIpc: vi.fn() }));
vi.mock("@main/ipc/stats", () => ({ registerStatsIpc: vi.fn() }));
vi.mock("@main/plugins/playbackBridge", () => ({ init: vi.fn() }));
vi.mock("@main/utils/i18n", () => ({ setLocale: vi.fn() }));
vi.mock("@main/utils/logger", () => ({
  coreLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("./history", () => ({ initNativeHistory: vi.fn() }));
vi.mock("./playerControl", () => ({ applyPlaybackSnapshot: vi.fn() }));
vi.mock("@/apis/recommend/netease", () => ({ fetchPersonalFm: vi.fn(), submitFmTrash: vi.fn() }));
vi.mock("@/apis/search", () => ({ searchSongs: vi.fn() }));
import { dispatch } from "./runtime/ipc";

const consoleMethods = { ...console };
const rejectionListeners = new Set(process.listeners("unhandledRejection"));

beforeAll(async () => {
  const dlopen = vi.spyOn(process, "dlopen").mockImplementation(() => {});
  const argumentsBefore = process.argv;
  process.argv = ["node", "/app/start.cjs", "/app", "/app/lib", "test"];
  try {
    await import("./index");
    expect(mocks.postNative).toHaveBeenCalledWith({ type: "ready" });
  } finally {
    dlopen.mockRestore();
    process.argv = argumentsBefore;
    Object.assign(console, consoleMethods);
  }
});

afterAll(() => {
  for (const listener of process.listeners("unhandledRejection")) {
    if (!rejectionListeners.has(listener)) process.off("unhandledRejection", listener);
  }
});

const track: Track = {
  id: "song",
  title: "爱",
  artists: [{ name: "莫文蔚" }],
  source: "netease",
  duration: 300000,
};
const preferences = { preferPluginSource: true, allowTrialPlay: false };
const resolved = { ok: true, url: "https://music.example/song", provider: "plugin", pluginId: "a" };

beforeEach(() => {
  mocks.events.get("android:serviceStopped")?.();
  mocks.resolve.mockReset();
});

describe("车机选源 IPC 入口", () => {
  it.each([false, true])(
    "预载为 %s 时，Hi-Res 降到无损使用实际文件键，更低音质仍能在线播放",
    async (preload) => {
      mocks.resolve
        .mockResolvedValueOnce({
          ...resolved,
          verifiedQuality: { codec: "flac", bitsPerSample: 16 },
        })
        .mockResolvedValueOnce({
          ...resolved,
          verifiedQuality: { codec: "mp3", bitRate: 320000 },
        });
      const args = [track, "hi-res", preferences, "song", preload];
      await expect(dispatch("android:resolve", args)).resolves.toMatchObject({
        ok: true,
        cacheQuality: "lossless",
        cacheable: true,
      });
      await expect(dispatch("android:resolve", args)).resolves.toMatchObject({
        ok: true,
        cacheQuality: "hq",
        cacheable: false,
      });
    },
  );

  it("已有无损的后台补查只接受真实 Hi-Res 完整版", async () => {
    const args = [track, "hi-res", preferences, "upgrade", true, true];
    const verifiedQuality = { codec: "flac", bitsPerSample: 24 };
    for (const candidate of [
      resolved,
      { ...resolved, verifiedQuality: { codec: "flac", bitsPerSample: 16 } },
      { ...resolved, verifiedQuality, isTrial: true },
    ]) {
      mocks.resolve.mockResolvedValueOnce(candidate);
      await expect(dispatch("android:resolve", args)).resolves.toMatchObject({ ok: false });
    }
    mocks.resolve.mockResolvedValueOnce({ ...resolved, verifiedQuality });
    await expect(dispatch("android:resolve", args)).resolves.toMatchObject({
      ok: true,
      cacheQuality: "hi-res",
      cacheable: true,
    });
    expect(mocks.resolve.mock.calls[0][4]).toMatchObject({ waitForAll: true, hiResOnly: true });
  });

  it("未校验的 Hi-Res 地址在原生缓存前补验，探测失败不阻断播放", async () => {
    mocks.resolve.mockResolvedValue({ ...resolved, provider: "official" });
    mocks.prepare
      .mockResolvedValueOnce({ success: true, data: { codec: "flac", bitsPerSample: 16 } })
      .mockRejectedValueOnce(new Error("探测失败"));
    const args = [track, "hi-res", preferences, "cache"];
    await expect(dispatch("android:resolve", args)).resolves.toMatchObject({
      ok: true,
      cacheQuality: "lossless",
      cacheable: true,
    });
    await expect(dispatch("android:resolve", args)).resolves.toMatchObject({
      ok: true,
      url: resolved.url,
      cacheable: false,
    });
    expect(mocks.prepare).toHaveBeenCalledWith("player:probeSource", resolved.url);
  });

  it.each(["NETEASE_UNAVAILABLE", "NETWORK_TIMEOUT", "URL_RESOLVE_FAILED", "MEDIA_URL_EXPIRED"])(
    "后台 %s 交给原生队列顺延，正式播放仍独立取址并报告错误",
    async (errorCode) => {
      const failure = { ok: false, errorCode };
      mocks.resolve.mockResolvedValue(failure);
      await expect(
        dispatch("android:resolve", [track, "hq", preferences, "preload", true]),
      ).resolves.toEqual(failure);
      await expect(
        dispatch("android:resolve", [track, "hq", preferences, "foreground"]),
      ).rejects.toThrow(errorCode);
      expect(mocks.resolve).toHaveBeenCalledTimes(2);
    },
  );

  it("安卓预载保留在线地址的刷新时间", async () => {
    const refreshAt = Date.now() + 30_000;
    mocks.resolve.mockResolvedValue({ ...resolved, refreshAt });
    await expect(
      dispatch("android:resolve", [track, "hq", preferences, "preload", true]),
    ).resolves.toMatchObject({ refreshAt });
  });

  it("旧偏好在入口补齐默认值", async () => {
    mocks.resolve.mockResolvedValue(resolved);
    await dispatch("android:resolve", [track, "hq", preferences, "default"]);
    expect(mocks.resolve.mock.calls[0][0].getSettings()).toEqual({
      ...preferences,
      crossPlatformSource: true,
      verifySourceArtist: false,
      verifySourceDuration: true,
    });
  });

  it.each([
    [true, false],
    [false, true],
    [true, true],
    [false, false],
  ])("歌手校验 %s、时长校验 %s 穿过入口后仍保留原值", async (artist, duration) => {
    mocks.resolve.mockResolvedValue(resolved);
    const settings = {
      ...preferences,
      crossPlatformSource: false,
      verifySourceArtist: artist,
      verifySourceDuration: duration,
    };
    await dispatch("android:resolve", [track, "hq", settings, "explicit"]);
    expect(mocks.resolve.mock.calls[0][0].getSettings()).toEqual(settings);
  });

  it("拒绝非布尔开关，不把非法输入当作默认设置", () => {
    expect(() =>
      dispatch("android:resolve", [
        track,
        "hq",
        { ...preferences, verifySourceArtist: "true" },
        "invalid",
      ]),
    ).toThrow();
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it.each([false, true])("原生切歌接管同一轮选源，接管后音源不可用为 %s", async (unavailable) => {
    const pending = Promise.withResolvers<unknown>();
    mocks.resolve.mockReturnValueOnce(pending.promise);
    const preload = dispatch("android:resolve", [track, "hq", preferences, "next", true]);
    await flushPromises();
    const options = mocks.resolve.mock.calls[0]![4];
    mocks.events.get("android:promoteSource")!("other");
    expect(options.foregroundSignal.aborted).toBe(false);
    mocks.events.get("android:promoteSource")!("next");
    expect(options.foregroundSignal.aborted).toBe(true);
    expect(options.signal.aborted).toBe(false);
    if (unavailable) {
      pending.resolve({ ok: false, errorCode: "NETEASE_UNAVAILABLE" });
      await expect(preload).rejects.toThrow("NETEASE_UNAVAILABLE");
    } else {
      pending.resolve(resolved);
      await expect(preload).resolves.toMatchObject({ url: resolved.url });
    }
    expect(mocks.resolve).toHaveBeenCalledOnce();
  });

  it("预载不取消当前找源，取消其中一个请求不影响另一个", async () => {
    const finish: Array<(value: typeof resolved) => void> = [];
    mocks.resolve.mockImplementation(() => new Promise((done) => finish.push(done)));
    const current = dispatch("android:resolve", [track, "hq", preferences, "current"]);
    const preload = dispatch("android:resolve", [
      { ...track, id: "next" },
      "hq",
      preferences,
      "next",
      true,
    ]);
    const cancelled = expect(preload).rejects.toThrow("音源解析已取消");
    await flushPromises();
    const signals = mocks.resolve.mock.calls.map((args) => args[4].signal as AbortSignal);
    expect(mocks.resolve.mock.calls.map((args) => args[4].waitForAll)).toEqual([false, true]);
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
    mocks.events.get("android:cancelSource")!("next");
    expect(signals.map((signal) => signal.aborted)).toEqual([false, true]);
    finish.forEach((done) => done(resolved));
    await expect(current).resolves.toMatchObject({ url: resolved.url });
    await cancelled;
  });

  it("服务停止时取消全部在途选源，迟到结果不能恢复播放", async () => {
    const finish: Array<(value: typeof resolved) => void> = [];
    mocks.resolve.mockImplementation(() => new Promise((done) => finish.push(done)));
    const requests = ["current", "next"].map((id) =>
      dispatch("android:resolve", [track, "hq", preferences, id]),
    );
    const cancelled = requests.map((request) => expect(request).rejects.toThrow("音源解析已取消"));
    await flushPromises();
    mocks.events.get("android:serviceStopped")!();
    expect(mocks.resolve.mock.calls.every((args) => args[4].signal.aborted)).toBe(true);
    finish.forEach((done) => done(resolved));
    await Promise.all(cancelled);
  });
});

describe("车机后台预缓存队列入口", () => {
  it.each([
    [1, 3, "next"],
    [3, 3, "end"],
    [5, 10, "limit"],
    [4, null, "next"],
    [5, null, "limit"],
  ])("正式播放连续失败 %s 首、队列长度 %s 时执行 %s", (failures, size, action) => {
    expect(dispatch("android:playbackFailure", [failures, size])).toBe(action);
  });

  it("沿原生随机顺序尝试，失败时切歌已有下一个位置，成功立即结束", async () => {
    mocks.prepare
      .mockReset()
      .mockResolvedValueOnce(2)
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(null);
    dispatch("android:preloadQueue", ["round", 0, 5, 3, 4]);
    await flushPromises();
    expect(mocks.prepare.mock.calls).toEqual([
      ["android:prepareCandidate", "round", 3, 4],
      ["android:prepareCandidate", "round", 4, 2],
      ["android:prepareCandidate", "round", 2, -1],
    ]);
  });

  it("超过五次失败仍顺延，循环列表走完一轮就停", async () => {
    mocks.prepare
      .mockReset()
      .mockImplementation((_channel, _round, _index, fallback: number) => (fallback + 1) % 30);
    dispatch("android:preloadQueue", ["round", 0, 30, 1, 2]);
    await flushPromises();
    expect(mocks.prepare.mock.calls.map((call) => call[2])).toEqual(
      Array.from({ length: 29 }, (_, i) => i + 1),
    );
    expect(mocks.prepare.mock.lastCall?.[3]).toBe(-1);
  });

  it.each([
    [1, 0, 0],
    [0, -1, -1],
    [4, -1, -1],
  ])("队列长度 %s 且无候选时不调用原生预载", async (size, first, following) => {
    mocks.prepare.mockReset();
    dispatch("android:preloadQueue", ["round", 0, size, first, following]);
    await flushPromises();
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it("到顺序队尾或收到原生取消时不再调用下一首", async () => {
    mocks.prepare.mockReset().mockResolvedValueOnce(-1).mockResolvedValueOnce(null);
    dispatch("android:preloadQueue", ["end", 1, 4, 3, -1]);
    dispatch("android:preloadQueue", ["cancel", 0, 4, 1, 2]);
    await flushPromises();
    expect(mocks.prepare.mock.calls).toEqual([
      ["android:prepareCandidate", "end", 3, -1],
      ["android:prepareCandidate", "cancel", 1, 2],
    ]);
  });
});
