package top.imsyy.splayer.car;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import static org.junit.Assert.*;

public class UpdateInstallerTest {
    @Rule public TemporaryFolder storage = new TemporaryFolder();

    /** 验证旧版安卓保存到下载目录时，保留同名文件并复制完整包体 */
    @Test public void savesCompleteApkAlongsideExistingFile() throws IOException {
        File source = storage.newFile("update.apk");
        File downloads = new File(storage.getRoot(), "Download");
        String name = "SPlayer-Next-2.0";
        byte[] first = {1, 2};
        Files.write(source.toPath(), first);
        File saved = UpdateInstaller.saveToDirectory(source, downloads, name);
        byte[] second = new byte[70000];
        second[second.length - 1] = 3;
        Files.write(source.toPath(), second);
        File duplicate = UpdateInstaller.saveToDirectory(source, downloads, name);
        assertEquals(new File(downloads, name + ".apk"), saved);
        assertEquals(new File(downloads, name + " (1).apk"), duplicate);
        assertArrayEquals(first, Files.readAllBytes(saved.toPath()));
        assertArrayEquals(second, Files.readAllBytes(duplicate.toPath()));
    }

    /** 验证复制失败时下载目录不会留下临时文件或残缺 APK */
    @Test public void cleansUnfinishedCopy() throws IOException {
        File downloads = storage.newFolder("Download");
        File missing = new File(storage.getRoot(), "missing.apk");
        assertThrows(IOException.class, () -> UpdateInstaller.saveToDirectory(missing, downloads, "SPlayer-Next-2.0"));
        assertArrayEquals(new String[0], downloads.list());
    }
}
