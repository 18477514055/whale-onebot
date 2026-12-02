package com.whaleonebot.backup;

import com.whaleonebot.install.CoreInstaller;
import java.io.*;
import java.nio.file.*;
import java.util.Arrays;

/** Exercise the same data-quarantine + installer reset nesting as the Android release action. */
public final class CoreReleaseIsolationFixture {
    public static void run(File files) throws Exception {
        CoreDataTransaction[] tx = new CoreDataTransaction[3];
        Path[] notes = new Path[3];
        for (int n=0; n<3; n++) {
            tx[n] = new CoreDataTransaction(files.toPath(), "core-" + (char)('a'+n));
            notes[n] = Files.createDirectory(tx[n].live()).resolve("same-name.bin");
            Files.write(notes[n], new byte[]{(byte)n}, StandardOpenOption.CREATE_NEW);
        }
        try (OutputStream b=Files.newOutputStream(notes[1], StandardOpenOption.APPEND);
             OutputStream c=Files.newOutputStream(notes[2], StandardOpenOption.APPEND)) {
            tx[0].release("bot-a", () -> CoreInstaller.reset(files,"core-a", () -> {
                try {
                    if (Files.exists(notes[0])) throw new AssertionError("target not quarantined");
                    b.write(11); c.write(22); b.flush(); c.flush();
                } catch (IOException e) { throw new UncheckedIOException(e); }
            }));
            b.write(12); c.write(23);
        }
        if (Files.exists(tx[0].live()) || !Arrays.equals(Files.readAllBytes(notes[1]),new byte[]{1,11,12})
                || !Arrays.equals(Files.readAllBytes(notes[2]),new byte[]{2,22,23}))
            throw new AssertionError("release touched sibling data");
        System.out.println("PASS: two sibling data handles writable during and after third instance release (filesystem fixture)");
    }
}
