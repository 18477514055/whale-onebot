package com.whaleonebot.ui;
import java.io.IOException;
public class QqOfficialReleaseTest {
 public static void main(String[] args)throws Exception {
  String url="https://qqdl.gtimg.cn/qqfile/QQNTV2/9.9.37/release/816b3c79/QQ_3.2.35_261103_arm64_01.deb";
  String script="var params= {\"version\":\"3.2.35\",\"armDownloadUrl\":{\"deb\":\""+url+"\"}};";
  if(!QqOfficialRelease.parse(script).deb.equals(url))throw new AssertionError();
  for(String bad:new String[]{script.replace("arm64","amd64"),script.replace("gtimg.cn","gtimg.cn.invalid"),script.replace("https:","http:"),script.replace("QQ_3.2.35","QQ_3.2.30"),script.replace("armDownloadUrl","x64DownloadUrl"),"var params= execute();"}){
   try{QqOfficialRelease.parse(bad);throw new AssertionError();}catch(IOException expected){}
  }
  System.out.println("PASS: official ARM64 package selector, six invalid candidates refused");
  if(args.length>0){QqOfficialRelease live=QqOfficialRelease.latest();System.out.println("LIVE official metadata: "+live.version+" "+live.deb);}
 }
}
