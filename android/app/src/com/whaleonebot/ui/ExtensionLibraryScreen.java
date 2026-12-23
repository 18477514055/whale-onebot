package com.whaleonebot.ui;

import android.widget.LinearLayout;
import android.widget.TextView;
import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/** Device-level catalog. A bot is deliberately not selected or started here. */
final class ExtensionLibraryScreen extends Screen {
    private static final String[] KINDS = {"plugins", "mcp", "skills"};
    private static final String[] LABELS = {"插件", "MCP", "技能中心"};
    private static final String[] HINTS = {
            "管理插件来源和版本，账号与会话权限留在机器人中。",
            "配置可复用的服务地址与限额，不共享认证信息。",
            "整理技能包和说明，使用哪些工具由各机器人决定。"};
    private final TextView[] counts = new TextView[KINDS.length];
    private int generation;

    ExtensionLibraryScreen(AppShell shell) { super(shell); }

    @Override void build() {
        LinearLayout col = Ui.column(activity);
        int pad = dp(Theme.S4);
        col.setPadding(pad,dp(Theme.S3 + 4),pad,pad);
        root.addView(DashKit.scroll(activity,col));
        col.addView(header("全局扩展库"),Ui.llp(MATCH_PARENT,WRAP_CONTENT));
        TextView summary = Ui.text(activity,"在这里配置一次，再到「机器人 → 设置」选用。加入库不会自动启用，也不会修改已有机器人。",Theme.T_BODY,t.textSecondary);
        summary.setLineSpacing(dp(3),1f);
        summary.setPadding(0,dp(Theme.S3),0,0);
        col.addView(summary);
        LinearLayout list = Ui.addCard(col,activity,t,Theme.S3);
        for (int i=0; i<KINDS.length; i++) {
            final int index=i;
            if(i!=0) list.addView(Ui.divider(activity,t));
            LinearLayout row=Ui.row(activity);
            row.setMinimumHeight(dp(Theme.TOUCH));
            row.setPadding(0,dp(Theme.S3),0,dp(Theme.S3));
            LinearLayout text=Ui.column(activity);
            text.addView(Ui.strong(activity,LABELS[i],Theme.T_CARD,t.textPrimary));
            TextView hint=Ui.text(activity,HINTS[i],Theme.T_CAP,t.textSecondary);
            hint.setPadding(0,dp(4),dp(Theme.S2),0);
            text.addView(hint);
            row.addView(text,new LinearLayout.LayoutParams(0,WRAP_CONTENT,1f));
            counts[i]=Ui.text(activity,"读取中",Theme.T_CAP,t.textSecondary);
            row.addView(counts[i]);
            row.addView(new IconView(activity,IconView.CHEV_R,t.textTertiary),Ui.llp(dp(20),dp(20)));
            row.setFocusable(true);
            row.setOnClickListener(v->shell.pushExtensionLibrary(KINDS[index]));
            Ui.press(row,0.985f);
            list.addView(row,Ui.llp(MATCH_PARENT,WRAP_CONTENT));
        }
        TextView pick=Ui.button(activity,t,"前往机器人列表",false);
        pick.setOnClickListener(v->shell.pushBotList());
        LinearLayout.LayoutParams lp=Ui.llp(MATCH_PARENT,WRAP_CONTENT);
        lp.topMargin=dp(Theme.S3);
        col.addView(pick,lp);
    }

    @Override void onAttach() {
        int ticket=++generation;
        new Thread(()->{
            String[] labels=new String[KINDS.length];
            for (int i=0;i<KINDS.length;i++) {
                try {
                    int count=ExtensionLibrary.list(activity,KINDS[i]).size();
                    labels[i]=count==0?"去添加":count+" 项";
                } catch(Exception error) { labels[i]="读取失败"; }
            }
            activity.runOnUiThread(()->{
                if(ticket!=generation || !shell.isCurrent(this) || RemoteBridge.isRemote() || BotRegistry.isRemoteMode())return;
                for(int i=0;i<KINDS.length;i++)counts[i].setText(labels[i]);
            });
        },"extension-library-summary").start();
    }
}
