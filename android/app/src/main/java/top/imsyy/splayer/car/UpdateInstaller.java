package top.imsyy.splayer.car;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.media.MediaScannerConnection;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.FileUtils;
import android.provider.MediaStore;
import android.util.Base64;
import com.getcapacitor.JSObject;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashSet;
import org.json.JSONArray;

/** APK 更新只能使用本应用私有缓存，系统安装前校验发布身份 */
final class UpdateInstaller {
    static final String APK_MIME = "application/vnd.android.package-archive";

    /**
     * 返回实际安装版本与唯一的更新缓存位置
     * @param context - 应用上下文
     * @return 当前版本编号、支持架构和私有 APK 路径
     */
    static JSObject info(Context context) throws Exception {
        PackageInfo installed = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
        return new JSObject().put("versionCode", versionCode(installed))
            .put("abis", new JSONArray(Arrays.asList(Build.SUPPORTED_ABIS)))
            .put("apkPath", new File(context.getCacheDir(), "updates/update.apk").getCanonicalPath());
    }

    /**
     * 校验 APK 未被替换，并且由当前应用相同的签名密钥发布
     * @param context - 应用上下文
     * @param path - 已下载的私有 APK 路径
     * @param version - 检查结果中的版本名称
     * @param expectedHash - 从原仓库取得的 SHA-512 摘要
     * @return 可以交给系统安装器的 APK
     */
    @SuppressWarnings("deprecation")
    static File verify(Context context, String path, String version, String expectedHash) throws Exception {
        File apk = new File(context.getCacheDir(), "updates/update.apk").getCanonicalFile();
        if (!apk.getPath().equals(path) || !apk.isFile()) throw new IOException("更新 APK 路径无效");
        MessageDigest hash = MessageDigest.getInstance("SHA-512");
        try (FileInputStream input = new FileInputStream(apk)) {
            byte[] buffer = new byte[65536];
            int count;
            while ((count = input.read(buffer)) != -1) hash.update(buffer, 0, count);
        }
        if (!Base64.encodeToString(hash.digest(), Base64.NO_WRAP).equals(expectedHash)) {
            throw new IOException("更新 APK 的 SHA-512 摘要不一致");
        }
        PackageManager packages = context.getPackageManager();
        PackageInfo next = packages.getPackageArchiveInfo(apk.getPath(), PackageManager.GET_SIGNATURES);
        PackageInfo installed = packages.getPackageInfo(context.getPackageName(), PackageManager.GET_SIGNATURES);
        if (next == null || !context.getPackageName().equals(next.packageName)
            || !version.equals(next.versionName) || versionCode(next) <= versionCode(installed)) {
            throw new IOException("更新 APK 的包名或版本无效");
        }
        if (next.signatures == null || installed.signatures == null || next.signatures.length == 0
            || !new HashSet<>(Arrays.asList(next.signatures)).equals(new HashSet<>(Arrays.asList(installed.signatures)))) {
            throw new IOException("更新 APK 的签名与当前安装版本不一致");
        }
        return apk;
    }

    /**
     * 将已校验的 APK 发布到主存储的公共下载目录
     * @param context - 应用上下文
     * @param apk - 私有缓存中的更新包
     * @param version - 已校验的目标版本名称
     */
    @SuppressWarnings("deprecation")
    static void saveToDownloads(Context context, File apk, String version) throws IOException {
        String baseName = "SPlayer-Next-" + version.replaceAll("[^a-zA-Z0-9._-]", "_");
        if (Build.VERSION.SDK_INT < 29) {
            File downloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
            File saved = saveToDirectory(apk, downloads, baseName);
            MediaScannerConnection.scanFile(context, new String[] {saved.getPath()}, new String[] {APK_MIME}, null);
            return;
        }
        ContentResolver resolver = context.getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, baseName + ".apk");
        values.put(MediaStore.Downloads.MIME_TYPE, APK_MIME);
        values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
        values.put(MediaStore.Downloads.IS_PENDING, 1);
        Uri destination = resolver.insert(MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), values);
        if (destination == null) throw new IOException("无法在下载目录创建 APK");
        try {
            try (FileInputStream input = new FileInputStream(apk);
                 OutputStream output = resolver.openOutputStream(destination)) {
                if (output == null) throw new IOException("无法写入下载目录");
                FileUtils.copy(input, output);
            }
            values.clear();
            values.put(MediaStore.Downloads.IS_PENDING, 0);
            if (resolver.update(destination, values, null, null) != 1) throw new IOException("无法发布下载的 APK");
        } catch (IOException | RuntimeException error) {
            try { resolver.delete(destination, null, null); }
            catch (RuntimeException cleanup) { error.addSuppressed(cleanup); }
            throw error;
        }
    }

    /**
     * 在旧版安卓的下载目录写完临时文件后再发布，保留同名文件
     * @param apk - 已校验的源文件
     * @param directory - 公共下载目录
     * @param baseName - 不含扩展名的 APK 文件名
     * @return 已保存的 APK
     */
    static File saveToDirectory(File apk, File directory, String baseName) throws IOException {
        if (!directory.mkdirs() && !directory.isDirectory()) throw new IOException("无法创建下载目录");
        File temp = File.createTempFile(".splayer-", ".part", directory);
        try {
            try (FileInputStream input = new FileInputStream(apk); FileOutputStream output = new FileOutputStream(temp)) {
                byte[] buffer = new byte[65536];
                int count;
                while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
            }
            File target = new File(directory, baseName + ".apk");
            for (int i = 1; !target.createNewFile(); i++) target = new File(directory, baseName + " (" + i + ").apk");
            if (temp.renameTo(target)) return target;
            target.delete();
            throw new IOException("无法保存下载的 APK");
        } finally {
            temp.delete();
        }
    }

    /**
     * 兼容最低支持系统的版本编号读取
     * @param info - APK 或当前安装包信息
     * @return 递增的 Android 版本编号
     */
    @SuppressWarnings("deprecation")
    private static long versionCode(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }
}
