package top.imsyy.splayer.car;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import java.util.Set;
import org.junit.Test;

public final class SourceResolverTest {
    /** 仅允许同一歌曲的完整无损文件补位，精确命中始终优先 */
    @Test public void preferExactThenLossless() {
        String key = "qqmusic:v2:song:extra:";
        String hires = key + "hi-res";
        String lossless = key + "lossless";
        assertEquals(hires, SourceResolver.findCachedKey(hires, Set.of(hires, lossless)::contains));
        assertEquals(lossless, SourceResolver.findCachedKey(hires, Set.of(lossless)::contains));
        assertNull(SourceResolver.findCachedKey(hires,
            Set.of(key + "hq", lossless + ":trial", "qqmusic:v2:song:other:lossless")::contains));
    }

    /** 无损及以下档位只查自身，不接纳更低或更高档文件 */
    @Test public void neverCrossOtherQualities() {
        for (String quality : Set.of("lossless", "hq", "sq", "lq")) {
            String key = "plugin:origin:wy:song::" + quality;
            assertNull(SourceResolver.findCachedKey(key, candidate -> !candidate.equals(key)));
        }
    }

    /** 短期预载地址到期后，正式切歌必须重新取址 */
    @Test public void shortLivedPreloadExpiresBeforePlayback() {
        long refreshAt = 1_800_000_030_000L;
        assertEquals(20_000L, SourceResolver.reuseDurationMs(refreshAt, refreshAt - 20_000L));
        assertEquals(0L, SourceResolver.reuseDurationMs(refreshAt, refreshAt));
        assertEquals(0L, SourceResolver.reuseDurationMs(refreshAt, refreshAt + 1_000L));
    }

    /** 未返回有效期和长期地址仍遵守原来的五分钟复用上限 */
    @Test public void longLivedAndUnspecifiedAddressesStayBounded() {
        long now = 1_800_000_000_000L;
        assertEquals(300_000L, SourceResolver.reuseDurationMs(0, now));
        assertEquals(300_000L, SourceResolver.reuseDurationMs(now + 600_000L, now));
    }
}
