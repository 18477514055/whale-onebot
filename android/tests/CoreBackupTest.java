package com.whaleonebot.backup;

import java.io.*;
import java.nio.file.*;
import java.util.*;

/** Offline fixture. No device, sockets, credentials, or Android framework. */
public final class CoreBackupTest {
    static int n;
    static void yes(boolean b){if(!b)throw new AssertionError();n++;}
    interface Run{void run() throws Exception;}
    static void fails(Run r)throws Exception{try{r.run();}catch(Exception expected){n++;return;}throw new AssertionError("did not reject");}
    static void code(String value,Run run)throws Exception{try{run.run();}catch(IOException e){yes(value.equals(e.getMessage()));return;}throw new AssertionError("expected "+value);}
    public static void main(String[] args)throws Exception{
        String d=BackupDocument.DOWNLOADS,x=BackupDocument.EXTERNAL,name="test.whalebackup",root="/storage/emulated/0/Download",mime="application/octet-stream";
        for(String id:Arrays.asList("123","msf:123","raw:"+root+"/folder/"+name)){BackupDocument.provider(d,true);BackupDocument.identity(d,id,name,mime,root);}
        BackupDocument.provider(x,true);BackupDocument.identity(x,"primary:Download/"+name,name,mime,root);
        code("BACKUP_LOCAL_PROVIDER_REQUIRED",()->BackupDocument.provider("cloud.documents",true));code("BACKUP_SINGLE_DOCUMENT_REQUIRED",()->BackupDocument.provider(d,false));
        for(String id:Arrays.asList("downloads","msd:12","raw:/data/"+name,"raw:"+root+"/../"+name))code("BACKUP_DOCUMENT_SCOPE",()->BackupDocument.identity(d,id,name,mime,root));
        code("BACKUP_DOCUMENT_NAME",()->BackupDocument.identity(d,"123","other.txt",mime,root));code("BACKUP_DOCUMENT_TYPE",()->BackupDocument.identity(d,"123",name,"vnd.android.document/directory",root));code("BACKUP_DOCUMENT_SCOPE",()->BackupDocument.identity(x,"primary:Android/data/"+name,name,mime,root));
        CoreArchive a=new CoreArchive("1.4.0","robot","be kind",Arrays.asList("qq","bilibili"));a.add("doc","local.md","11","local knowledge");a.add("setting","knowledge.enabled","","true");a.add("persona","default","","{\"mood\":4}");a.add("person","qq","55","{\"name\":\"someone\"}");
        ByteArrayOutputStream out=new ByteArrayOutputStream();byte[] sum=a.write(out);byte[] b=out.toByteArray();CoreArchive read=CoreArchive.read(new ByteArrayInputStream(b),sum);yes(read.name.equals(a.name)&&read.persona.equals(a.persona)&&read.platforms.equals(a.platforms)&&read.rows.size()==4);
        fails(()->a.add("doc","../go.md","0","something"));fails(()->a.add("doc","folder/foo.txt","0","x"));fails(()->a.add("doc","local.md","1234","duplicate"));fails(()->a.add("session","id","","ignored"));fails(()->a.add("setting","provider.apiKey","","dummy"));fails(()->a.add("setting","knowledge.enabled","","cmd"));fails(()->a.add("doc","secret.md","0","sessionId=synthetic-test-only"));fails(()->a.add("doc","secret.md","0","{\"apiKey\":\"synthetic-only\"}"));fails(()->a.add("person","qq","../../oops","{}"));fails(()->new CoreArchive("v1","foo","Bearer example-only",Arrays.asList("qq")));
        fails(()->CoreArchive.read(new ByteArrayInputStream(Arrays.copyOf(b,b.length-1)),null));fails(()->CoreArchive.read(new ByteArrayInputStream(Arrays.copyOf(b,b.length+1)),null));byte[] other=b.clone();other[other.length-1]^=1;fails(()->CoreArchive.read(new ByteArrayInputStream(other),null));fails(()->CoreArchive.read(new ByteArrayInputStream(b),new byte[32]));
        final class Doc implements BackupDocument.Target {
            byte[] bytes={};boolean corrupt,discarded,denied;public InputStream read(){return new ByteArrayInputStream(bytes);}
            public OutputStream write()throws IOException{if(denied)throw new IOException("provider denied");return new ByteArrayOutputStream(){public void close(){bytes=toByteArray();if(corrupt)bytes[0]^=1;}};}
            public void discard(){discarded=true;bytes=new byte[0];}
        }
        Doc good=new Doc();BackupDocument.publish(a,good);yes(Arrays.equals(good.bytes,b));code("BACKUP_TARGET_NOT_EMPTY",()->BackupDocument.publish(a,good));yes(!good.discarded&&Arrays.equals(good.bytes,b));
        Doc bad=new Doc();bad.corrupt=true;code("BACKUP_TARGET_VERIFY",()->BackupDocument.publish(a,bad));yes(bad.discarded&&bad.bytes.length==0);Doc denied=new Doc();denied.denied=true;code("BACKUP_TARGET_WRITE",()->BackupDocument.publish(a,denied));yes(denied.discarded);
        BackupDocument.Target unreadable=new BackupDocument.Target(){public InputStream read(){throw new SecurityException("private filename");}public OutputStream write(){throw new AssertionError();}public void discard(){throw new AssertionError();}};code("BACKUP_TARGET_READ",()->BackupDocument.publish(a,unreadable));
        Path f=Files.createTempDirectory("core-backup-fixture-");try{
            List<Boolean> outcomes=new ArrayList<>();CoreDataTransaction t=new CoreDataTransaction(f,"core-1",outcomes::add),s=new CoreDataTransaction(f,"core-2");fails(()->new CoreDataTransaction(f,"../core-2"));fails(()->new CoreDataTransaction(f,"whale-1"));fails(()->new CoreDataTransaction(f,"legacy-whale-1"));fails(()->new CoreDataTransaction(f,"custom-external"));Files.createDirectory(t.live());Path original=Files.write(t.live().resolve("private"),new byte[]{1,2,3});Files.createDirectory(s.live());Path sibling=Files.write(s.live().resolve("private"),new byte[]{7,8,9});
            fails(()->t.release("one",()->{yes(!Files.exists(original));throw new IOException("registry rejected");}));yes(Arrays.equals(Files.readAllBytes(original),new byte[]{1,2,3}));
            // Interrupted before owner commit: recovery restores the exact old tree. Error simulates process death (not a catchable commit failure).
            try{t.release("one",()->{throw new AssertionError("simulated crash");});throw new IOException("expected interruption");}catch(AssertionError expected){}yes(!Files.exists(original));t.recover("one");yes(Files.exists(original));
            t.release("one",()->{});yes(!Files.exists(t.live()));yes(Files.exists(sibling));yes(outcomes.equals(Arrays.asList(false,false,true)));
            fails(()->t.stageRestore("new-owner",dir->{Files.write(dir.resolve("partial"),new byte[]{3});throw new IOException("disk full");}));yes(!Files.exists(t.live()));
            t.stageRestore("new-owner",dir->Files.write(dir.resolve("restored"),new byte[]{42}));t.recover("");yes(!Files.exists(t.live()));
            t.stageRestore("new-owner",dir->Files.write(dir.resolve("restored"),new byte[]{42}));t.recover("new-owner");yes(Files.readAllBytes(t.live().resolve("restored"))[0]==42);fails(()->t.stageRestore("other",dir->{}));yes(Arrays.equals(Files.readAllBytes(sibling),new byte[]{7,8,9}));
        }finally{CoreDataTransaction.erase(f);}System.out.println("CoreBackupTest: "+n+" assertions passed");
    }
}
