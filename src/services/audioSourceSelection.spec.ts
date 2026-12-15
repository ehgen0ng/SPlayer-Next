import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import type { AudioQuality } from "@shared/types/player";
import {
  matchesAudioSource,
  selectAudioSource,
  type SourceSelectionAttempt,
} from "./audioSourceSelection";

const lossless: AudioQuality = {
  codec: "flac",
  sampleRate: 44100,
  bitsPerSample: 16,
  channels: 2,
  bitRate: 900000,
};
const hires = { ...lossless, sampleRate: 96000, bitsPerSample: 24 };

afterEach(() => vi.useRealTimers());

describe("前台 Hi-Res 无损兜底", () => {
  it("Hi-Res 请求已返回真实 Lossless，三秒后直接复用，不重复取址或等待慢源", async () => {
    vi.useFakeTimers();
    let finishSlow!: (value: { pluginId: string; url: string }) => void;
    const resolve = vi.fn(async (attempt: SourceSelectionAttempt) => {
      if (!attempt.skipOfficialOnline) return null;
      if (!attempt.skipPluginIds.includes("a")) return { pluginId: "a", url: "lossless" };
      return new Promise<{ pluginId: string; url: string }>((done) => {
        finishSlow = done;
      });
    });
    const probe = vi.fn(async (url: string) => ({
      success: true,
      data: url === "lossless" ? lossless : hires,
    }));
    let settled = false;
    const selection = selectAudioSource("hi-res", resolve, {
      pluginIds: ["a", "slow"],
      probe,
    }).then((result) => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(2999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await selection).toEqual({
      source: { pluginId: "a", url: "lossless" },
      quality: lossless,
    });
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve.mock.calls.every(([attempt]) => attempt.quality === "hi-res")).toBe(true);
    finishSlow({ pluginId: "slow", url: "late-hires" });
    await flushPromises();
    expect(probe).toHaveBeenCalledExactlyOnceWith("lossless");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("短等待内取得真正 Hi-Res，优先使用并清理兜底计时器", async () => {
    vi.useFakeTimers();
    let finishHires!: (value: { pluginId: string; url: string }) => void;
    const selection = selectAudioSource(
      "hi-res",
      async (attempt) => {
        const id = ["a", "b"].find((id) => !attempt.skipPluginIds.includes(id));
        return id === "a"
          ? { pluginId: id, url: "lossless" }
          : new Promise<{ pluginId: string; url: string }>((done) => {
              finishHires = done;
            });
      },
      {
        pluginIds: ["a", "b"],
        probe: async (url) => ({ success: true, data: url === "hires" ? hires : lossless }),
      },
    );
    await vi.advanceTimersByTimeAsync(2000);
    finishHires({ pluginId: "b", url: "hires" });
    expect((await selection)?.quality).toEqual(hires);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("已有无损候选且全部来源已结束时无需额外等三秒", async () => {
    vi.useFakeTimers();
    const resolve = vi.fn(async (attempt: SourceSelectionAttempt) =>
      attempt.skipOfficialOnline ? { pluginId: "a", url: "lossless" } : null,
    );
    const result = await selectAudioSource("hi-res", resolve, {
      pluginIds: ["a"],
      probe: async () => ({ success: true, data: lossless }),
    });
    expect(result?.quality).toEqual(lossless);
    expect(resolve.mock.calls.filter(([attempt]) => attempt.skipOfficialOnline)).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("仅声明无损的插件同时准备兜底，不等待另一来源的 Hi-Res 超时", async () => {
    vi.useFakeTimers();
    const resolve = vi.fn(async (attempt: SourceSelectionAttempt) => {
      const id = ["slow", "flac"].find((id) => !attempt.skipPluginIds.includes(id));
      if (id === "slow") return new Promise<{ pluginId: string; url: string }>(() => {});
      return { pluginId: "flac", url: "lossless" };
    });
    const selection = selectAudioSource("hi-res", resolve, {
      pluginIds: ["slow", "flac"],
      pluginQualities: new Map([["flac", ["lossless"]]]),
      probe: async () => ({ success: true, data: lossless }),
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect((await selection)?.source.pluginId).toBe("flac");
    expect(resolve.mock.calls.map(([attempt]) => attempt.quality)).toEqual(["hi-res", "lossless"]);
  });

  it("计时到期尚未拿到无损时继续查找，不能把 MP3 当作无损兜底", async () => {
    vi.useFakeTimers();
    let finish!: (value: { pluginId: string; url: string }) => void;
    let settled = false;
    const selection = selectAudioSource(
      "hi-res",
      async (attempt) => {
        if (!attempt.skipOfficialOnline) return null;
        if (!attempt.skipPluginIds.includes("a")) return { pluginId: "a", url: "fake-flac" };
        return new Promise<{ pluginId: string; url: string }>((done) => {
          finish = done;
        });
      },
      {
        pluginIds: ["a", "b"],
        probe: async (url) => ({
          success: true,
          data:
            url === "real-flac"
              ? lossless
              : { ...lossless, codec: "mp3", bitRate: 320000, bitsPerSample: 32 },
        }),
      },
    ).then((result) => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(settled).toBe(false);
    finish({ pluginId: "b", url: "real-flac" });
    expect((await selection)?.quality).toEqual(lossless);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("后台预缓存超过三秒仍等待真实 Hi-Res，不受前台兜底限时影响", async () => {
    vi.useFakeTimers();
    let finish!: (value: { pluginId: string; url: string }) => void;
    let settled = false;
    const selection = selectAudioSource(
      "hi-res",
      async (attempt) =>
        !attempt.skipPluginIds.includes("a")
          ? { pluginId: "a", url: "lossless" }
          : new Promise<{ pluginId: string; url: string }>((done) => {
              finish = done;
            }),
      {
        pluginIds: ["a", "b"],
        waitForAll: true,
        foregroundSignal: new AbortController().signal,
        probe: async (url) => ({ success: true, data: url === "hires" ? hires : lossless }),
      },
    ).then((result) => {
      settled = true;
      return result;
    });
    await vi.advanceTimersByTimeAsync(10000);
    expect(settled).toBe(false);
    finish({ pluginId: "b", url: "hires" });
    expect((await selection)?.quality).toEqual(hires);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("有无损兜底时取消也不播放，计时器与迟到探测一并清理", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const probe = vi.fn(async () => ({ success: true, data: lossless }));
    const selection = selectAudioSource(
      "hi-res",
      async (attempt) =>
        !attempt.skipPluginIds.includes("a")
          ? { pluginId: "a", url: "lossless" }
          : new Promise<{ pluginId: string; url: string }>(() => {}),
      { pluginIds: ["a", "b"], signal: abort.signal, probe },
    );
    await vi.advanceTimersByTimeAsync(1000);
    abort.abort();
    expect(await selection).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(probe).toHaveBeenCalledOnce();
  });
});

describe("预载切入前台", () => {
  it("立即使用已校验候选中码率最高的 Hi-Res，迟到的地址不再探测", async () => {
    const foreground = new AbortController();
    const slow = Promise.withResolvers<{ url: string }>();
    const resolve = vi.fn(async ({ candidateId }: SourceSelectionAttempt) =>
      candidateId === "slow" ? slow.promise : { url: candidateId! },
    );
    const probe = vi.fn(async (url: string) => ({
      success: true,
      data: { ...hires, bitRate: url === "best" ? 3200000 : 1500000 },
    }));
    const selection = selectAudioSource("hi-res", resolve, {
      pluginIds: ["first", "best", "slow"],
      probe,
      waitForAll: true,
      foregroundSignal: foreground.signal,
    });
    await flushPromises();
    foreground.abort();
    expect((await selection)?.source.url).toBe("best");
    slow.resolve({ url: "late" });
    await flushPromises();
    expect(resolve).toHaveBeenCalledTimes(3);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it.each([2000, 4000])("已预载 %i 毫秒时沿用本轮的三秒无损等待", async (elapsed) => {
    vi.useFakeTimers();
    const foreground = new AbortController();
    const slow = Promise.withResolvers<{ url: string }>();
    const resolve = vi.fn(async ({ candidateId }: SourceSelectionAttempt) =>
      candidateId === "slow" ? slow.promise : { url: "lossless" },
    );
    const settled = vi.fn();
    const selection = selectAudioSource("hi-res", resolve, {
      pluginIds: ["fast", "slow"],
      probe: async () => ({ success: true, data: lossless }),
      waitForAll: true,
      foregroundSignal: foreground.signal,
    }).then(settled);
    await vi.advanceTimersByTimeAsync(elapsed);
    expect(settled).not.toHaveBeenCalled();
    foreground.abort();
    if (elapsed < 3000) {
      await vi.advanceTimersByTimeAsync(3000 - elapsed - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    await selection;
    expect(settled).toHaveBeenCalledWith({ source: { url: "lossless" }, quality: lossless });
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    slow.resolve({ url: "late" });
  });

  it("只有低音质时接管后继续找无损，不重复请求已返回或在途的 Hi-Res", async () => {
    vi.useFakeTimers();
    const foreground = new AbortController();
    const slow = Promise.withResolvers<{ url: string }>();
    const resolve = vi.fn(async ({ candidateId, quality }: SourceSelectionAttempt) =>
      candidateId === "slow" ? slow.promise : { url: quality },
    );
    const selection = selectAudioSource("hi-res", resolve, {
      pluginIds: ["fast", "slow"],
      probe: async (url) => ({
        success: true,
        data: url === "lossless" ? lossless : { ...lossless, codec: "mp3", bitRate: 128000 },
      }),
      waitForAll: true,
      foregroundSignal: foreground.signal,
    });
    await vi.advanceTimersByTimeAsync(4000);
    expect(resolve).toHaveBeenCalledTimes(2);
    foreground.abort();
    expect((await selection)?.quality).toEqual(lossless);
    expect(resolve).toHaveBeenCalledTimes(3);
    expect(resolve).toHaveBeenLastCalledWith(
      expect.objectContaining({ candidateId: "fast", quality: "lossless" }),
    );
    slow.resolve({ url: "late" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([false, true])("复用仍在探测的候选，接管后取消播放为 %s", async (cancel) => {
    const foreground = new AbortController();
    const abort = new AbortController();
    const pending = Promise.withResolvers<{ success: boolean; data: AudioQuality }>();
    const resolve = vi.fn(async () => ({ url: "pending" }));
    const probe = vi.fn(() => pending.promise);
    const selection = selectAudioSource("hq", resolve, {
      pluginIds: ["a"],
      probe,
      waitForAll: true,
      foregroundSignal: foreground.signal,
      signal: abort.signal,
    });
    await flushPromises();
    foreground.abort();
    await flushPromises();
    if (cancel) abort.abort();
    pending.resolve({ success: true, data: hires });
    expect(await selection).toEqual(cancel ? null : { source: { url: "pending" }, quality: hires });
    expect(resolve).toHaveBeenCalledOnce();
    expect(probe).toHaveBeenCalledOnce();
  });
});

describe("可选的音源身份校验", () => {
  const track = { artists: [{ name: "莫文蔚" }], duration: 300000 };

  it("默认关闭时不因歌手别名或不同版本时长排除音源", () => {
    expect(matchesAudioSource(track, { ...lossless, artist: "Karen Mok", duration: 315000 })).toBe(
      true,
    );
  });

  it("两个开关相互独立，时长允许五秒差异", () => {
    expect(
      matchesAudioSource(track, { ...lossless, artist: "莫文蔚", duration: 315000 }, true),
    ).toBe(true);
    expect(
      matchesAudioSource(track, { ...lossless, artist: "其他歌手", duration: 305000 }, false, true),
    ).toBe(true);
    expect(matchesAudioSource(track, { ...lossless, duration: 305001 }, false, true)).toBe(false);
    expect(matchesAudioSource(track, { ...lossless, artist: "其他歌手" }, true)).toBe(false);
  });

  it("缺少标签或未知时长不直接判错", () => {
    for (const duration of [undefined, 0, -1, Number.NaN]) {
      expect(matchesAudioSource(track, { ...lossless, duration }, true, true)).toBe(true);
    }
  });

  it("兼容英文大小写、重音、合唱和双语标签，不以姓名子串误匹配", () => {
    expect(
      matchesAudioSource(
        { artists: [{ name: "Beyoncé" }], duration: 0 },
        { ...lossless, artist: "BEYONCE feat. Jay-Z" },
        true,
      ),
    ).toBe(true);
    expect(matchesAudioSource(track, { ...lossless, artist: "Karen Mok（莫文蔚）" }, true)).toBe(
      true,
    );
    expect(
      matchesAudioSource(
        { artists: [{ name: "Ann" }], duration: 0 },
        { ...lossless, artist: "Anne-Marie" },
        true,
      ),
    ).toBe(false);
  });

  it("校验后再择优，莫文蔚《爱》不会被同名高码率音源替代", async () => {
    const pluginIds = ["wrong-artist", "wrong-duration", "correct"];
    const result = await selectAudioSource(
      "lossless",
      async (attempt) => {
        const id = pluginIds.find((id) => !attempt.skipPluginIds.includes(id));
        return id ? { pluginId: id, url: id } : null;
      },
      {
        pluginIds,
        track,
        verifyArtist: true,
        verifyDuration: true,
        probe: async (url) => ({
          success: true,
          data: {
            ...(url === "correct" ? lossless : hires),
            artist: url === "wrong-artist" ? "小虎队" : "莫文蔚",
            duration: url === "wrong-duration" ? 260000 : 300000,
          },
        }),
      },
    );
    expect(result?.source.pluginId).toBe("correct");
  });
});

describe("公共并发选源", () => {
  it("24-bit / 48 kHz 音源直接满足 Hi-Res，同一结果只取址和探测一次", async () => {
    const quality = { ...lossless, sampleRate: 48000, bitsPerSample: 24, bitRate: 1546000 };
    const resolve = vi.fn(async () => ({ pluginId: "a", url: "audio" }));
    const probe = vi.fn(async () => ({ success: true, data: quality }));

    expect(await selectAudioSource("hi-res", resolve, { pluginIds: ["a"], probe })).toEqual({
      source: { pluginId: "a", url: "audio" },
      quality,
    });
    expect(resolve).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ quality: "hi-res", skipOfficialOnline: true }),
    );
    expect(probe).toHaveBeenCalledExactlyOnceWith("audio");
  });

  it("预缓存启动全部候选并等待全部结果，同音质按排序而非完成顺序选择", async () => {
    const pluginIds = ["a", "b", "c", "d", "e"];
    const finish = new Map<string, (value: { pluginId: string; url: string }) => void>();
    const resolve = vi.fn((attempt: SourceSelectionAttempt) => {
      const id = pluginIds.find((id) => !attempt.skipPluginIds.includes(id))!;
      return new Promise<{ pluginId: string; url: string }>((done) => finish.set(id, done));
    });
    const result = selectAudioSource("lossless", resolve, {
      pluginIds,
      waitForAll: true,
      probe: async () => ({ success: true, data: lossless }),
    });
    expect([...finish.keys()]).toEqual(pluginIds);
    for (const id of [...pluginIds].reverse()) finish.get(id)!({ pluginId: id, url: id });
    expect((await result)?.source.pluginId).toBe("a");
    expect(resolve).toHaveBeenCalledTimes(5);
  });

  it.each(["lossless", "hi-res"] as const)(
    "前台 %s 同时启动全部插件，末位插件先达标即可起播",
    async (quality) => {
      const pluginIds = ["a", "b", "c", "d", "e", "f", "fast"];
      const finish = new Map<string, (value: { pluginId: string; url: string }) => void>();
      const resolve = vi.fn((attempt: SourceSelectionAttempt) => {
        const id = pluginIds.find((id) => !attempt.skipPluginIds.includes(id))!;
        return new Promise<{ pluginId: string; url: string }>((done) => finish.set(id, done));
      });
      const probe = vi.fn(async () => ({ success: true, data: hires }));
      const selection = selectAudioSource(quality, resolve, { pluginIds, probe });
      expect([...finish.keys()]).toEqual(pluginIds);
      finish.get("fast")!({ pluginId: "fast", url: "fast" });
      expect((await selection)?.source.pluginId).toBe("fast");
      for (const id of pluginIds.slice(0, -1)) finish.get(id)!({ pluginId: id, url: id });
      await flushPromises();
      expect(probe).toHaveBeenCalledExactlyOnceWith("fast");
      expect(resolve).toHaveBeenCalledTimes(pluginIds.length);
    },
  );

  it("预缓存等待较慢的高码率结果，前台已达标不会影响后台择优", async () => {
    const pluginIds = ["fast", "slow"];
    let finishSlow!: (value: { pluginId: string; url: string }) => void;
    const resolve = async (attempt: SourceSelectionAttempt) => {
      const id = pluginIds.find((id) => !attempt.skipPluginIds.includes(id))!;
      return id === "slow"
        ? new Promise<{ pluginId: string; url: string }>((done) => {
            finishSlow = done;
          })
        : { pluginId: id, url: id };
    };
    let settled = false;
    const probe = vi.fn(async (url: string) => ({
      success: true,
      data: { ...hires, bitRate: url === "slow" ? 3000000 : 1500000 },
    }));
    const selection = selectAudioSource("hi-res", resolve, {
      pluginIds,
      probe,
      waitForAll: true,
    }).then((value) => {
      settled = true;
      return value;
    });
    await vi.waitFor(() => expect(probe).toHaveBeenCalledWith("fast"));
    expect(settled).toBe(false);
    finishSlow({ pluginId: "slow", url: "slow" });
    expect((await selection)?.source.pluginId).toBe("slow");
  });

  it("自动降档跳过未声明音质，低档请求取得的真实 24 bit 仍可识别为 Hi-Res", async () => {
    const resolve = vi.fn(async (attempt: SourceSelectionAttempt) =>
      attempt.skipOfficialOnline ? { pluginId: "a", url: "audio" } : null,
    );
    const result = await selectAudioSource("hi-res", resolve, {
      pluginIds: ["a"],
      pluginQualities: new Map([["a", ["lossless"]]]),
      probe: async () => ({ success: true, data: hires }),
    });
    expect(result?.quality).toEqual(hires);
    expect(
      resolve.mock.calls
        .filter(([attempt]) => attempt.skipOfficialOnline)
        .map(([attempt]) => attempt.quality),
    ).toEqual(["lossless"]);
  });

  it("前后台取消不等待永不返回的插件", async () => {
    for (const waitForAll of [false, true]) {
      const abort = new AbortController();
      const result = selectAudioSource("hi-res", async () => new Promise(() => {}), {
        pluginIds: ["a"],
        waitForAll,
        signal: abort.signal,
        probe: vi.fn(),
      });
      abort.abort();
      expect(await result).toBeNull();
    }
  });

  it("后台降级复用已达标来源，只重试仍未达标者，同一地址仅探测一次", async () => {
    const pluginIds = ["a", "b"];
    const resolve = vi.fn(async (attempt: SourceSelectionAttempt) => {
      if (!attempt.skipOfficialOnline) return null;
      const id = pluginIds.find((id) => !attempt.skipPluginIds.includes(id))!;
      return { pluginId: id, url: id };
    });
    const probe = vi.fn(async (url: string) => ({
      success: true,
      data: url === "a" ? lossless : { ...lossless, codec: "mp3", bitRate: 320000 },
    }));
    expect(
      (await selectAudioSource("hi-res", resolve, { pluginIds, probe, waitForAll: true }))?.source
        .pluginId,
    ).toBe("a");
    expect(resolve.mock.calls.map(([attempt]) => [attempt.quality, attempt.skipPluginIds])).toEqual(
      [
        ["hi-res", ["b"]],
        ["hi-res", ["a"]],
        ["hi-res", ["a", "b"]],
        ["lossless", ["a"]],
      ],
    );
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("不同插件的相同 URL 共用在途探测，失败来源不阻断其他结果", async () => {
    const pluginIds = ["a", "b", "c"];
    const probe = vi.fn(async () => ({ success: true, data: hires }));
    const result = await selectAudioSource(
      "hi-res",
      async (attempt) => {
        const id = pluginIds.find((id) => !attempt.skipPluginIds.includes(id))!;
        if (id === "c") throw new Error("接口失败");
        return { pluginId: id, url: "same" };
      },
      { pluginIds, probe },
    );
    expect(result?.source.pluginId).toBe("a");
    expect(probe).toHaveBeenCalledOnce();
  });

  it("取消后不探测迟到地址，也不开始官方兜底或降级", async () => {
    const controller = new AbortController();
    let finish!: (value: { pluginId: string; url: string }) => void;
    const resolve = vi.fn(
      () =>
        new Promise<{ pluginId: string; url: string }>((done) => {
          finish = done;
        }),
    );
    const probe = vi.fn();
    const result = selectAudioSource("hi-res", resolve, {
      pluginIds: ["a"],
      probe,
      signal: controller.signal,
    });
    controller.abort();
    finish({ pluginId: "a", url: "late" });
    expect(await result).toBeNull();
    expect(resolve).toHaveBeenCalledOnce();
    expect(probe).not.toHaveBeenCalled();
  });
});
