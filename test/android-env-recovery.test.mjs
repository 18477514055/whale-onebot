import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Compile the production class; only the Android APIs and environment installer are fixtures.
const source = fileURLToPath(new URL('../android/app/src/com/whaleonebot/ui/BundledEnvironment.java', import.meta.url));
const fixtures = {
  'Context.java': `package android.content;
    import java.io.*;
    public class Context {
      public File getFilesDir(){return new File("files").getAbsoluteFile();}
      public Context getAssets(){return this;}
      public InputStream open(String path)throws IOException{return new FileInputStream(path);}
      public String getPackageName(){return "fixture";}
      public Context getPackageManager(){return this;}
      public android.content.pm.PackageInfo getPackageInfo(String name,int flags){return new android.content.pm.PackageInfo();}
    }`,
  'PackageInfo.java': 'package android.content.pm; public class PackageInfo { public int versionCode=1; public long lastUpdateTime=2; }',
  'Log.java': 'package android.util; public class Log { public static void i(String tag,String msg){} public static void w(String tag,String msg,Throwable... e){} }',
  'QqClientInstaller.java': `package com.whaleonebot.ui; public class QqClientInstaller {
    static boolean usable(java.io.File root){return new java.io.File(root,"bin/bash").isFile();}
  }`,
  'ManagedEnvironment.java': `package com.whaleonebot;
    import java.io.*; import java.nio.file.*;
    public class ManagedEnvironment {
      public static int calls;
      public static void prepare(File files, File archive, String sha)throws IOException {
        calls++;
        Path root=files.toPath().resolve("rootfs");
        if(Files.exists(root) || !Files.readString(archive.toPath()).equals("valid"))throw new IOException("bad archive");
        Files.createDirectories(root.resolve("agent/data"));
        Files.createDirectories(root.resolve("bin")); Files.createFile(root.resolve("bin/bash"));
        for(String dep: android.system.Os.deps) Files.createDirectories(root.resolve("opt/whale/node_modules/"+dep));
      }
    }`,
  'Os.java': `package android.system; import java.nio.file.*;
    public class Os {
      public static String[] deps={"ws","jce","silk-wasm","undici","node-html-parser"};
      public static boolean fail;
      public static void symlink(String target,String link)throws Exception {
        Path p=Path.of(link),src=p.getParent().resolve(target).normalize();
        if(fail || !Files.isDirectory(src))throw new java.io.IOException("link failed");
        // Windows JDK may lack link privileges. Emulate the resolved directory there only.
        if(java.io.File.separatorChar==92){for(String dep:deps)Files.createDirectories(p.resolve(dep));}
        else Files.createSymbolicLink(p,Path.of(target));
      }
    }`,
  'Recovery.java': `import java.nio.file.*; import java.util.zip.*;
    import com.whaleonebot.ui.BundledEnvironment; import com.whaleonebot.ManagedEnvironment;
    public class Recovery {
      static android.content.Context ctx=new android.content.Context();
      static Path root=Path.of("files/rootfs"),app=root.resolve("input/agent-app"),marker=Path.of("files/core-release-cache/.bundled-seeded");
      static void put(Path path,String value)throws Exception{Files.createDirectories(path.getParent()); Files.writeString(path,value);}
      static void core(boolean complete)throws Exception{
        try(ZipOutputStream out=new ZipOutputStream(Files.newOutputStream(Path.of("bundled/core.zip")))){
          for(String name:new String[]{"src/binding-supervisor.mjs","package.json","data/save","config.json","./data/save","node_modules/overwrite","src/server.js","src/last.js"}){
            if(!complete && name.equals("src/server.js"))continue;
            out.putNextEntry(new ZipEntry("payload/"+name)); out.write(42); out.closeEntry();
          }
        }
      }
      static String sync(){return BundledEnvironment.syncBundledAgentAppIfNewer(ctx,root.toFile(),"v2");}
      public static void main(String[] args)throws Exception{
        put(Path.of("bundled/release-index.json"),"index"); put(Path.of("bundled/environment.bin"),"valid");
        BundledEnvironment.seedBundledCache(ctx); assert !Files.exists(marker):"partial cache committed";
        core(false); BundledEnvironment.seedBundledCache(ctx);
        String[] slots=Files.readString(marker).split("[|]"); assert slots.length==4;
        Path slot=marker.resolveSibling(slots[2]); Files.write(slot,new byte[0]);
        BundledEnvironment.seedBundledCache(ctx); assert Files.size(slot)>0;
        assert !BundledEnvironment.ensure(ctx):"missing server accepted";
        assert !Files.exists(app.resolve(".whale-bundled-stamp"));
        core(true); android.system.Os.fail=true; assert sync().startsWith("failed(");
        assert !Files.exists(app.resolve(".whale-bundled-stamp"));
        android.system.Os.fail=false; assert sync().startsWith("synced(");
        Files.delete(app.resolve("src/server.js")); assert sync().startsWith("synced(");
        assert Files.size(app.resolve("src/server.js"))>0;
        Files.delete(app.resolve("src/last.js")); Files.createFile(app.resolve(".whale-bundled-incomplete"));
        assert BundledEnvironment.ensure(ctx); assert Files.size(app.resolve("src/last.js"))>0;
        Path modules=app.resolve("node_modules"); Files.move(modules,app.resolve("previous-modules"));
        assert sync().startsWith("up-to-date("); assert Files.isDirectory(modules.resolve("ws"));
        Files.move(modules,app.resolve("second-modules")); put(modules.resolve("custom"),"kept");
        assert !BundledEnvironment.ensure(ctx); assert Files.readString(modules.resolve("custom")).equals("kept");
        Files.move(modules,app.resolve("custom-modules"));
        put(Path.of("files/tmp/agent-data-keep/user"),"saved"); assert BundledEnvironment.ensure(ctx);
        assert Files.readString(root.resolve("agent/data/user")).equals("saved");
        assert ManagedEnvironment.calls==1:"unnecessary reinstall";
        put(app.resolve("config.json"),"mine"); put(app.resolve("data/save"),"memory");
        Files.delete(root.resolve("bin/bash")); put(Path.of("bundled/environment.bin"),"bad");
        assert !BundledEnvironment.ensure(ctx); assert Files.readString(app.resolve("data/save")).equals("memory");
        put(Path.of("bundled/environment.bin"),"valid"); assert BundledEnvironment.ensure(ctx);
        assert Files.readString(app.resolve("config.json")).equals("mine");
        assert Files.readString(app.resolve("data/save")).equals("memory");
        assert Files.readString(root.resolve("agent/data/user")).equals("saved");
        put(Path.of("files/tmp/agent-data-keep/user"),"stale"); assert BundledEnvironment.ensure(ctx);
        assert Files.readString(root.resolve("agent/data/user")).equals("saved");
        assert Files.readString(Path.of("files/tmp/agent-data-keep/user")).equals("stale");
      }
    }`,
};

test('Android bundled cache, first deployment, dependency repair, rollback and data recovery', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'whale-env-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(fixtures)) writeFileSync(join(cwd, name), text);
  const opts = { cwd, stdio: 'inherit' };
  execFileSync('javac', ['-encoding', 'UTF-8', '-d', '.', source, ...Object.keys(fixtures)], opts);
  execFileSync('java', ['-ea', '-cp', '.', 'Recovery'], opts);
});
