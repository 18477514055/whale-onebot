package com.whaleonebot.backup;
import java.io.*;
import java.nio.file.*;
import java.util.*;
/** Exercise capture up to the database open boundary, without touching a real account or a live journal. */
public final class CoreBackupJournalTest {
 public static void main(String[] args)throws Exception {
  Path live=Files.createTempDirectory(Paths.get(args[0]),"journal-fixture-");int cases=0;
  try{Path dir=Files.createDirectory(live.resolve("durable"));Files.createFile(dir.resolve("durable.sqlite"));
   for(String ext:Arrays.asList("journal","wal","shm"))for(int n:new int[]{0,12,28,512})for(boolean hot:new boolean[]{false,true}){
    if(n==0&&hot)continue;byte[] bytes=new byte[n];if(hot)bytes[0]=1;else if(n>28)bytes[28]=7;
    Path side=Files.write(dir.resolve("durable.sqlite-"+ext),bytes);boolean ok=ext.equals("journal")&&!hot&&(n==0||n>=28);
    PortableDatabase.Backend backend=new PortableDatabase.Backend(){public void regular(Path p,long max)throws Exception{if(!Files.isRegularFile(p,LinkOption.NOFOLLOW_LINKS)||Files.size(p)>max)throw new AssertionError();}public PortableDatabase open(Path p,boolean create)throws Exception{if(create)throw new AssertionError();throw new IOException("OPEN_READ_ONLY");}};
    try{CoreBackupProjection.capture(live,"bot",new CoreArchive("1","test","",Arrays.asList("qq")),backend);throw new AssertionError();}catch(IOException ex){String expect=ok?"OPEN_READ_ONLY":"BACKUP_SQLITE_SIDECAR_"+ext.toUpperCase(Locale.ROOT);if(!expect.equals(ex.getMessage()))throw new AssertionError(expect,ex);}
    if(!Arrays.equals(bytes,Files.readAllBytes(side)))throw new AssertionError("sidecar modified");Files.delete(side);cases++;
   }
  }finally{CoreDataTransaction.erase(live);}System.out.println("CoreBackupJournalTest PASS: "+cases+" sidecar cases");
 }
}
