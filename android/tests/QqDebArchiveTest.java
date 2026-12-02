package com.whaleonebot.ui;
import java.io.*;
import java.util.*;
import java.nio.charset.StandardCharsets;
public class QqDebArchiveTest {
 static String member(String name,String body){return String.format(Locale.ROOT,"%-16s%-12s%-6s%-6s%-8s%-10d`\n",name,"0","0","0","100644",body.length())+body+(body.length()%2==0?"":"\n");}
 static void inspect(String s,List<String> found)throws Exception { QqDebArchive.inspect(new ByteArrayInputStream(s.getBytes(StandardCharsets.US_ASCII)),(name,in)->{found.add(name+":"+in.read());}); }
 public static void main(String[] a)throws Exception{
  String binary=member("debian-binary","2.0\n"),ctl=member("control.tar.xz/","cfg"),data=member("data.tar.xz/","payload"),magic="!<arch>\n",ok=magic+binary+ctl+data;
  List<String> seen=new ArrayList<>();inspect(ok,seen);if(!seen.equals(Arrays.asList("control.tar.xz:99","data.tar.xz:112")))throw new AssertionError();
  for(String bad:new String[]{ok.substring(1),ok.replace("2.0\n","1.0\n"),magic+binary+data+ctl,ok.substring(0,ok.length()-1),ok.substring(0,ok.length()-3),ok+"!",ok.replace("cfg\n","cfgx"),ok.replace("data.tar.xz","evil.tar.xz")}){try{inspect(bad,new ArrayList<>());throw new AssertionError();}catch(IOException expected){}}
  File dir=java.nio.file.Files.createTempDirectory(new File(".tmp").toPath(),"qq-stage-").toFile();byte[] bytes=ok.getBytes(StandardCharsets.US_ASCII);
   File marker=new File(dir,"selected-client");java.nio.file.Files.write(marker.toPath(),new byte[]{42});
   File accepted=QqDebArchive.stage(dir,new ByteArrayInputStream(bytes),bytes.length,pin(bytes));if(!Arrays.equals(bytes,java.nio.file.Files.readAllBytes(accepted.toPath())))throw new AssertionError();java.nio.file.Files.delete(accepted.toPath());
   for(int scenario=0;scenario<4;scenario++){byte[] body=scenario==3?"not a package".getBytes(StandardCharsets.US_ASCII):bytes;long length=body.length+(scenario==1?1:scenario==2?-1:0);try{QqDebArchive.stage(dir,new ByteArrayInputStream(body),length,scenario==0?pin(body).replaceAll(".","0"):pin(body));throw new AssertionError("accepted "+scenario);}catch(IOException expected){}if(dir.list().length!=1||java.nio.file.Files.readAllBytes(marker.toPath())[0]!=42)throw new AssertionError("changed existing client or leaked partial");}
   java.nio.file.Files.delete(marker.toPath());java.nio.file.Files.delete(dir.toPath());System.out.println("PASS: pinned staging, cleanup and existing client preserved; eight invalid envelopes rejected");
  }
  static String pin(byte[] bytes)throws Exception{StringBuilder b=new StringBuilder();for(byte v:java.security.MessageDigest.getInstance("SHA-256").digest(bytes))b.append(String.format(Locale.ROOT,"%02x",v&255));return b.toString();
 }
}
