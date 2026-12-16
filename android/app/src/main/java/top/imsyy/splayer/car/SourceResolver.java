package top.imsyy.splayer.car;

import android.net.Uri;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.ResolvingDataSource;
import androidx.media3.datasource.cache.Cache;
import androidx.media3.datasource.cache.ContentMetadata;
import com.getcapacitor.JSObject;
import java.io.IOException;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.function.Predicate;
import org.json.JSONArray;
import org.json.JSONObject;

/** 在 Media3 加载线程内按缓存键解析音源，独立于 WebView 生命周期 */
@UnstableApi
final class SourceResolver implements ResolvingDataSource.Resolver {
    private final Cache cache;
    final Map<String, JSONObject> tracks = new ConcurrentHashMap<>();
    volatile JSONObject preferences = new JSObject().put("preferPluginSource", false).put("allowTrialPlay", false);
    private final LinkedHashMap<String, Resolved> resolved = new LinkedHashMap<>(4, 0.75f, true);
    private volatile int preferencesVersion;
    private final Set<String> preloadFailures = ConcurrentHashMap.newKeySet();

    /** 仅保留下一首的选源请求，交接后由正式播放负责取消 */
    private PendingSource preload;

    private static final class PendingSource {
        final String key;
        final boolean hiResOnly;
        final String id = UUID.randomUUID().toString();
        final CompletableFuture<Object> result;
        boolean promoted;

        /**
         * 调用一次共享选源，后台与正式加载线程可等待同一个结果
         * @param key - 包含平台、歌曲及音质的缓存键
         * @param track - 原始曲目
         * @param preferences - 本轮选源偏好
         * @param background - 是否由预载发起
         * @param hiResOnly - 已有完整无损缓存时仅补查 Hi-Res
         */
        PendingSource(String key, JSONObject track, JSONObject preferences, boolean background, boolean hiResOnly) {
            this.key = key;
            this.hiResOnly = hiResOnly;
            String quality = key.substring(key.lastIndexOf(':') + 1);
            result = NodeRuntime.invoke("android:resolve",
                new JSONArray().put(track).put(quality).put(preferences).put(id).put(background).put(hiResOnly));
        }

        /** 前台接管和原生预载重置的顺序不固定，同一请求只切换一次 */
        void promote() {
            if (promoted) return;
            promoted = true;
            NodeRuntime.publish("android:promoteSource", id);
        }

        /** 同时释放原生等待和共享选源的在途工作 */
        void cancel() {
            if (result.isCancelled()) return;
            result.cancel(false);
            NodeRuntime.publish("android:cancelSource", id);
        }
    }

    private static final class Resolved {
        final Uri uri;
        final long expires;
        final String pluginId;
        final String cacheKey;
        final boolean cacheable;
        boolean prepared;
        boolean reported;
        /**
         * 缓存命中只保留实际文件身份，不能将占位地址用于后续网络请求
         * @param key - 命中的完整文件键
         */
        Resolved(String key) {
            uri = null;
            pluginId = null;
            cacheKey = key;
            expires = 0;
            cacheable = true;
        }

        /**
         * 保留有限时间的当前音源地址，避免分段读取重复解析
         * @param value - 当前音源
         * @param plugin - 实际提供音源的插件标识
         * @param key - 按已验证音质生成的实际缓存键
         * @param refreshAt - 平台返回的地址刷新时间戳，未提供时为零
         * @param cacheable - 本次音质是否允许写入缓存
         */
        Resolved(String value, String plugin, String key, long refreshAt, boolean cacheable) {
            uri = Uri.parse(value);
            pluginId = plugin;
            cacheKey = key;
            this.cacheable = cacheable;
            expires = android.os.SystemClock.elapsedRealtime()
                + reuseDurationMs(refreshAt, System.currentTimeMillis());
        }

        /**
         * 初次打开和分段续读沿用同一个地址、缓存身份与写入策略
         * @param spec - Media3 的原始请求
         * @return 已绑定实际来源的请求
         */
        DataSpec apply(DataSpec spec) {
            DataSpec.Builder builder = spec.buildUpon().setKey(cacheKey);
            if (uri != null) builder.setUri(uri);
            if (!cacheable) builder.setCustomData(PlaybackCache.SKIP_CACHE);
            return builder.build();
        }
    }

    /**
     * 共用播放缓存，完整文件可直接交接给前台
     * @param cache - Media3 持有的有界缓存
     */
    SourceResolver(Cache cache) { this.cache = cache; }

    /**
     * 预载地址的复用时长不能超过平台有效期，等待选源耗费的时间也要扣除
     * @param refreshAt - 地址刷新时间戳，未提供时为零
     * @param now - 当前系统时间戳
     * @return 从当前时刻起可复用的毫秒数
     */
    static long reuseDurationMs(long refreshAt, long now) {
        long limit = 5 * 60_000L;
        return refreshAt > 0 ? Math.min(limit, Math.max(0L, refreshAt - now)) : limit;
    }

    /**
     * 选源偏好改变时作废旧地址和在途预载，预载开关变化不影响正在播放的歌曲
     * @param value - 前端同步或服务恢复的设置
     * @return 音质或选源规则是否改变
     */
    boolean updatePreferences(JSONObject value) {
        synchronized (resolved) {
            boolean changed = !preferences.optString("quality").equals(value.optString("quality"))
                || preferences.optBoolean("preferPluginSource") != value.optBoolean("preferPluginSource")
                || preferences.optBoolean("crossPlatformSource", true) != value.optBoolean("crossPlatformSource", true)
                || preferences.optBoolean("allowTrialPlay") != value.optBoolean("allowTrialPlay")
                || preferences.optBoolean("verifySourceArtist") != value.optBoolean("verifySourceArtist")
                || preferences.optBoolean("verifySourceDuration", true) != value.optBoolean("verifySourceDuration", true);
            preferences = value;
            if (changed) {
                resetPreload(null);
                preferencesVersion++;
                resolved.clear();
            }
            return changed;
        }
    }

    /**
     * 为同一曲目与音质生成稳定缓存键，隔离旧版未识别试听的 QQ 缓存
     * @param track - 曲目身份
     * @param quality - 请求音质
     * @return 不包含临时 URL 的缓存键
     */
    static String cacheKey(JSONObject track, String quality) {
        JSONObject plugin = track.optJSONObject("plugin");
        String origin = plugin == null ? "" : plugin.optString("pluginId") + ":" + plugin.optString("source") + ":";
        String source = track.optString("source");
        if ("qqmusic".equals(source)) source += ":v2";
        return source + ":" + origin + track.optString("id") + ":" + track.optString("extId") + ":" + quality;
    }

    /**
     * 当前档完整缓存优先，仅 Hi-Res 可复用相同曲目身份的无损文件
     * @param key - 队列中的原始缓存键
     * @param complete - 检查文件是否已完整写入
     * @return 命中的实际缓存键，未命中时为空
     */
    static String findCachedKey(String key, Predicate<String> complete) {
        if (complete.test(key)) return key;
        if (!key.endsWith(":hi-res")) return null;
        String lossless = key.substring(0, key.lastIndexOf(':') + 1) + "lossless";
        return complete.test(lossless) ? lossless : null;
    }

    /**
     * 五秒预载片段不能单独用于离线播放
     * @param key - 缓存键
     * @return 从起点到文件末尾是否全部可读
     */
    private boolean complete(String key) {
        long bytes = ContentMetadata.getContentLength(cache.getContentMetadata(key));
        return bytes > 0 && cache.isCached(key, 0, bytes);
    }

    /**
     * 仅保留近期实际读取的文件身份与地址，调用方持有选源锁
     * @param key - 队列中的请求身份
     * @param value - 实际播放来源
     */
    private void remember(String key, Resolved value) {
        resolved.put(key, value);
        while (resolved.size() > 4) resolved.remove(resolved.keySet().iterator().next());
    }

    /**
     * 只有完成原生缓冲的 Hi-Res 才能在切歌时替代完整无损文件
     * @param key - 已完成预载的曲目身份
     */
    void markPrepared(String key) {
        synchronized (resolved) {
            Resolved value = resolved.get(key);
            if (value != null) value.prepared = true;
        }
    }

    /**
     * 补查到的 Hi-Res 加载失败时保留无损文件，其他失败仍按原策略顺延
     * @param key - 失败候选的队列缓存身份
     * @return 是否需要跳过该曲目
     */
    boolean markPreloadFailure(String key) {
        String cached = findCachedKey(key, this::complete);
        synchronized (resolved) {
            Resolved failed = resolved.remove(key);
            if (cached != null && !cached.equals(key)
                && (failed == null || !cached.equals(failed.cacheKey))) return false;
            preloadFailures.add(key);
            return true;
        }
    }

    /**
     * 在原生预载线程被释放前，保留即将播放的同曲请求
     * @param nextKey - 要切入的缓存键，其他上下文变化传空
     */
    void resetPreload(String nextKey) {
        synchronized (resolved) {
            if (preload == null) return;
            if (preload.key.equals(nextKey) && !preload.hiResOnly) {
                preload.promote();
            } else {
                preload.cancel();
                preload = null;
            }
        }
    }

    /** 新播放上下文允许重试，失败集合最多保留当前队列中的曲目 */
    void clearPreloadFailures() { preloadFailures.clear(); }

    /**
     * 优先读取完整缓存，后台补查期间正式播放直接复用已有无损文件
     * @param spec - 保留读取范围、稳定缓存键和后台预载标记的请求
     * @return 指向实际缓存或网络地址的请求
     */
    @Override public DataSpec resolveDataSpec(DataSpec spec) throws IOException {
        String key = spec.key;
        if (key == null) throw new IOException("播放请求缺少曲目身份");
        String cached = findCachedKey(key, this::complete);
        boolean background = Boolean.TRUE.equals(spec.customData);
        PendingSource request;
        int version;
        JSONObject track;
        Resolved value;
        synchronized (resolved) {
            value = resolved.get(key);
            if (key.equals(cached)) {
                if (value != null && !key.equals(value.cacheKey)) resolved.remove(key);
                return spec;
            }
            if (value != null && value.expires > android.os.SystemClock.elapsedRealtime()
                && (cached == null || (key.equals(value.cacheKey)
                    && (value.prepared || background || spec.position > 0)))) {
                if (!background) value.prepared = false;
                return value.apply(spec);
            }
            if (cached != null && (!background || (spec.position > 0 && value != null && value.uri == null))) {
                if (preload != null && preload.key.equals(key)) resetPreload(null);
                if (value == null || !cached.equals(value.cacheKey)) remember(key, new Resolved(cached));
                return spec.buildUpon().setKey(cached).build();
            }
            if (preloadFailures.contains(key)) throw new IOException("本轮预载未找到可用音源");
            track = tracks.get(key);
            if (track == null) throw new IOException("曲目已移出播放队列");
            version = preferencesVersion;
            if (!background && preload != null && preload.key.equals(key)) {
                request = preload;
                preload = null;
                request.promote();
            } else {
                request = new PendingSource(key, track, preferences, background, cached != null);
                if (background) preload = request;
            }
        }
        try {
            JSONObject result = (JSONObject) request.result.get(60, TimeUnit.SECONDS);
            // 地址可能在等待慢插件期间失效，此时仅由正式播放重新取址一次
            if (!background && request.promoted && result.optBoolean("ok")
                && reuseDurationMs(result.optLong("refreshAt"), System.currentTimeMillis()) == 0) {
                synchronized (resolved) {
                    if (version != preferencesVersion || Thread.currentThread().isInterrupted()
                        || !tracks.containsKey(key)) throw new IOException("音源解析已取消");
                    request = new PendingSource(key, track, preferences, false, false);
                }
                result = (JSONObject) request.result.get(60, TimeUnit.SECONDS);
            }
            if (!tracks.containsKey(key)) throw new IOException("曲目已移出播放队列");
            if (!result.getBoolean("ok")) throw new IOException(result.optString("errorCode"));
            // 试听使用独立缓存身份，每次播放仍先经过选源与试听权限检查
            String actualKey = cacheKey(track, result.getString("cacheQuality"))
                + (result.optBoolean("isTrial") ? ":trial" : "");
            value = new Resolved(result.getString("url"), result.optString("pluginId", null),
                actualKey, result.optLong("refreshAt"), result.optBoolean("cacheable", true));
            String scheme = value.uri.getScheme();
            if (!"https".equals(scheme) && !"http".equals(scheme)) throw new IOException("音源不是 HTTP 地址");
            synchronized (resolved) {
                if (version != preferencesVersion || Thread.currentThread().isInterrupted()
                    || (background && (request.promoted || preload != request)))
                    throw new IOException("音源解析已取消");
                if (background) preload = null;
                remember(key, value);
            }
            return value.apply(spec);
        } catch (InterruptedException error) {
            Thread.currentThread().interrupt();
            throw new IOException("音源解析已取消", error);
        } catch (Exception error) {
            if (cached != null && complete(cached)) {
                synchronized (resolved) {
                    if (preload == request && version == preferencesVersion && tracks.containsKey(key)
                        && !Thread.currentThread().isInterrupted()) {
                        value = new Resolved(cached);
                        remember(key, value);
                        return value.apply(spec);
                    }
                }
            }
            if (error instanceof IOException io) throw io;
            throw new IOException("音源解析失败", error);
        } finally {
            synchronized (resolved) {
                if (!background || !request.promoted) {
                    if (preload == request) preload = null;
                    request.cancel();
                }
            }
        }
    }

    /**
     * 读取当前实际缓存身份，降级内容不能冒充用户请求的高档音质
     * @param key - 队列中的请求身份
     * @return 当前文件的实际音质缓存键
     */
    String playbackCacheKey(String key) {
        synchronized (resolved) {
            Resolved value = resolved.get(key);
            return value == null ? key : value.cacheKey;
        }
    }

    /**
     * 当前音源成功加载后仅消费一次插件标识，缓存播放和重复状态通知不计数
     * @param key - 已完成加载的曲目缓存键
     * @return 尚未记录的插件标识，无插件解析结果时返回 null
     */
    String takeLoadedPlugin(String key) {
        synchronized (resolved) {
            Resolved value = resolved.get(key);
            if (value == null || value.reported) return null;
            value.reported = true;
            return value.pluginId;
        }
    }

    /**
     * 网络地址失效后允许重新解析
     * @param key - 当前曲目的缓存键
     */
    void invalidate(String key) {
        synchronized (resolved) { resolved.remove(key); }
    }
}
