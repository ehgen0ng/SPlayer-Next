package top.imsyy.splayer.car;

import static org.junit.Assert.assertEquals;
import org.junit.Test;

public final class SourceResolverTest {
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
