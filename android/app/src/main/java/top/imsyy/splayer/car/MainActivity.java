package top.imsyy.splayer.car;

import com.getcapacitor.BridgeActivity;
import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.net.Uri;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.FileProvider;
import java.io.File;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CompletableFuture;

public class MainActivity extends BridgeActivity {
    private static final int OPEN_APK = 7313;
    private CompletableFuture<Object> pluginSelection;
    private CompletableFuture<Object> updateInstallation;
    private CompletableFuture<Boolean> downloadPermission;
    private final ActivityResultLauncher<String> requestDownloadPermission = registerForActivityResult(
        new ActivityResultContracts.RequestPermission(), granted -> {
            if (downloadPermission != null) downloadPermission.complete(granted);
            downloadPermission = null;
        });

    /**
     * 注册唯一的应用桥接，继续使用现有 Vue 入口
     * @param state - Activity 恢复状态
     */
    @Override public void onCreate(Bundle state) {
        registerPlugin(AppBridgePlugin.class);
        super.onCreate(state);
        NativePlatform.activity = new java.lang.ref.WeakReference<>(this);
    }

    /**
     * 通过系统文档选择器导入插件，不请求公共存储权限
     * @return 插件源码，取消时为空
     */
    CompletableFuture<Object> pickPlugin() {
        if (pluginSelection != null) throw new IllegalStateException("已有插件选择窗口");
        pluginSelection = new CompletableFuture<>();
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*").addCategory(Intent.CATEGORY_OPENABLE);
        startActivityForResult(intent, 7311);
        return pluginSelection;
    }

    /**
     * 校验 APK 后打开系统默认安装器或存入公共下载目录
     * @param path - 私有更新包路径
     * @param version - 目标版本名称
     * @param sha512 - 原仓库发布摘要
     * @param saveApk - 是否保存副本供车机文件管理器打开
     * @return 保存副本成功时为 true，取消或从安装器返回时为 false
     */
    CompletableFuture<Object> installUpdate(String path, String version, String sha512, boolean saveApk) {
        if (updateInstallation != null || downloadPermission != null) throw new IllegalStateException("已有更新安装窗口");
        CompletableFuture<Boolean> writable = CompletableFuture.completedFuture(true);
        if (saveApk && Build.VERSION.SDK_INT < 29
            && checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
            writable = new CompletableFuture<>();
            downloadPermission = writable;
            try { requestDownloadPermission.launch(Manifest.permission.WRITE_EXTERNAL_STORAGE); }
            catch (RuntimeException error) { downloadPermission = null; throw error; }
        }
        Context context = getApplicationContext();
        CompletableFuture<File> prepared = writable.thenApplyAsync(granted -> {
            if (!granted) return null;
            try {
                File apk = UpdateInstaller.verify(context, path, version, sha512);
                if (saveApk) UpdateInstaller.saveToDownloads(context, apk, version);
                return apk;
            } catch (Exception error) { throw new java.util.concurrent.CompletionException(error); }
        });
        if (saveApk) return prepared.thenApply(apk -> apk != null);
        CompletableFuture<Object> pending = new CompletableFuture<>();
        updateInstallation = pending;
        prepared.whenComplete((apk, error) -> runOnUiThread(() -> {
            if (updateInstallation != pending) return;
            if (error != null) { finishUpdate(error); return; }
            try {
                Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", apk);
                Intent intent = new Intent(Intent.ACTION_VIEW).setDataAndType(uri, UpdateInstaller.APK_MIME)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                startActivityForResult(intent, OPEN_APK);
            } catch (Exception failure) { finishUpdate(failure); }
        }));
        return pending;
    }

    /**
     * 结束系统窗口等待，保留已下载的更新包以便重试
     * @param error - 校验或启动系统窗口时发生的错误
     */
    private void finishUpdate(Throwable error) {
        CompletableFuture<Object> pending = updateInstallation;
        updateInstallation = null;
        if (pending == null) return;
        if (error != null) pending.completeExceptionally(error);
        else pending.complete(false);
    }

    /**
     * 处理默认安装器返回和插件文件选择结果
     * @param request - 请求编号
     * @param result - 选择结果
     * @param data - 文档地址
     */
    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == OPEN_APK) { finishUpdate(null); return; }
        if (request != 7311 || pluginSelection == null) return;
        CompletableFuture<Object> pending = pluginSelection;
        pluginSelection = null;
        if (result != RESULT_OK || data == null || data.getData() == null) { pending.complete(null); return; }
        CompletableFuture.runAsync(() -> {
            try (InputStream input = getContentResolver().openInputStream(data.getData()); ByteArrayOutputStream output = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[8192];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    if (output.size() + count > 5 * 1024 * 1024) throw new IllegalArgumentException("插件文件超过 5 MiB");
                    output.write(buffer, 0, count);
                }
                pending.complete(output.toString(StandardCharsets.UTF_8.name()));
            } catch (Exception error) { pending.completeExceptionally(error); }
        });
    }

    /** 界面销毁时终止文件选择等待，不中断媒体服务 */
    @Override public void onDestroy() {
        finishUpdate(null);
        if (downloadPermission != null) downloadPermission.complete(false);
        if (pluginSelection != null) pluginSelection.complete(null);
        if (NativePlatform.activity.get() == this) NativePlatform.activity.clear();
        super.onDestroy();
    }
}
