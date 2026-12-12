package com.gobana.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.security.MessageDigest;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

/**
 * The app updates itself (the rules are in core/src/appupdate.ts): download an APK to the app's own folder and hash it,
 * then hand it to Android's PackageInstaller. With USER_ACTION_NOT_REQUIRED (Android 12+) an update installs with no
 * prompt once Gobana installed the current version itself; otherwise Android's prompt waits for the person. Android
 * only accepts an APK signed with the same key as the installed app.
 */
@CapacitorPlugin(name = "AppUpdate")
public class AppUpdatePlugin extends Plugin {
    static final String ACTION_STATUS = "com.gobana.app.UPDATE_STATUS";
    static final String PREFS = "gobana-update";
    private static final String CHANNEL = "updates";
    /** The plugin while the page is running (install results go to it). */
    static AppUpdatePlugin live;
    /** Android's install prompt waiting for the person, from the last session that needed them. */
    static Intent confirm;

    private final OkHttpClient http = new OkHttpClient.Builder().connectTimeout(20, TimeUnit.SECONDS).readTimeout(60, TimeUnit.SECONDS).build();
    private final ExecutorService pool = Executors.newSingleThreadExecutor();

    @Override
    public void load() { live = this; }

    private File dir() { File d = new File(getContext().getFilesDir(), "updates"); d.mkdirs(); return d; }

    private static String hex(byte[] b) {
        StringBuilder s = new StringBuilder();
        for (byte x : b) s.append(String.format("%02x", x));
        return s.toString();
    }

    private static String sha256(File f) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        try (InputStream in = new FileInputStream(f)) {
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) md.update(buf, 0, n);
        }
        return hex(md.digest());
    }

    @PluginMethod
    public void info(PluginCall call) {
        Context c = getContext();
        try {
            PackageInfo pi = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
            JSObject r = new JSObject();
            r.put("versionName", pi.versionName);
            r.put("versionCode", Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode);
            r.put("canInstall", Build.VERSION.SDK_INT < 26 || c.getPackageManager().canRequestPackageInstalls());
            call.resolve(r);
        } catch (Exception e) {
            call.reject(e.getMessage());
        }
    }

    /** Download url to updates/<name> (an earlier copy with the expected hash is kept), reporting "progress" events. */
    @PluginMethod
    public void download(final PluginCall call) {
        final String url = call.getString("url", "");
        final String want = call.getString("sha256", "").toLowerCase();
        final String name = call.getString("name", "Gobana.apk").replaceAll("[^A-Za-z0-9._-]", "_");
        if (!url.startsWith("https://")) { call.reject("not an https address"); return; }
        pool.execute(() -> {
            File f = new File(dir(), name);
            try {
                if (f.exists() && sha256(f).equals(want)) { done(call, f, want); return; }
                File[] old = dir().listFiles();
                if (old != null) for (File o : old) o.delete();
                File part = new File(dir(), name + ".part");
                MessageDigest md = MessageDigest.getInstance("SHA-256");
                try (Response r = http.newCall(new Request.Builder().url(url).header("User-Agent", "Gobana").build()).execute()) {
                    if (!r.isSuccessful() || r.body() == null) throw new IOException("HTTP " + r.code());
                    long total = r.body().contentLength(), got = 0;
                    int last = -1;
                    try (InputStream in = r.body().byteStream(); OutputStream out = new FileOutputStream(part)) {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = in.read(buf)) > 0) {
                            out.write(buf, 0, n);
                            md.update(buf, 0, n);
                            got += n;
                            int pct = total > 0 ? (int) (got * 100 / total) : -1;
                            if (pct != last && pct >= 0) {
                                last = pct;
                                JSObject p = new JSObject();
                                p.put("pct", pct);
                                notifyListeners("progress", p);
                            }
                        }
                    }
                }
                if (!part.renameTo(f)) throw new IOException("couldn't keep the file");
                done(call, f, hex(md.digest()));
            } catch (Exception e) {
                call.reject(e.getClass().getSimpleName() + ": " + e.getMessage());
            }
        });
    }

    private static void done(PluginCall call, File f, String sha) {
        JSObject r = new JSObject();
        r.put("path", f.getAbsolutePath());
        r.put("sha256", sha);
        call.resolve(r);
    }

    /** Install the APK at path. The outcome arrives as a "result" event (UpdateReceiver), unless Gobana is replaced first. */
    @PluginMethod
    public void install(final PluginCall call) {
        final Context c = getContext();
        final File f = new File(call.getString("path", ""));
        if (!f.getAbsolutePath().startsWith(dir().getAbsolutePath()) || !f.isFile()) { call.reject("the download is gone"); return; }
        // shown by UpdateReceiver once the new version is in (the app isn't running then)
        c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                .putString("doneTitle", call.getString("doneTitle", "Gobana updated"))
                .putString("doneText", call.getString("doneText", "")).apply();
        pool.execute(() -> {
            PackageInstaller pi = c.getPackageManager().getPackageInstaller();
            int id = -1;
            try {
                for (PackageInstaller.SessionInfo s : pi.getMySessions()) try { pi.abandonSession(s.getSessionId()); } catch (Exception ignored) { }
                PackageInstaller.SessionParams p = new PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL);
                p.setAppPackageName(c.getPackageName());
                p.setSize(f.length());
                if (Build.VERSION.SDK_INT >= 31) p.setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED);
                id = pi.createSession(p);
                try (PackageInstaller.Session s = pi.openSession(id)) {
                    try (InputStream in = new FileInputStream(f); OutputStream out = s.openWrite("base.apk", 0, f.length())) {
                        byte[] buf = new byte[65536];
                        int n;
                        while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                        s.fsync(out);
                    }
                    Intent i = new Intent(c, UpdateReceiver.class).setAction(ACTION_STATUS);
                    int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
                    s.commit(PendingIntent.getBroadcast(c, id, i, flags).getIntentSender());
                }
                call.resolve();
            } catch (Exception e) {
                if (id >= 0) try { pi.abandonSession(id); } catch (Exception ignored) { }
                call.reject(e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
            }
        });
    }

    /** From UpdateReceiver: PackageInstaller's answer. */
    static void result(Intent i) {
        int status = i.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE);
        JSObject r = new JSObject();
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            @SuppressWarnings("deprecation") Intent ask = i.getParcelableExtra(Intent.EXTRA_INTENT);
            confirm = ask;
            r.put("status", "needs_user");
        } else if (status == PackageInstaller.STATUS_SUCCESS) {
            r.put("status", "success");
        } else {
            r.put("status", "failed");
            r.put("code", status);
            r.put("message", i.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE));
        }
        if (live != null) live.notifyListeners("result", r, true);
    }

    /** Show Android's install prompt (the person asked for it). */
    @PluginMethod
    public void prompt(PluginCall call) {
        JSObject r = new JSObject();
        Intent ask = confirm;
        if (ask == null || getActivity() == null) { r.put("shown", false); call.resolve(r); return; }
        try {
            getActivity().startActivity(ask);
            r.put("shown", true);
        } catch (Exception e) {
            confirm = null;
            r.put("shown", false);
        }
        call.resolve(r);
    }

    /** "Gobana update ready: tap to install": the tap opens Android's prompt (or Gobana, when there's none any more). */
    @PluginMethod
    public void notifyReady(PluginCall call) {
        Context c = getContext();
        if (Build.VERSION.SDK_INT >= 33 && androidx.core.content.ContextCompat.checkSelfPermission(c, android.Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) { call.reject("notifications are off for Gobana", "NO_PERMISSION"); return; }
        Intent open = confirm != null ? confirm : c.getPackageManager().getLaunchIntentForPackage(c.getPackageName());
        post(c, 1, call.getString("title", ""), call.getString("text", ""), open);
        call.resolve();
    }

    static void post(Context c, int id, String title, String text, Intent open) {
        NotificationManager nm = (NotificationManager) c.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) return;
        if (Build.VERSION.SDK_INT >= 26 && nm.getNotificationChannel(CHANNEL) == null)
            nm.createNotificationChannel(new NotificationChannel(CHANNEL, "Updates", NotificationManager.IMPORTANCE_DEFAULT));
        Notification.Builder b = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(c, CHANNEL) : new Notification.Builder(c);
        b.setSmallIcon(c.getApplicationInfo().icon).setContentTitle(title).setContentText(text).setAutoCancel(true);
        if (open != null) {
            open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            b.setContentIntent(PendingIntent.getActivity(c, id, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        }
        try { nm.notify("update", id, b.build()); } catch (SecurityException ignored) { /* notifications are off */ }
    }

    /** Android's "Install unknown apps" switch for Gobana. */
    @PluginMethod
    public void allowInstalls(PluginCall call) {
        if (Build.VERSION.SDK_INT < 26) { call.resolve(); return; }
        Intent i = new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + getContext().getPackageName()));
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try { getContext().startActivity(i); call.resolve(); } catch (Exception e) { call.reject(e.getMessage()); }
    }

    @PluginMethod
    public void discard(PluginCall call) {
        File[] old = dir().listFiles();
        if (old != null) for (File o : old) o.delete();
        call.resolve();
    }
}
