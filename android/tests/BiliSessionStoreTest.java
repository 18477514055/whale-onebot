package com.whaleonebot;

import android.content.Context;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.security.*;
import java.util.*;
import javax.crypto.*;

/** Desktop entry tests production envelope/atomic file I/O. runOnDevice is an optional instrumentation entry, not shipped. */
public final class BiliSessionStoreTest {
    private static int checks;
    private static void check(boolean ok, String label) { if(!ok)throw new AssertionError(label); checks++; }
    private interface Op { void run() throws Exception; }
    private static void rejects(Op op,String label) throws Exception {
        try {op.run();}catch(Exception expected){checks++;return;}throw new AssertionError(label);
    }
    private static String fixture() { return "SESSDATA=test-"+UUID.randomUUID()+"; bili_jct=test-"+UUID.randomUUID(); }
    private static final class RamKeys implements BiliSessionStore.Keys {
        Map<String,SecretKey> map=new HashMap<>(); boolean available=true;
        public SecretKey key(String alias, boolean create) throws Exception {
            if(!available)throw new KeyStoreException();
            if(!map.containsKey(alias) && create)map.put(alias,KeyGenerator.getInstance("AES").generateKey());
            if(!map.containsKey(alias))throw new KeyStoreException();return map.get(alias);
        }
        public void forget(String alias){map.remove(alias);}
    }
    private static String alias(String bot,String binding) throws Exception {
        byte[] raw=("whale.bili.login.v1\u0000"+bot+"\u0000"+binding).getBytes(StandardCharsets.US_ASCII);
        StringBuilder name=new StringBuilder("whale.bili.v1.");
        for(byte b:MessageDigest.getInstance("SHA-256").digest(raw))name.append(String.format(Locale.ROOT,"%02x",b));
        return name.toString();
    }
    public static void main(String[] args) throws Exception {
        Path dir=Files.createTempDirectory("bili-envelope-"); RamKeys keys=new RamKeys();
        BiliSessionStore store=new BiliSessionStore(dir.toFile(),keys);
        String bot="fixture",binding="primary",self="123",first=fixture(),second=fixture();
        Path file=dir.resolve(alias(bot,binding)), tmp=dir.resolve(alias(bot,binding)+".new");
        check(store.load(bot,binding,self)==null && keys.map.isEmpty(),"a miss does not mint a key");
        store.save(bot,binding,self,first); byte[] v1=Files.readAllBytes(file);
        String disk=new String(v1,StandardCharsets.ISO_8859_1);
        check(!disk.contains("SESSDATA") && !disk.contains(first.substring(9,40)),"no login on disk");
        check(new BiliSessionStore(dir.toFile(),keys).load(bot,binding,self).equals(first),"store object restart");
        store.save(bot,binding,self,first);byte[] v2=Files.readAllBytes(file);
        check(!Arrays.equals(Arrays.copyOfRange(v1,1,13),Arrays.copyOfRange(v2,1,13)),"fresh GCM nonce on replace");
        rejects(()->store.load(bot,binding,"124"),"expected self in AAD");
        for(String[] other:new String[][]{{"other",binding},{bot,"other"}}) {
            String name=alias(other[0],other[1]);keys.map.put(name,keys.map.get(alias(bot,binding))); // force same test key
            Files.write(dir.resolve(name),v2);
            rejects(()->store.load(other[0],other[1],self),"scope AAD independently authenticates bot and binding");
            store.forget(other[0],other[1]);
        }
        byte[] bad=v2.clone();bad[bad.length-1]^=1;Files.write(file,bad);
        rejects(()->store.load(bot,binding,self),"tag tamper rejected");Files.write(file,v2);
        keys.available=false;rejects(()->store.load(bot,binding,self),"no fallback on key outage");
        check(Arrays.equals(v2,Files.readAllBytes(file)),"transient failure preserves existing envelope");keys.available=true;
        Files.createDirectory(tmp);Files.createFile(tmp.resolve("block"));
        rejects(()->store.save(bot,binding,self,second),"failed atomic replace");
        check(store.load(bot,binding,self).equals(first),"old value intact after failed write");
        Files.delete(tmp.resolve("block"));Files.delete(tmp);
        Files.write(tmp,new byte[]{1,2});check(store.load(bot,binding,self).equals(first),"ignore uncommitted temp after crash");
        store.save(bot,binding,self,second);
        check(!Files.exists(tmp) && store.load(bot,binding,self).equals(second),"successful atomic replacement");
        String[] invalid={first+"; extra=x",first+"\r\n",first.replace("; ","; SESSDATA=z; "),"SESSDATA=; bili_jct=x",
            "SESSDATA=space here; bili_jct=x",first+new String(new char[3072]).replace('\0','A')};
        for(String s:invalid)rejects(()->store.save(bot,binding,self,s),"only bounded approved cookies");
        rejects(()->store.forget("../bad",binding),"unsafe scope denied");
        store.save("sibling",binding,self,fixture());Files.write(tmp,new byte[]{1,2});store.forget(bot,binding);
        check(store.load(bot,binding,self)==null && !Files.exists(tmp) && !keys.map.containsKey(alias(bot,binding)),"delete blob, temp and scoped key");
        check(store.load("sibling",binding,self)!=null,"sibling untouched");
        Files.write(file,v2);rejects(()->store.load(bot,binding,self),"forgiven copy remains unreadable when replayed");
        store.forget(bot,binding);store.forget("sibling",binding);Files.delete(dir);
        System.out.println("Bili session envelope: "+checks+" synthetic checks passed");
    }
    /** For an authorized on-device instrumentation runner. Random disposable scope; no registry/network/other apps. */
    public static void runOnDevice(Context c) throws Exception {
        String bot="test-"+UUID.randomUUID(),binding="probe",self="123",value=fixture(),name=alias(bot,binding);
        BiliSessionStore store=BiliSessionStore.of(c); Path file=new File(new File(c.getNoBackupFilesDir(),"bili-sessions-v1"),name).toPath();
        try {
            store.save(bot,binding,self,value);
            check(BiliSessionStore.of(c).load(bot,binding,self).equals(value),"AndroidKeyStore restart");
            KeyStore ks=KeyStore.getInstance("AndroidKeyStore");ks.load(null);
            Key key=ks.getKey(name,null); check(key!=null && key.getEncoded()==null,"nonexportable Android AES key");
            check(Files.exists(file) && !new String(Files.readAllBytes(file),StandardCharsets.ISO_8859_1).contains("SESSDATA"),"no-backup ciphertext only");
            rejects(()->store.load(bot,binding,"124"),"Android GCM AAD mismatch");
        } finally {store.forget(bot,binding);}
        check(!Files.exists(file) && !store.present(bot,binding),"scoped deletion");
    }
}
