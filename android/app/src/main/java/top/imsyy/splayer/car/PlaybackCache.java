package top.imsyy.splayer.car;

import android.content.Context;
import android.net.Uri;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.database.StandaloneDatabaseProvider;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.TransferListener;
import androidx.media3.datasource.cache.Cache;
import androidx.media3.datasource.cache.CacheDataSource;
import androidx.media3.datasource.cache.CacheEvictor;
import androidx.media3.datasource.cache.CacheSpan;
import androidx.media3.datasource.cache.LeastRecentlyUsedCacheEvictor;
import androidx.media3.datasource.cache.SimpleCache;
import java.io.File;
import java.io.IOException;
import java.util.List;
import java.util.Map;

/** 共用 Media3 的 LRU 缓存，按实际音质控制读写并支持容量调整 */
@UnstableApi
final class PlaybackCache implements CacheEvictor {
    static final Object SKIP_CACHE = new Object();
    final SimpleCache cache;
    private LeastRecentlyUsedCacheEvictor delegate;
    private long limit;

    /**
     * 打开应用私有播放缓存
     * @param context - 应用上下文
     * @param bytes - 容量上限
     */
    PlaybackCache(Context context, long bytes) {
        limit = bytes;
        delegate = new LeastRecentlyUsedCacheEvictor(bytes);
        cache = new SimpleCache(new File(context.getFilesDir(), "app-data/cache/audio"), this,
            new StandaloneDatabaseProvider(context));
    }

    /**
     * 不允许缓存的降档直接使用网络，避免误读旧片段或把新地址和长度写进缓存
     * @param upstream - 当前播放或预载请求独立的网络数据源
     * @return 按实际音质选择缓存策略的数据源
     */
    DataSource wrap(DataSource upstream) {
        CacheDataSource cached = new CacheDataSource(cache, upstream, CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR);
        return new DataSource() {
            private DataSource active = cached;

            /**
             * 缓存层会同时给底层网络源注册监听
             * @param listener - Media3 传输监听器
             */
            @Override public void addTransferListener(TransferListener listener) {
                cached.addTransferListener(listener);
            }

            /**
             * 每次打开分段时沿用选源结果的缓存策略
             * @param spec - 已解析实际音源的请求
             * @return 可读字节数，未知时为负数
             */
            @Override public long open(DataSpec spec) throws IOException {
                active = spec.customData == SKIP_CACHE ? upstream : cached;
                return active.open(spec);
            }

            /**
             * 从当前分段读取音频
             * @param buffer - 目标缓冲区
             * @param offset - 写入起点
             * @param length - 最多读取的字节数
             * @return 实际读取字节数或结束标记
             */
            @Override public int read(byte[] buffer, int offset, int length) throws IOException {
                return active.read(buffer, offset, length);
            }

            /** 获取当前分段重定向后的地址 */
            @Override public Uri getUri() { return active.getUri(); }

            /** 保留实际数据源的响应头 */
            @Override public Map<String, List<String>> getResponseHeaders() { return active.getResponseHeaders(); }

            /** 结束当前分段读取 */
            @Override public void close() throws IOException { active.close(); }
        };
    }

    /**
     * 通过重建标准驱逐器应用容量变更，播放器继续使用同一缓存实例
     * @param bytes - 新的容量上限
     */
    void setLimit(long bytes) {
        if (bytes <= 0) throw new IllegalArgumentException("缓存容量必须大于零");
        synchronized (cache) {
            if (limit == bytes) return;
            limit = bytes;
            delegate = new LeastRecentlyUsedCacheEvictor(bytes);
            for (String key : cache.getKeys()) {
                for (CacheSpan span : cache.getCachedSpans(key)) delegate.onSpanAdded(cache, span);
            }
        }
    }

    /** 清理已缓存的音频片段，后续读取缺失部分时自动联网 */
    void clear() {
        synchronized (cache) {
            for (String key : cache.getKeys()) cache.removeResource(key);
        }
    }

    /**
     * 保留标准 LRU 所需的访问时间更新
     * @return 是否记录访问时间
     */
    @Override public boolean requiresCacheSpanTouches() { return true; }

    /** 完成缓存初始化通知 */
    @Override public void onCacheInitialized() { delegate.onCacheInitialized(); }

    /**
     * 开始写入时交由标准 LRU 腾出空间
     * @param source - 当前缓存
     * @param key - 缓存键
     * @param position - 片段起点
     * @param length - 片段长度
     */
    @Override public void onStartFile(Cache source, String key, long position, long length) {
        delegate.onStartFile(source, key, position, length);
    }

    /**
     * 记录新增缓存片段
     * @param source - 当前缓存
     * @param span - 新片段
     */
    @Override public void onSpanAdded(Cache source, CacheSpan span) { delegate.onSpanAdded(source, span); }

    /**
     * 移除已删除的片段
     * @param source - 当前缓存
     * @param span - 删除的片段
     */
    @Override public void onSpanRemoved(Cache source, CacheSpan span) { delegate.onSpanRemoved(source, span); }

    /**
     * 更新片段访问时间
     * @param source - 当前缓存
     * @param oldSpan - 原片段
     * @param newSpan - 更新后的片段
     */
    @Override public void onSpanTouched(Cache source, CacheSpan oldSpan, CacheSpan newSpan) {
        delegate.onSpanTouched(source, oldSpan, newSpan);
    }
}
