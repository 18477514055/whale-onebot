import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const ui = path.join(root, 'android/app/src/com/whaleonebot/ui');
const fixture = String.raw`package com.whaleonebot.ui;
import java.util.*;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.zip.*;
public class ArchiveProbe {
  static final String doc="SKILL.md", meta="skill.json", md="# 离线测试\n只做摘要。", manifest="{\"id\":\"digest\",\"name\":\"测试\",\"allowedTools\":[\"web_search\"]}";
  static byte[] b(String s) { return s.getBytes(StandardCharsets.UTF_8); }
  static Map<String,Object> read(byte[] bytes) throws Exception { return SkillArchive.unzip(new ByteArrayInputStream(bytes)); }
  static byte[] build(Object... pairs) throws Exception {
    ByteArrayOutputStream out=new ByteArrayOutputStream();
    try (ZipOutputStream zip=new ZipOutputStream(out)) {
      for (int i=0;i<pairs.length;i+=2) {
        zip.putNextEntry(new ZipEntry((String)pairs[i]));
        zip.write((byte[])pairs[i+1]); zip.closeEntry();
      }
    }
    return out.toByteArray();
  }
  static int mark(byte[] bytes, int sig, int offset) {
    for (int i=offset;i+4<=bytes.length;i++) if(bytes[i]==80&&bytes[i+1]==75&&bytes[i+2]==sig&&bytes[i+3]==sig+1)return i;
    throw new AssertionError("missing ZIP signature");
  }
  interface Action { void run() throws Exception; }
  static int rejected;
  static void reject(String label,Action action) throws Exception {
    try {action.run();throw new AssertionError("accepted: "+label);} catch(IOException ok){rejected++;}
  }
  static void patch(String label,byte[] original,int pos,int value) throws Exception {
    byte[] copy=original.clone();copy[pos]=(byte)value;reject(label,()->read(copy));
  }
  public static void main(String[] args) throws Exception {
    SkillArchive dir=new SkillArchive();dir.add(doc,b(md));dir.add(meta,b(manifest));
    Map<String,Object> files=dir.finish();
    byte[] stored=SkillArchive.zip(files);
    if(!files.equals(read(stored))||!files.equals(read(build(meta,b(manifest),doc,b(md)))))throw new AssertionError("roundtrip");
    if(!md.equals(read(build(doc,b("\uFEFF"+md))).get(doc)))throw new AssertionError("single/BOM");
    if(!read(build(doc,b(String.join("",Collections.nCopies(65536,"x"))))).containsKey(doc))throw new AssertionError("boundary");
    reject("missing doc",()->read(build(meta,b(manifest))));
    reject("duplicate folder entry",()->dir.add(doc,b(md)));
    reject("missing directory doc",()->new SkillArchive().finish());
    reject("extra file export",()->{files.put("run.js",md);SkillArchive.zip(files);});
    for(String name:new String[]{"../SKILL.md","nested/SKILL.md","/SKILL.md",".env","readme.md","skill.md","dir/","SKILL.md/child","scripts/run.sh","a\\SKILL.md","D:SKILL.md","out.zip"}) {
      reject(name,()->read(build(doc,b(md),name,b("bad"))));
    }
    reject("too many",()->read(build(doc,b(md),meta,b(manifest),"run.js",b("bad"))));
    reject("UTF8",()->read(build(doc,new byte[]{(byte)0xc0,(byte)0x80})));
    reject("NUL",()->read(build(doc,b("xx\0xx"))));
    reject("shebang",()->read(build(doc,b("#!/bin/sh"))));
    reject("script declaration",()->read(build(doc,b("---\nscripts: x\n---\nfoo"))));
    reject("metadata script",()->read(build(doc,b(md),meta,b("{\"name\":\"xx\",\"id\":\"hello\",\"scripts\":[]}"))));
    reject("duplicate metadata",()->read(build(doc,b(md),meta,b("{\"name\":\"a\",\"name\":\"b\",\"id\":\"cc\"}"))));
    reject("manifest byte limit",()->read(build(doc,b(md),meta,new byte[32769])));
    reject("zip byte limit",()->read(new byte[131073]));
    reject("inflate size",()->read(build(doc,b(String.join("",Collections.nCopies(65537,"x"))))));
    reject("trailing",()->read(Arrays.copyOf(stored,stored.length+1)));
    reject("truncated",()->read(Arrays.copyOf(stored,stored.length-1)));
    int c=mark(stored,1,0);
    patch("symlink",stored,c+41,0xa0); patch("directory",stored,c+38,16);patch("reparse",stored,c+39,4);
    patch("local filename",stored,30,'X');patch("central filename",stored,c+46,'Y');
    patch("unknown flag",stored,c+8,1);patch("offset",stored,c+42,1);patch("CRC",stored,38,'z');
    byte[] duplicate=build(doc,b(md),"SKILL.mD",b(md));
    duplicate[mark(duplicate,3,4)+37]='d';duplicate[mark(duplicate,1,mark(duplicate,1,0)+4)+53]='d';
    reject("duplicate zip name",()->read(duplicate));
    byte[] bomb=build(doc,b(String.join("",Collections.nCopies(65536,"x"))));
    int cen=mark(bomb,1,0),desc=mark(bomb,7,0);
    for(int p:new int[]{cen+24,desc+12}) {Arrays.fill(bomb,p,p+4,(byte)0);bomb[p]=1;}
    reject("underreported content size",()->read(bomb));
    System.out.println("strict ZIP OK: "+rejected+" negative cases");
  }
}`;

test('离线 JVM：目录文本 → STORED ZIP 回环、DEFLATE 导入、UTF-8 与头部篡改拒绝', () => {
  const base = path.join(root, '.tmp/b3a6-sk');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, 'zip-test-'));
  try {
    writeFileSync(path.join(dir, 'ArchiveProbe.java'), fixture);
    const opts = { cwd: dir, encoding: 'utf8', timeout: 30000 };
    execFileSync('javac', ['--release', '8', '-encoding', 'UTF-8', '-Xlint:-options', '-d', '.', path.join(ui,'SkillArchive.java'), 'ArchiveProbe.java'], opts);
    const out = execFileSync('java', ['-cp', '.', 'com.whaleonebot.ui.ArchiveProbe'], opts);
    assert.match(out, /strict ZIP OK: [34]\d negative cases/);
    console.log(out.trim());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('安卓入口：系统树、只读内存验证、预览授权、单次 ZIP 导出', () => {
  const activity = readFileSync(path.join(ui,'NativeManageScreen.java'), 'utf8');
  for (const part of ['ACTION_OPEN_DOCUMENT_TREE', 'buildChildDocumentsUriUsingTree', 'Document.FLAG_VIRTUAL_DOCUMENT',
    'stat.st_nlink != 1', 'android.system.Os.readlink', 'SkillArchive.unzip(in)', 'SkillArchive.zip(',
    'preview(screen, readTree(', 'screen.previewImport(fields("files", files))', 'application/zip', '".zip"']) assert.ok(activity.includes(part), part);
  const code = readFileSync(path.join(ui, 'SkillArchive.java'), 'utf8');
  assert.doesNotMatch(code, /FileOutputStream|java\.nio\.file|ProcessBuilder|Runtime\.getRuntime/);
});
