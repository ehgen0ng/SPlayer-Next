import { ErrorCode } from "../types/errors";

/**
 * 只有已确认的曲目限制才能提前跳过，临时取址或缓存失败留到正式播放时重试
 * @param error - 后台选源返回的错误码
 * @returns 本轮是否可直接顺延到下一首
 */
export function isPreloadUnavailable(error: string): boolean {
  return (
    error === ErrorCode.FILE_NOT_FOUND ||
    error === ErrorCode.NO_PLUGIN_AVAILABLE ||
    error === ErrorCode.NETEASE_VIP_REQUIRED ||
    error === ErrorCode.NETEASE_TRIAL_DISABLED ||
    error === ErrorCode.NETEASE_UNAVAILABLE
  );
}

/** 当前候选与播放队列提供的后继位置，-1 表示队尾 */
export interface PreloadCandidate {
  index: number;
  following: number;
}

/**
 * 沿播放顺序准备一首歌，失败才顺延，最多检查当前曲以外的一轮
 * @param anchor - 本轮开始时正在播放的位置
 * @param size - 当前队列长度
 * @param first - 第一个候选及其后继
 * @param prepare - 准备当前候选，同时接收失败后正式切歌应使用的位置；失败返回后继的下一位置，成功或作废返回 null
 */
export async function preloadQueue(
  anchor: number,
  size: number,
  first: PreloadCandidate,
  prepare: (index: number, fallback: number) => Promise<number | null>,
): Promise<void> {
  let { index, following } = first;
  for (let remaining = size - 1; remaining > 0 && index >= 0 && index !== anchor; remaining--) {
    const fallback = remaining > 1 && following !== anchor && following !== index ? following : -1;
    const afterFallback = await prepare(index, fallback);
    if (afterFallback === null || fallback < 0) return;
    index = fallback;
    following = afterFallback;
  }
}

/**
 * 正式加载失败后决定是否继续跳曲，私人 FM 的队列长度可以未知
 * @param failures - 从上次成功播放起连续失败的歌曲数
 * @param size - 当前队列长度，动态续推时为空
 * @returns 继续下一首、当前队列耗尽或达到连续失败上限
 */
export function playbackFailureAction(
  failures: number,
  size: number | null,
): "next" | "end" | "limit" {
  if (failures >= 5) return "limit";
  return size !== null && failures >= size ? "end" : "next";
}
