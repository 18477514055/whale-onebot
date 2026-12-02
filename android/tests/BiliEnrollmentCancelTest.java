package com.whaleonebot;

import java.lang.reflect.*;
import java.util.Map;

/** Drive the production cancellation decision without creating children, accounts or network traffic. */
public class BiliEnrollmentCancelTest {
    @SuppressWarnings("unchecked") public static void main(String[] args) throws Exception {
        Class<?> owner=BiliProtocolControl.class, run=Class.forName(owner.getName()+"$Run");
        Constructor<?> ctor=run.getDeclaredConstructor(boolean.class);ctor.setAccessible(true);
        Field slot=owner.getDeclaredField("runs"), state=run.getDeclaredField("state"), enroll=run.getDeclaredField("enrollment");
        for(Field f:new Field[]{slot,state,enroll})f.setAccessible(true);
        Map<String,Object> runs=(Map<String,Object>)slot.get(null);
        Method cancel=owner.getDeclaredMethod("cancelEnrollment",String.class,run);cancel.setAccessible(true);
        String key="test:slot"; Object original=ctor.newInstance(true), successor=ctor.newInstance(false);enroll.setBoolean(original,true);
        for(String s:new String[]{"starting","awaiting_confirmation","enrolled","expired"}){
            runs.put(key,original);state.set(original,s);cancel.invoke(null,key,original);
            String expected=s.equals("starting")||s.equals("awaiting_confirmation")?"stopped":s;
            if(!expected.equals(state.get(original)))throw new AssertionError(s);
        }
        state.set(original,"starting");runs.put(key,successor);state.set(successor,"verified");cancel.invoke(null,key,original);
        if(!"starting".equals(state.get(original))||!"verified".equals(state.get(successor)))throw new AssertionError("stale cancel");
        System.out.println("PASS: own pending enrollment cancelled; completed, expired and replacement protocol preserved");
    }
}
