package com.gobana.app;

import android.graphics.Color;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.Window;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebView;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

public class MainActivity extends BridgeActivity {
    /** The page's background (--bg in index.html), shown behind the status and navigation bars. */
    private static final int BAR_BACKGROUND = Color.parseColor("#15181d");

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ConnorNetPlugin.class);
        registerPlugin(AppUpdatePlugin.class);
        super.onCreate(savedInstanceState);
        keepClearOfSystemBars();
        recoverFromRendererCrash();
    }

    /**
     * Capacitor tells the page about resume / pause by running window.Capacitor.triggerEvent(...) in the WebView. Right
     * after launch (or a page restart) that can run before the page's Capacitor bridge is there, which throws
     * "Cannot read properties of undefined (reading 'triggerEvent')" (seen once in the CI smoke test). A no-op
     * stand-in, queued just before Capacitor's own call, only where nothing is there yet: the real bridge replaces it.
     */
    private static final String TRIGGER_GUARD =
        "(function(){var w=window;w.Capacitor=w.Capacitor||{};if(typeof w.Capacitor.triggerEvent!=='function')w.Capacitor.triggerEvent=function(){};})();";

    private void guardTriggerEvent() {
        try { if (bridge != null && bridge.getWebView() != null) bridge.getWebView().evaluateJavascript(TRIGGER_GUARD, null); }
        catch (RuntimeException e) { /* no WebView yet: nothing will be evaluated in it either */ }
    }

    @Override
    public void onResume() { guardTriggerEvent(); super.onResume(); }

    @Override
    public void onPause() { guardTriggerEvent(); super.onPause(); }

    /** When the last recovery was (one per activity process), so a renderer that dies straight away again isn't restarted in a tight loop. */
    private static long lastRecovery = 0;

    /**
     * The WebView's renderer can die (out of memory, a Chromium crash). Unhandled, Android then kills the whole app
     * ("Render process's crash wasn't handled by all associated webviews"). Instead, say it's handled and start the
     * activity again: that destroys the dead WebView (Capacitor does on detach) and loads the page, and with it the
     * Gobana core, in a fresh one. The core reconnects to the servers and reopens games on its own.
     */
    private void recoverFromRendererCrash() {
        if (bridge == null) return;
        bridge.addWebViewListener(new WebViewListener() {
            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                boolean crashed = detail != null && detail.didCrash();
                android.util.Log.w("Gobana", "WebView renderer gone (" + (crashed ? "crashed" : "killed for memory") + "), starting the page again");
                long now = android.os.SystemClock.elapsedRealtime();
                long wait = now - lastRecovery < 10000 ? 3000 : 0;      // died again right away: give it a moment
                lastRecovery = now + wait;
                new Handler(Looper.getMainLooper()).postDelayed(() -> { if (!isFinishing()) recreate(); }, wait);
                return true;
            }
        });
    }

    /**
     * Keep the page out from under the status bar, the navigation bar, a camera cutout and the keyboard.
     *
     * Android 15+ draws every app targeting SDK 35 edge to edge, and the WebView doesn't reliably report those areas
     * to the page as env(safe-area-inset-*), so the header ended up on the clock and the game's buttons behind the
     * navigation bar. Instead the view holding the WebView is padded by the bars (and by the keyboard when it's up,
     * since edge to edge the window no longer shrinks for it) on every Android version alike, and the insets are
     * consumed so the page sees none and doesn't pad a second time. iPhone/iPad still use env() in the page.
     */
    private void keepClearOfSystemBars() {
        Window window = getWindow();
        WindowCompat.setDecorFitsSystemWindows(window, false);
        // the page is always dark: light status and navigation bar icons
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, window.getDecorView());
        bars.setAppearanceLightStatusBars(false);
        bars.setAppearanceLightNavigationBars(false);

        View content = findViewById(android.R.id.content);
        content.setBackgroundColor(BAR_BACKGROUND);
        ViewCompat.setOnApplyWindowInsetsListener(content, (v, insets) -> {
            Insets sys = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            Insets ime = insets.getInsets(WindowInsetsCompat.Type.ime());
            v.setPadding(sys.left, sys.top, sys.right, Math.max(sys.bottom, ime.bottom));
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(content);
    }
}
