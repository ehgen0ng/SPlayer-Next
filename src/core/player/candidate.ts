import type { ShuffleMode, Track } from "@shared/types/player";
import { shouldSkipKeywordTrack } from "@/utils/preset/skipKeywords";

/** 候选歌曲计算上下文 */
export interface CandidateContext {
  playIndex: number;
  queue: readonly Track[];
  fmMode: boolean;
  skipKeywordsSongs: boolean;
  skipTrackKeywords: readonly string[];
  shuffleMode: ShuffleMode;
}

/** 候选查找结果 */
export interface CandidateResult {
  track: Track;
  index: number;
}

/**
 * 计算下一首预载候选 Track
 * @param ctx - 计算上下文
 * @param from - 从该候选之后继续查找，默认从当前播放位置开始
 * @returns 候选 Track 及位置，不存在则返回 null
 */
export const getNextTrackCandidate = (
  ctx: CandidateContext,
  from = ctx.playIndex,
): CandidateResult | null => {
  if (ctx.fmMode) return null;
  const len = ctx.queue.length;
  if (len <= 1) return null;

  let index = from;
  for (let visited = 0; visited < len; visited++) {
    index = ctx.shuffleMode === "on" ? index + 1 : (index + 1) % len;
    if (index >= len || index === ctx.playIndex) return null;
    const track = ctx.queue[index];
    if (!ctx.skipKeywordsSongs || !shouldSkipKeywordTrack(track, ctx.skipTrackKeywords)) {
      return { track, index };
    }
  }

  return null;
};
