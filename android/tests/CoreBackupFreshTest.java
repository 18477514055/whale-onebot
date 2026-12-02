package com.whaleonebot.backup;

import java.io.*;
import java.nio.file.*;
import java.util.Arrays;

/** Cold instance: no rootfs, account, runtime databases, or device required. */
public final class CoreBackupFreshTest {
    public static void main(String[] args)throws Exception {
        Path files=Files.createTempDirectory("cold-instance-");
        try {
            CoreDataTransaction fs=new CoreDataTransaction(files,"core-cold",true,c->{throw new AssertionError();});
            fs.recover("bot"); CoreArchive data=new CoreArchive("1.0.1","robot","",Arrays.asList("qq","bilibili"));
            data.add("slot","slot-qq","qq","shared"); data.add("slot","slot-bili","bilibili","isolated");
            CoreBackupProjection.capture(fs.live(),"bot",data,null); // no database access permitted
            Path doc=Files.createFile(files.resolve("fresh.whalebackup"));
            BackupDocument.publish(data,new BackupDocument.Target(){
                public InputStream read()throws IOException{return Files.newInputStream(doc);}
                public OutputStream write()throws IOException{return Files.newOutputStream(doc);}
                public void discard(){throw new AssertionError();}
            });
            try(InputStream stream=Files.newInputStream(doc)){
                CoreArchive read=CoreArchive.read(stream,null);
                if(!read.platforms.equals(data.platforms)||read.slots.size()!=2||!read.scopes.isEmpty()||read.rows.size()!=2||Files.exists(files.resolve("rootfs")))throw new AssertionError();
            }
            System.out.println("CoreBackupFreshTest PASS: "+Files.size(doc)+" bytes; verified 2 platforms / 2 slots / 0 accounts; no runtime tree created");
        }finally{CoreDataTransaction.erase(files);}
    }
}
