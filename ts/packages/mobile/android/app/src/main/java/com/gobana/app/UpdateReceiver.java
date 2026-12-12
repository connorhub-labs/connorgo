package com.gobana.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;

/**
 * PackageInstaller's answers for an update Gobana started (AppUpdatePlugin.install), and, once the new version is in,
 * a notification saying so (Android doesn't reopen an app it just replaced).
 */
public class UpdateReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent i) {
        if (Intent.ACTION_MY_PACKAGE_REPLACED.equals(i.getAction())) {
            SharedPreferences p = c.getSharedPreferences(AppUpdatePlugin.PREFS, Context.MODE_PRIVATE);
            String title = p.getString("doneTitle", null);
            if (title == null) return;                       // installed by hand: nothing to say
            String text = p.getString("doneText", "");
            p.edit().clear().apply();
            AppUpdatePlugin.post(c, 2, title, text,c.getPackageManager().getLaunchIntentForPackage(c.getPackageName()));
            return;
        }
        if (AppUpdatePlugin.ACTION_STATUS.equals(i.getAction())) AppUpdatePlugin.result(i);
    }
}
