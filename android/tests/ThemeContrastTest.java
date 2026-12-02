package com.whaleonebot.ui;

import java.util.Locale;

/** Composites actual Theme tokens. Checks gradient stops and worst-case photos, not OEM rendering. */
public final class ThemeContrastTest {
    static int over(int layer,int base){int a=layer>>>24,r=0;for(int shift:new int[]{16,8,0})r|=((((layer>>>shift&255)*a+(base>>>shift&255)*(255-a)+127)/255)<<shift);return r|0xff000000;}
    static double lum(int color){double y=0;double[] weights={0.2126,0.7152,0.0722};for(int i=0;i<3;i++){double s=(color>>>(16-8*i)&255)/255.0;y+=weights[i]*(s<=0.04045?s/12.92:Math.pow((s+0.055)/1.055,2.4));}return y;}
    static double ratio(int a,int b){double x=lum(a)+0.05,y=lum(b)+0.05;return Math.max(x,y)/Math.min(x,y);}
    public static void main(String[] args){int failed=0;for(Theme t:Theme.ALL){double min=ratio(t.accent,t.onAccent);String pair="primary button";
        int glow=t.dark?t.accent:0xffffffff;
        for(int stop:new int[]{t.g0,t.g1,t.g2})for(int bg:new int[]{stop,over((glow&0xffffff)|0x30000000,stop),over(t.scrimTop,t.dark?0xffffffff:0xff000000),over(t.scrimBottom,t.dark?0xffffffff:0xff000000)}){
            for(int layer:new int[]{0,t.cardFill,(t.accent&0xffffff)|0x24000000,t.ghostFill})for(int ink:new int[]{t.textPrimary,t.textSecondary,t.textTertiary}){
                int surface=over(layer,bg);double d=ratio(surface,ink);if(d<min){min=d;pair=String.format(Locale.ROOT,"#%06X on #%06X",ink&0xffffff,surface&0xffffff);}
            }
        }
        System.out.printf(Locale.ROOT,"%s %.2f %s%n",t.id,min,pair);if(min<4.5)failed++;
    }if(failed!=0)throw new AssertionError(failed+" palettes below 4.5");}
}
