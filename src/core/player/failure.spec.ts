import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { reactive } from "vue";
import type { PlayerState, Track } from "@shared/types/player";
import { ErrorCode } from "@shared/types/errors";

const mocks = vi.hoisted(() => {
  const tracks: Track[] = ["first", "second", "third"].map((id) => ({
    id,
    title: id,
    source: "local",
    path: `C:/music/${id}.flac`,
    artists: [],
    duration: 10000,
  }));
  const queue = { value: tracks };
  const media = {
    track: null as Track | null,
    setTrack(track: Track) {
      this.track = track;
    },
    setPlaybackContext: vi.fn(),
    enrichTrack: vi.fn(),
    setLyric: vi.fn(),
  };
  const status = {
    state: "playing" as PlayerState,
    playIndex: 0,
    fmMode: false,
    repeatMode: "list",
    shuffleMode: "off",
    trackLoading: false,
    transitioning: false,
    position: 0,
    duration: 10000,
    volume: 1,
    speed: 1,
    abLoop: { enable: false },
    currentSource: null as string | null,
    get isPlaying() {
      return this.state === "playing";
    },
    get currentTrack() {
      return queue.value[this.playIndex] ?? null;
    },
  };
  return {
    tracks,
    queue,
    media,
    status,
    resolve: vi.fn(),
    load: vi.fn(),
    stop: vi.fn(),
    seek: vi.fn(),
    play: vi.fn(),
    pause: vi.fn(),
    stopAfterEnd: false,
    preloadIndex: vi.fn(),
    shuffleQueue: vi.fn(),
    fmStart: vi.fn(),
    fmNext: vi.fn(),
    transition: vi.fn(),
    toast: vi.fn(),
    alert: vi.fn(),
  };
});

vi.mock("./fm", () => ({ start: mocks.fmStart, next: mocks.fmNext }));
vi.mock("./stats", () => ({ installPlayStats: vi.fn(), onTrackEnded: vi.fn() }));
vi.mock("@/stores/status", () => ({ useStatusStore: () => mocks.status }));
vi.mock("@/stores/media", () => ({ useMediaStore: () => mocks.media }));
vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => ({
    preset: { skipKeywordsSongs: false, skipTrackKeywords: [] },
    player: { transitionMode: "crossfade", transitionPreference: "standard" },
  }),
}));
vi.mock("@/stores/streaming", () => ({ useStreamingStore: vi.fn() }));
vi.mock("@/stores/plugins", () => ({ usePluginsStore: () => ({ recordMusicSuccess: vi.fn() }) }));
vi.mock("@/stores/history", () => ({ useHistoryStore: () => ({ record: vi.fn() }) }));
vi.mock("@/stores/library", () => ({ useLibraryStore: vi.fn() }));
vi.mock("@/stores/queue", () => ({
  queue: mocks.queue,
  queueLength: {
    get value() {
      return mocks.queue.value.length;
    },
  },
  updateQueueTracks: vi.fn(),
  shuffleQueue: mocks.shuffleQueue,
}));
vi.mock("@/services/audioSource", () => ({ resolveTrackSource: mocks.resolve }));
vi.mock("@/services/nextTrackPreloader", () => ({
  getPreloadPlaybackIndex: mocks.preloadIndex,
  consumePreloadedTrack: () => null,
  peekPreparedTrack: () => null,
  invalidateNextTrackPreload: vi.fn(),
  scheduleNextTrackPreload: vi.fn(),
  beginPreparedTransition: () => ({
    preparedId: "next-slot",
    source: { source: mocks.tracks[1]!.path, provider: "local", fromCache: false },
  }),
  finishPreparedTransition: vi.fn(),
}));
vi.mock("@/services/playback", () => ({
  setCurrentTime: vi.fn((position) => position),
  setDuration: vi.fn(),
  setPlaying: vi.fn(),
  setSeeking: vi.fn(),
  setSpeed: vi.fn(),
  reset: vi.fn(),
}));
vi.mock("@/services/lyric/loader", () => ({ beginLoad: vi.fn(), loadForTrack: vi.fn() }));
vi.mock("@/services/coverLoader", () => ({ loadCoverForTrack: vi.fn() }));
vi.mock("@/services/abLoop", () => ({ reset: vi.fn() }));
vi.mock("@/services/autoClose", () => ({
  onTrackEnded: () => mocks.stopAfterEnd,
  shouldStopAfterCurrentTrack: () => false,
}));
vi.mock("@/services/cacheScheduler", () => ({ cancel: vi.fn(), schedule: vi.fn() }));
vi.mock("@/services/deviceVolume", () => ({ getDeviceVolume: vi.fn(), setDeviceVolume: vi.fn() }));
vi.mock("@/composables/useFavorite", () => ({ useFavorite: vi.fn() }));
vi.mock("@/composables/useToast", () => ({ toast: { error: mocks.toast } }));
vi.mock("@/composables/useDialog", () => ({ dialog: { alert: mocks.alert } }));
vi.mock("@/utils/color", () => ({ extractColorFromUrl: vi.fn() }));
vi.mock("@/i18n", () => ({
  default: { global: { t: (key: string) => key, te: () => true } },
}));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  mocks.queue.value = [...mocks.tracks];
  mocks.stopAfterEnd = false;
  mocks.media.track = null;
  Object.assign(mocks.status, {
    state: "playing",
    playIndex: 0,
    fmMode: false,
    repeatMode: "list",
    trackLoading: false,
    shuffleMode: "off",
    currentSource: null,
    duration: 10000,
  });
  mocks.resolve.mockImplementation(async (track: Track) => ({
    source: track.path,
    provider: "local",
    fromCache: false,
  }));
  mocks.load.mockResolvedValue({
    success: true,
    data: { detail: {}, mediaInfo: { duration: 10000 } },
  });
  mocks.stop.mockResolvedValue({ success: true });
  mocks.seek.mockResolvedValue({ success: true });
  mocks.play.mockResolvedValue({ success: true });
  mocks.pause.mockResolvedValue({ success: true });
  mocks.alert.mockResolvedValue(undefined);
  Object.assign(window, {
    api: {
      player: {
        load: mocks.load,
        stop: mocks.stop,
        seek: mocks.seek,
        play: mocks.play,
        pause: mocks.pause,
        transitionPrepared: mocks.transition,
      },
    },
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

/**
 * 模拟原生播放器发出的状态通知
 * @param state - 原生播放器状态
 * @param terminal - 是否紧接着发送曲终或音源故障事件
 */
const sendStatus = async (state: PlayerState, terminal = false): Promise<void> => {
  const { handleEvent } = await import("./events");
  await handleEvent({
    type: "status",
    terminal,
    data: { state, position: 0, duration: 0, volume: 1, speed: 1, isFinished: false },
  });
};

describe("单曲失败自动跳曲", () => {
  it("终态通知后用户暂停，迟到的曲终不能覆盖暂停状态或切歌", async () => {
    const { handleEvent } = await import("./events");
    const { pause } = await import("./index");
    await sendStatus("stopped", true);
    await pause();
    await handleEvent({ type: "ended", generation: 1 });
    expect(mocks.status.state).toBe("paused");
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it("自然单曲重播明确通知主进程开启新轮次，睡眠定时停止时不重播", async () => {
    mocks.media.track = mocks.tracks[0]!;
    mocks.status.repeatMode = "one";
    mocks.status.state = "stopped";
    /** 原生 seek 从曲尾重播时会先发送播放状态，再返回跳转结果 */
    mocks.seek.mockImplementation(async () => {
      mocks.status.state = "playing";
      return { success: true };
    });
    const { handleEvent } = await import("./events");
    await handleEvent({ type: "ended" });
    expect(mocks.seek).toHaveBeenCalledExactlyOnceWith(0, true);
    expect(mocks.play).toHaveBeenCalledOnce();
    expect(mocks.load).not.toHaveBeenCalled();
    mocks.stopAfterEnd = true;
    await handleEvent({ type: "ended" });
    expect(mocks.seek).toHaveBeenCalledOnce();
    expect(mocks.play).toHaveBeenCalledOnce();
  });

  it.each(["streaming://server/song", "C:/cache/song.flac"])(
    "流媒体单曲重播重新加载 %s，保留队列位置且不复用旧会话",
    async (source) => {
      const track: Track = {
        ...mocks.tracks[0]!,
        source: "streaming",
        serverId: "server",
        originalId: "song",
      };
      mocks.media.track = track;
      mocks.status.repeatMode = "one";
      mocks.status.state = "stopped";
      mocks.resolve.mockResolvedValue({ source, provider: "streaming", fromCache: false });
      const { handleEvent } = await import("./events");
      await handleEvent({ type: "ended" });
      expect(mocks.load).toHaveBeenCalledExactlyOnceWith(
        source,
        expect.objectContaining({ meta: track, autoPlay: true }),
      );
      expect(mocks.seek).not.toHaveBeenCalled();
      expect(mocks.play).not.toHaveBeenCalled();
      expect(mocks.status.playIndex).toBe(0);
      expect(mocks.status.state).toBe("playing");
    },
  );

  it.each(["暂停", "停止", "切歌"])(
    "流媒体重播取址期间手动%s，迟到响应不恢复旧播放",
    async (action) => {
      mocks.media.track = {
        ...mocks.tracks[0]!,
        source: "streaming",
        serverId: "server",
        originalId: "song",
      };
      mocks.status.repeatMode = "one";
      mocks.status.state = "stopped";
      let finish!: (value: unknown) => void;
      mocks.resolve.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const { handleEvent } = await import("./events");
      const player = await import("./index");
      const pending = handleEvent({ type: "ended" });
      if (action === "暂停") await player.pause();
      else if (action === "停止") await player.stop();
      else await player.nextTrack();
      mocks.load.mockClear();
      mocks.play.mockClear();
      finish({ source: "streaming://server/song", provider: "streaming", fromCache: false });
      await pending;
      expect(mocks.play).not.toHaveBeenCalled();
      expect(mocks.status.state).toBe(
        action === "暂停" ? "paused" : action === "停止" ? "stopped" : "playing",
      );
      expect(mocks.media.track?.id).toBe(action === "切歌" ? "second" : "first");
      if (action !== "暂停") expect(mocks.load).not.toHaveBeenCalled();
    },
  );

  it("流媒体重播加载失败不调用播放，重复结束通知不重复加载", async () => {
    mocks.media.track = {
      ...mocks.tracks[0]!,
      source: "streaming",
      serverId: "server",
      originalId: "song",
    };
    mocks.status.repeatMode = "one";
    let finish!: (value: unknown) => void;
    mocks.load.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { handleEvent } = await import("./events");
    const pending = handleEvent({ type: "ended" });
    await vi.advanceTimersByTimeAsync(0);
    await handleEvent({ type: "ended" });
    expect(mocks.load).toHaveBeenCalledOnce();
    finish({ success: false, error: ErrorCode.NETWORK_ERROR });
    await pending;
    expect(mocks.play).not.toHaveBeenCalled();
    expect(mocks.status.state).toBe("idle");
  });
  it.each(["手动下一首", "自然播完"])("%s 直接切入后台顺延的歌曲", async (action) => {
    mocks.preloadIndex.mockReturnValueOnce(2);
    if (action === "自然播完") await (await import("./events")).handleEvent({ type: "ended" });
    else await (await import("./index")).nextTrack();
    expect(mocks.status.playIndex).toBe(2);
    expect(mocks.media.track?.id).toBe("third");
    expect(mocks.load).toHaveBeenCalledOnce();
  });

  it("随机播放只走完剩余队尾时，正式切歌沿用队列原有的重新洗牌", async () => {
    mocks.status.shuffleMode = "on";
    mocks.status.playIndex = 1;
    mocks.preloadIndex.mockReturnValueOnce(-1);
    await (await import("./index")).nextTrack();
    expect(mocks.shuffleQueue).toHaveBeenCalledWith(1);
    expect(mocks.load).toHaveBeenCalledOnce();
  });

  it("预载一轮全部失败，曲尾停止且不重新加载失败歌曲", async () => {
    mocks.preloadIndex.mockReturnValueOnce(-1);
    await (await import("./events")).handleEvent({ type: "ended" });
    expect(mocks.status.state).toBe("stopped");
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it.each([ErrorCode.NETEASE_UNAVAILABLE, ErrorCode.NO_PLUGIN_AVAILABLE, ErrorCode.FILE_NOT_FOUND])(
    "%s 遇到迟到的停止通知仍自动播放下一首",
    async (error) => {
      mocks.resolve.mockImplementationOnce((_track, options) => {
        options.onError(error);
        return null;
      });
      const { nextTrack } = await import("./index");
      await nextTrack();
      await sendStatus("stopped");
      await sendStatus("idle");
      await vi.advanceTimersByTimeAsync(1000);
      expect(mocks.media.track?.id).toBe("third");
      expect(mocks.load).toHaveBeenCalledExactlyOnceWith(
        mocks.tracks[2]!.path,
        expect.objectContaining({ autoPlay: true }),
      );
      expect(mocks.status.state).toBe("playing");
    },
  );

  it.each(["list", "one"])("%s 模式解码失败后跳过坏歌", async (repeatMode) => {
    mocks.status.repeatMode = repeatMode;
    mocks.load.mockResolvedValueOnce({ success: false, error: ErrorCode.FILE_DECODE_ERROR });
    const { nextTrack } = await import("./index");
    await nextTrack();
    await sendStatus("stopped");
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.media.track?.id).toBe("third");
    expect(mocks.status.state).toBe("playing");
  });

  it("手动停止会取消待执行的自动跳曲", async () => {
    mocks.load.mockResolvedValueOnce({ success: false, error: ErrorCode.FILE_DECODE_ERROR });
    const { nextTrack, stop } = await import("./index");
    await nextTrack();
    await stop();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.load).toHaveBeenCalledOnce();
    expect(mocks.status.state).toBe("stopped");
  });

  it("手动切歌后旧失败不再多跳一首", async () => {
    mocks.load.mockResolvedValueOnce({ success: false, error: ErrorCode.FILE_DECODE_ERROR });
    const { nextTrack } = await import("./index");
    await nextTrack();
    await nextTrack();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.load).toHaveBeenCalledTimes(2);
    expect(mocks.media.track?.id).toBe("third");
  });

  it("官方音源解码失败时先尝试插件，成功则继续当前歌曲", async () => {
    mocks.resolve.mockResolvedValueOnce({
      source: "https://official/song",
      provider: "official",
      fromCache: false,
    });
    mocks.resolve.mockResolvedValueOnce({
      source: "https://plugin/song",
      provider: "plugin",
      pluginId: "fallback",
      fromCache: false,
    });
    mocks.load.mockResolvedValueOnce({ success: false, error: ErrorCode.FILE_DECODE_ERROR });
    const { nextTrack } = await import("./index");
    await nextTrack();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.load).toHaveBeenLastCalledWith(
      "https://plugin/song",
      expect.objectContaining({ autoPlay: true }),
    );
    expect(mocks.media.track?.id).toBe("second");
    expect(mocks.status.state).toBe("playing");
    expect(mocks.toast).not.toHaveBeenCalled();
  });

  it("暂停态恢复失败后的自动跳曲保持暂停", async () => {
    mocks.load.mockResolvedValueOnce({ success: false, error: ErrorCode.FILE_DECODE_ERROR });
    const { nextTrack } = await import("./index");
    await nextTrack(false);
    await sendStatus("stopped");
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.media.track?.id).toBe("third");
    expect(mocks.load).toHaveBeenLastCalledWith(
      mocks.tracks[2]!.path,
      expect.objectContaining({ autoPlay: false }),
    );
    expect(mocks.status.state).toBe("paused");
  });

  it.each(["idle", "stopped"] as const)("正常播放收到 %s 仍取消在途交叉过渡", async (state) => {
    let finish!: (result: unknown) => void;
    mocks.transition.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { trySmartTransition } = await import("./index");
    const pending = trySmartTransition(8000);
    expect(mocks.transition).toHaveBeenCalledOnce();
    await sendStatus(state);
    finish({ success: true, data: { detail: {}, mediaInfo: { duration: 10000 } } });
    await pending;
    expect(mocks.status.state).toBe(state);
    expect(mocks.status.playIndex).toBe(0);
    expect(mocks.media.track).toBeNull();
  });

  it.each([ErrorCode.NETWORK_ERROR, ErrorCode.NETWORK_TIMEOUT, ErrorCode.DEVICE_NOT_FOUND])(
    "%s 不触发连续跳曲",
    async (error) => {
      mocks.load.mockResolvedValueOnce({ success: false, error });
      const { nextTrack } = await import("./index");
      await nextTrack();
      await sendStatus("stopped");
      await vi.advanceTimersByTimeAsync(5000);
      expect(mocks.load).toHaveBeenCalledOnce();
      expect(mocks.media.track?.id).toBe("second");
    },
  );

  it("整队列失败后停止，避免无限回绕", async () => {
    mocks.load.mockResolvedValue({ success: false, error: ErrorCode.FILE_DECODE_ERROR });
    const { nextTrack } = await import("./index");
    await nextTrack();
    await vi.advanceTimersByTimeAsync(10000);
    expect(mocks.load).toHaveBeenCalledTimes(3);
    expect(mocks.status.state).toBe("stopped");
  });

  it("加载成功但尚未发声就连续失败，仍然限制自动跳曲", async () => {
    const { nextTrack } = await import("./index");
    const { handleEvent } = await import("./events");
    await nextTrack();
    for (let generation = 1; generation <= 3; generation++) {
      await sendStatus("stopped", true);
      await handleEvent({
        type: "sourceError",
        data: { error: ErrorCode.FILE_DECODE_ERROR, position: 0, generation },
      });
      await vi.advanceTimersByTimeAsync(1000);
    }
    expect(mocks.load).toHaveBeenCalledTimes(3);
    expect(mocks.toast).toHaveBeenCalledExactlyOnceWith("errors.PLAYBACK_FAILED");
    expect(mocks.status.state).toBe("stopped");
  });

  it.each([0, 1])("私人 FM 失败不受普通队列长度 %s 限制", async (length) => {
    mocks.queue.value = mocks.tracks.slice(0, length);
    mocks.fmStart.mockResolvedValue(mocks.tracks[0]);
    mocks.fmNext.mockResolvedValue(mocks.tracks[1]);
    mocks.load.mockResolvedValueOnce({ success: false, error: ErrorCode.FILE_DECODE_ERROR });
    const { playPersonalFm } = await import("./index");
    await playPersonalFm();
    await vi.advanceTimersByTimeAsync(1000);
    expect(mocks.fmNext).toHaveBeenCalledOnce();
    expect(mocks.media.track?.id).toBe("second");
    expect(mocks.status.state).toBe("playing");
  });

  it("私人 FM 连续五首失败后停止", async () => {
    mocks.queue.value = [];
    mocks.fmStart.mockResolvedValue(mocks.tracks[0]);
    mocks.fmNext.mockResolvedValue(mocks.tracks[1]);
    mocks.load.mockResolvedValue({ success: false, error: ErrorCode.FILE_DECODE_ERROR });
    const { playPersonalFm } = await import("./index");
    await playPersonalFm();
    await vi.advanceTimersByTimeAsync(10000);
    expect(mocks.load).toHaveBeenCalledTimes(5);
    expect(mocks.toast).toHaveBeenLastCalledWith("errors.MAX_CONSECUTIVE_FAILURES");
    expect(mocks.status.state).toBe("stopped");
  });
});

describe("曲终与下一曲预载交接", () => {
  const cancel = vi.fn();
  const prepare = vi.fn();

  beforeEach(() => {
    vi.useRealTimers();
    vi.doUnmock("@/services/nextTrackPreloader");
    vi.doMock("@/services/lyric/preload", () => ({
      preloadLyricForTrack: vi.fn(),
      invalidatePreloadedLyric: vi.fn(),
    }));
    vi.doMock("@/stores/settings", () => ({
      useSettingsStore: () => ({
        player: { preloadNextTrack: true, songLevel: "hi-res", transitionMode: "none" },
        preset: { skipKeywordsSongs: false, skipTrackKeywords: [] },
        system: {
          cache: { songCache: { enabled: true, cacheStreaming: true } },
          lyric: {},
          localLyric: { repoDirs: [] },
        },
        lyric: { lyricSourceOrder: [], lyricFormatOrder: [] },
      }),
    }));
    vi.doMock("@/stores/streaming", () => ({ useStreamingStore: () => ({}) }));
    vi.doMock("@/stores/plugins", () => ({ usePluginsStore: () => ({ orderedList: [] }) }));
    mocks.status = reactive(mocks.status);
    mocks.media.track = mocks.tracks[0]!;
    cancel.mockResolvedValue(undefined);
    prepare.mockResolvedValue({ ready: true });
    Object.assign(window.api.player, { prepareNext: prepare, cancelPrepared: cancel });
  });

  afterEach(async () => {
    (await import("@/services/nextTrackPreloader")).disposeNextTrackPreload();
  });

  it.each([1, 2])("自然结束保留预载位置 %s 和渐进缓存，不再取址", async (index) => {
    mocks.queue.value[index] = { ...mocks.tracks[index]!, source: "qqmusic", path: undefined };
    if (index === 2) {
      mocks.resolve.mockImplementationOnce(async (_, options) => {
        options.onError(ErrorCode.FILE_NOT_FOUND);
        return null;
      });
    }
    mocks.resolve.mockResolvedValueOnce({
      provider: "plugin",
      source: "https://music.example/next",
      fromCache: false,
      cacheRequest: async () => "cache-stream://next",
    });
    const preloader = await import("@/services/nextTrackPreloader");
    const { handleEvent } = await import("./events");
    preloader.installNextTrackPreloadWatchers();
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    const id = preloader.peekPreparedTrack(mocks.queue.value[index]!)?.preparedId;
    expect(id).toBeTruthy();
    mocks.resolve.mockClear();
    await sendStatus("stopped", true);
    await flushPromises();
    await handleEvent({ type: "ended", generation: 1 });
    expect(cancel).not.toHaveBeenCalledWith(id);
    expect(mocks.status.playIndex).toBe(index);
    expect(mocks.load).toHaveBeenCalledExactlyOnceWith(
      "cache-stream://next",
      expect.objectContaining({ preparedId: id, cacheLeaseId: id }),
    );
    expect(mocks.resolve.mock.calls.map(([track]) => track.id)).not.toContain(
      mocks.tracks[index]!.id,
    );
  });

  it.each(["曲终", "下一首", "手动点播"])(
    "B 没有完整音源，%s 时正确使用预载或重新取址",
    async (action) => {
      const second = { ...mocks.tracks[1]!, source: "qqmusic" as const, path: undefined };
      mocks.queue.value[1] = second;
      mocks.resolve.mockImplementationOnce(async (_, options) => {
        options.onError(ErrorCode.URL_RESOLVE_FAILED);
        return null;
      });
      const preloader = await import("@/services/nextTrackPreloader");
      const player = await import("./index");
      preloader.installNextTrackPreloadWatchers();
      preloader.scheduleNextTrackPreload();
      await flushPromises();
      const prepared = preloader.peekPreparedTrack(mocks.tracks[2]!);
      expect(prepared?.preparedId).toBeTruthy();
      expect(mocks.resolve.mock.calls.map(([track]) => track.id)).toEqual(["second", "third"]);
      mocks.resolve.mockClear();
      if (action !== "手动点播") {
        if (action === "曲终")
          await (await import("./events")).handleEvent({ type: "ended", generation: 1 });
        else await player.nextTrack();
        expect(mocks.status.playIndex).toBe(2);
        expect(mocks.load).toHaveBeenCalledExactlyOnceWith(
          mocks.tracks[2]!.path,
          expect.objectContaining({ preparedId: prepared!.preparedId }),
        );
        expect(mocks.resolve.mock.calls.map(([track]) => track.id)).not.toContain("second");
      }
      mocks.resolve.mockResolvedValueOnce({
        source: "https://music/second",
        provider: "plugin",
        fromCache: false,
      });
      await player.playAtIndex(1);
      expect(mocks.status.playIndex).toBe(1);
      expect(mocks.resolve.mock.calls.filter(([track]) => track.id === second.id)).toHaveLength(1);
      expect(mocks.load).toHaveBeenLastCalledWith("https://music/second", expect.anything());
    },
  );

  it("非曲终的停止通知仍释放已就绪的预载", async () => {
    const preloader = await import("@/services/nextTrackPreloader");
    preloader.installNextTrackPreloadWatchers();
    preloader.scheduleNextTrackPreload();
    await flushPromises();
    const id = preloader.peekPreparedTrack(mocks.tracks[1]!)?.preparedId;
    expect(id).toBeTruthy();
    await sendStatus("stopped");
    await flushPromises();
    expect(cancel).toHaveBeenCalledWith(id);
    expect(preloader.consumePreloadedTrack(mocks.tracks[1]!)).toBeNull();
  });
});
