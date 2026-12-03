package com.connorgo.app;

import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.view.Window;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    /** The page's background (--bg in index.html), shown behind the status and navigation bars. */
    private static final int BAR_BACKGROUND = Color.parseColor("#15181d");

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(ConnorNetPlugin.class);
        super.onCreate(savedInstanceState);
        keepClearOfSystemBars();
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
