package com.whaleonebot.ui;

import android.content.Context;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.Locale;
import static android.view.ViewGroup.LayoutParams.*;
import static com.whaleonebot.ui.HealthArchiveEngine.*;

/** [layer: shell-android] Render snapshots only. A recorded end never drives a live login action. */
final class MonitorViews {
    interface Pick { void select(int i); }

    static LinearLayout choices(Context c, Theme t, String[] labels, int selected, Pick pick) {
        LinearLayout out = Ui.column(c);
        TextView[] buttons = new TextView[labels.length];
        int max = Ui.dp(c, Theme.TOUCH);
        for (int i=0; i<labels.length; i++) {
            final int n=i;
            TextView b=buttons[i]=Ui.button(c,t,labels[i],i==selected);
            b.setSelected(i==selected);
            b.setOnClickListener(v -> pick.select(n));
            max=Math.max(max,(int)Math.ceil(b.getPaint().measureText(labels[i]))+b.getPaddingLeft()+b.getPaddingRight()+Ui.dp(c,4));
        }
        int gap=Ui.dp(c,Theme.S2);
        int width=Ui.dp(c,c.getResources().getConfiguration().screenWidthDp-2*Theme.S4);
        int perRow=(max+gap)*labels.length-gap<=width ? labels.length : 2;
        for (int i=0;i<buttons.length;i+=perRow) {
            LinearLayout row=Ui.row(c);
            for(int j=i;j<Math.min(i+perRow,buttons.length);j++) {
                LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(0,WRAP_CONTENT,1);
                if(j>i) lp.leftMargin=gap;
                row.addView(buttons[j],lp);
            }
            LinearLayout.LayoutParams lp=Ui.llp(MATCH_PARENT,WRAP_CONTENT);
            if(i>0)lp.topMargin=gap;
            out.addView(row,lp);
        }
        return out;
    }

    static void line(LinearLayout box,Theme t,String text,boolean emphasis) {
        Context c=box.getContext();
        TextView v=emphasis ? Ui.strong(c,text,Theme.T_BODY,t.textPrimary) : Ui.text(c,text,Theme.T_BODY,t.textSecondary);
        v.setLineSpacing(Ui.dp(c,2),1f);
        v.setPadding(0,Ui.dp(c,Theme.S1),0,Ui.dp(c,Theme.S1));
        box.addView(v,Ui.llp(MATCH_PARENT,WRAP_CONTENT));
    }

    static String reason(OnlineSegment s) {
        if (!"closed".equals(s.status)) return s.active ? "尚无结束记录" : "终点待核对";
        if ("native.lifecycle".equals(s.endSource)) return "QQ 原生下线通知";
        if ("local.ticket_rule".equals(s.endSource)) return "本地保护停止";
        return "已结束，来源待核对";
    }

    static String breakdown(Report r) {
        int nativeEnds=0,local=0,other=0,open=0;
        for (OnlineSegment s:r.segments) {
            if (!"closed".equals(s.status)) open++;
            else if ("native.lifecycle".equals(s.endSource)) nativeEnds++;
            else if ("local.ticket_rule".equals(s.endSource)) local++;
            else other++;
        }
        return "原生通知 " + nativeEnds + "　 本地保护 " + local + (other>0 ? "　 来源待核 " + other : "")
                + (open>0 ? "\n另有 " + open + " 段未确认终点" : "") + (r.summary.partial ? "\n档案不完整，仅统计已载入的段" : "");
    }

    private static String elapsed(long ms) {
        return String.format(Locale.CHINA,"%d:%02d:%02d",ms/3600000,ms/60000%60,ms/1000%60);
    }

    static String quick(OnlineSegment s) {
        if (s.quickAt<=0) return "未见明确关联的快登结果";
        String state;
        switch(s.quickStage) {
            case "rejected": state="未通过"; break;
            case "accepted": state="已受理，待验身"; break;
            case "not_submitted": state="未提交"; break;
            case "submitted": state="已提交，结果待核"; break;
            case "verification": state="需要验证"; break;
            case "reading_list": state="读取列表"; break;
            case "waiting_channel": state="等待通道"; break;
            case "channel_timeout": state="通道超时"; break;
            case "cancelled": state="已取消"; break;
            case "authenticated": state="身份已确认"; break;
            case "identity_rejected": state="身份未通过"; break;
            case "exception": state="调用异常"; break;
            default: state="结果待核";
        }
        return "后续快登"+state+(s.quickCode.isEmpty()?"":" · "+s.quickCode)+(s.nativeMs<0?"":" · "+s.nativeMs+" ms");
    }

    static void latest(LinearLayout box, Theme t, Report r) {
        if (r==null) {line(box,t,"正在读取登录记录…",false);return;}
        if (r.segments.isEmpty()) {line(box,t,r.summary.partial?"档案不完整，无法核对登录记录":"所选范围内没有登录起点",false);return;}
        OnlineSegment s=r.segments.get(0);
        line(box,t,"最近一段 QQ 登录",false);
        box.addView(Ui.strong(box.getContext(),reason(s),Theme.T_CARD,t.textPrimary));
        line(box,t,fmtTime(s.startAt)+(s.endAt>0?" 至 "+fmtTime(s.endAt):"")
                +(s.mainDurationMs>0?"\n记录跨度  "+elapsed(s.mainDurationMs):""),false);
        if(s.firstTicketErrorAt>0)line(box,t,"首次票据错误  "+fmtTime(s.firstTicketErrorAt),false);
        if(s.quickAt>0)line(box,t,quick(s),true);
        if(s.sampleGaps>0 || (s.active && (s.sampleCount==0 || r.generatedAt-s.lastObservedAt>120000L)))
            line(box,t,"采样存在缺口，不能据此确认持续在线",true);
    }

    private static String flag(String v) {
        switch(v) {
            case "enabled":return "列表标记允许尝试";
            case "disabled":return "列表标记不可用";
            case "absent":return "缺少标记";
            case "non_boolean": case "mixed":return "标记格式异常或不一致";
            case "unknown":return "资格未确认";
            case "unread":return "未读取资格";
            default:return "无记录";
        }
    }
    private static String seconds(long ms) { return ms<0 ? "未知" : String.format(Locale.CHINA,"%.3f 秒",ms/1000.0); }
    static void details(LinearLayout box,Theme t,OnlineSegment s) {
        line(box,t,"收发与终止",true);
        line(box,t,"末次入站  "+fmtTime(s.lastInboundAt)+"\n末次发送成功  "+fmtTime(s.lastOutboundOkAt)+"\n未获回执记录  "+(s.missingReceipts<0?"未知":s.missingReceipts)+"（不等于发送失败）",false);
        if(s.errors03>=0 && s.errors04>=0)line(box,t,"票据错误（不含收尾）\n-10003 × "+s.errors03+"   -10004 × "+s.errors04,false);
        if (s.consecutive>=0)line(box,t,"触发保护的连续错误  "+s.consecutive+" 次\n持续  "+seconds(s.heldMs)+"，阈值 "+seconds(s.holdLimit)
                +"\n入站静默  "+seconds(s.silentMs)+"，阈值 "+seconds(s.silenceLimit),false);
        line(box,t,"快登资格与最近一次关联操作",true);
        String[] titles={"登录后","首个票据错误","结束处理","退出前","快登前","快登后"};
        for(int i=0;i<titles.length;i++)line(box,t,"T"+i+"   "+titles[i]+"　"+flag(s.points[i]),false);
        line(box,t,(s.quickAt>0 ? fmtTime(s.quickAt)+"\n":"")+quick(s),true);
        line(box,t,"列表标记不证明凭据有效。未读取和无记录都不代表快登失效。",false);
    }
}
