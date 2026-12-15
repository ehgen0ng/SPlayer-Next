package top.imsyy.splayer.car;

import android.content.Context;
import android.os.Handler;
import androidx.annotation.Nullable;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.Player;
import androidx.media3.common.Timeline;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.ResolvingDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.LoadControl;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.source.preload.DefaultPreloadManager;
import androidx.media3.exoplayer.source.preload.PreloadException;
import androidx.media3.exoplayer.source.preload.PreloadManagerListener;
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy;
import java.io.FileNotFoundException;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import org.json.JSONArray;
import org.json.JSONObject;

/** 按原生队列逐首寻找可预载音源，失败记录仅保留到本轮播放上下文结束 */
@UnstableApi
final class NextTrackPreloader implements Player.Listener, PreloadManagerListener {
    private final ExoPlayer player;
    private final SourceResolver resolver;
    private final DefaultPreloadManager manager;
    private final Handler handler;
    private final Set<String> unavailable = new HashSet<>();
    private boolean enabled;
    private boolean released;
    private String generation = UUID.randomUUID().toString();
    private boolean started;
    private boolean submitted;
    private int playableIndex = C.INDEX_UNSET;
    private int fallbackIndex = C.INDEX_UNSET;
    @Nullable private CompletableFuture<Object> pending;
    @Nullable private MediaItem target;

    /**
     * 共用当前播放器的加载优先级与磁盘缓存，仅保留一个五秒预载任务
     * @param context - 服务上下文
     * @param player - 队列唯一所有者
     * @param data - 已接入选源与缓存的数据源
     * @param loadControl - 当前播放优先的共享加载控制器
     * @param resolver - 复用成功地址并阻止本轮失败音源重复请求
     */
    NextTrackPreloader(Context context, ExoPlayer player, DataSource.Factory data,
        LoadControl loadControl, SourceResolver resolver) {
        this.player = player;
        this.resolver = resolver;
        handler = new Handler(player.getApplicationLooper());
        DataSource.Factory backgroundData = new ResolvingDataSource.Factory(data,
            spec -> spec.buildUpon().setCustomData(Boolean.TRUE).build());
        DefaultMediaSourceFactory sources = new DefaultMediaSourceFactory(backgroundData)
            .setLoadErrorHandlingPolicy(new DefaultLoadErrorHandlingPolicy() {
                /**
                 * 后台不重复请求，交给预载回调判断顺延或保留正式取址机会
                 * @param error - 本次加载失败信息
                 * @return 不在同一候选上继续重试
                 */
                @Override public long getRetryDelayMsFor(LoadErrorInfo error) { return C.TIME_UNSET; }
            });
        manager = new DefaultPreloadManager.Builder(context,
            index -> DefaultPreloadManager.PreloadStatus.specifiedRangeLoaded(5_000))
            .setMediaSourceFactory(sources).setLoadControl(loadControl)
            .setPreloadLooper(player.getPlaybackLooper()).build();
        manager.addListener(this);
        player.addListener(this);
    }

    /**
     * 应用预载开关，关闭时释放任务和本轮失败记录
     * @param value - 是否预载下一首
     */
    void setEnabled(boolean value) {
        if (enabled == value) return;
        enabled = value;
        restart();
    }

    /**
     * 释放旧预载，正式切入同一首时把未完成的选源留给播放器
     * @param next - 切入的队列项，停止或重建队列时为空
     */
    void reset(@Nullable MediaItem next) {
        resolver.resetPreload(next == null || next.localConfiguration == null
            ? null : next.localConfiguration.customCacheKey);
        generation = UUID.randomUUID().toString();
        if (pending != null) pending.complete(JSONObject.NULL);
        pending = null;
        started = false;
        submitted = false;
        playableIndex = C.INDEX_UNSET;
        fallbackIndex = C.INDEX_UNSET;
        manager.reset();
        unavailable.clear();
        resolver.clearPreloadFailures();
        target = null;
    }

    /** 从更新后的播放上下文开始新一轮预载 */
    private void restart() {
        reset(null);
        advance();
    }

    /** 当前播放缓冲充足后启动共享策略，或投递它选定的单个原生任务 */
    private void advance() {
        if (released || !enabled || player.getPlaybackState() != Player.STATE_READY
            || player.isLoading() || player.getCurrentMediaItem() == null) return;
        if (!started) {
            started = true;
            String version = generation;
            int anchor = player.getCurrentMediaItemIndex();
            int first = following(anchor);
            NodeRuntime.invoke("android:preloadQueue", new JSONArray().put(version).put(anchor)
                .put(player.getMediaItemCount()).put(first).put(following(first)))
                .whenComplete((value, error) -> {
                    if (error != null) handler.post(() -> {
                        if (!version.equals(generation) || released) return;
                        started = false;
                        android.util.Log.w("SPlayer", "启动后台预载失败", error);
                    });
                });
        } else if (pending != null && !submitted && target != null) {
            submitted = true;
            manager.addMediaItems(List.of(target), List.of(playableIndex));
        }
    }

    /**
     * 从原生队列读取一个真实后继，保留 Media3 的随机与循环顺序
     * @param index - 当前队列位置或队尾标记
     * @return 下一位置或 INDEX_UNSET
     */
    private int following(int index) {
        if (index == C.INDEX_UNSET) return C.INDEX_UNSET;
        int repeat = player.getRepeatMode() == Player.REPEAT_MODE_ONE
            ? Player.REPEAT_MODE_OFF : player.getRepeatMode();
        return player.getCurrentTimeline().getNextWindowIndex(index, repeat, player.getShuffleModeEnabled());
    }

    /**
     * 准备共享策略选定的候选，保存其失败时应切入的位置
     * @param version - 发起请求的播放轮次
     * @param index - 候选位置
     * @param fallback - 本首失败后的切歌位置
     * @param completion - 成功或取消返回空，失败返回后备曲目的后继
     */
    void prepare(String version, int index, int fallback, CompletableFuture<Object> completion) {
        if (released || !generation.equals(version) || !started || pending != null
            || index < 0 || index >= player.getMediaItemCount()) {
            completion.complete(JSONObject.NULL);
            return;
        }
        playableIndex = index;
        fallbackIndex = fallback;
        target = player.getMediaItemAt(index);
        pending = completion;
        submitted = false;
        advance();
    }

    /**
     * 读取当前轮次已顺延的位置，未遇到预载失败时遵循普通切歌
     * @return 下一可尝试的位置或 INDEX_UNSET
     */
    int nextPlayableIndex() {
        return unavailable.isEmpty() ? player.getNextMediaItemIndex() : playableIndex;
    }

    /**
     * 正式切歌遇到本轮已失败的曲目时直接顺延，避免再次等待同一轮找源
     * @return 是否已处理已知失败曲目
     */
    boolean skipKnownUnavailable() {
        MediaItem current = player.getCurrentMediaItem();
        if (current == null || !unavailable.contains(current.mediaId)) return false;
        int next = nextPlayableIndex();
        if (next == C.INDEX_UNSET) player.pause();
        else {
            player.seekTo(next, 0);
            player.prepare();
        }
        return true;
    }

    /**
     * 预载完成后保留缓存和地址，释放五秒样本，避免重复占用内存
     * @param item - 已完成的候选
     */
    @Override public void onCompleted(MediaItem item) {
        String version = generation;
        handler.post(() -> {
            if (released || !generation.equals(version) || pending == null || target == null
                || !target.mediaId.equals(item.mediaId)) return;
            manager.reset();
            pending.complete(JSONObject.NULL);
            pending = null;
        });
    }

    /**
     * 仅明确不可用时顺延，网络或缓存中断时保留正式切歌的取址机会
     * @param error - 失败曲目及原因
     */
    @Override public void onError(PreloadException error) {
        String version = generation;
        handler.post(() -> {
            if (released || !generation.equals(version) || pending == null || target == null
                || !target.mediaId.equals(error.mediaItem.mediaId)) return;
            String key = target.localConfiguration.customCacheKey;
            manager.reset();
            Throwable cause = error.getCause();
            if (cause instanceof FileNotFoundException) {
                unavailable.add(target.mediaId);
                resolver.markPreloadFailure(key);
                playableIndex = fallbackIndex;
                pending.complete(following(fallbackIndex));
            } else {
                resolver.invalidate(key);
                android.util.Log.w("SPlayer", "预载中断，切歌时重新取址，队列位置=" + playableIndex
                    + "，原因=" + (cause == null ? error : cause).getClass().getSimpleName());
                pending.complete(JSONObject.NULL);
            }
            target = null;
            pending = null;
        });
    }

    /**
     * 队列修改会取消旧轮次，音频时长更新不触发重复找源
     * @param timeline - 当前原生队列
     * @param reason - 队列变化原因
     */
    @Override public void onTimelineChanged(Timeline timeline, int reason) {
        if (reason == Player.TIMELINE_CHANGE_REASON_PLAYLIST_CHANGED) restart();
    }

    /**
     * 自然切入已知失败项时直接顺延，显式点播由调用方先清除旧轮次
     * @param item - 当前曲目
     * @param reason - 切歌原因
     */
    @Override public void onMediaItemTransition(@Nullable MediaItem item, int reason) {
        if (item != null && unavailable.contains(item.mediaId)) {
            skipKnownUnavailable();
            return;
        }
        reset(item);
        advance();
    }

    /**
     * 按更新后的随机顺序重新选取预载候选
     * @param shuffle - 是否随机播放
     */
    @Override public void onShuffleModeEnabledChanged(boolean shuffle) { restart(); }

    /**
     * 循环模式改变后重新确定本轮队列边界
     * @param repeat - 循环模式
     */
    @Override public void onRepeatModeChanged(int repeat) { restart(); }

    /**
     * 当前曲目可播后才允许预载，主动停止时释放后台工作
     * @param state - 原生播放状态
     */
    @Override public void onPlaybackStateChanged(int state) {
        if (state == Player.STATE_IDLE && player.getPlayerError() == null) reset(null);
        else if (state == Player.STATE_READY) advance();
    }

    /**
     * 当前播放完成缓冲后启动等待中的预载
     * @param loading - 当前播放器是否仍在加载
     */
    @Override public void onIsLoadingChanged(boolean loading) {
        if (!loading) advance();
    }

    /** 结束服务时取消预载并释放工作线程，清除当前轮次的失败记录 */
    void release() {
        released = true;
        reset(null);
        handler.removeCallbacksAndMessages(null);
        player.removeListener(this);
        manager.release();
    }
}
