package io.github.hdixon67.cgmhub;

import android.content.res.Configuration;
import android.graphics.Color;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(HealthConnectPlugin.class);
        registerPlugin(BarcodeScanPlugin.class);
        registerPlugin(WidgetPlugin.class);
        registerPlugin(TimerPlugin.class);
        registerPlugin(PrintPlugin.class);
        registerPlugin(CalendarPlugin.class);
        super.onCreate(savedInstanceState);
        keepContentClearOfSystemBars();
    }

    /**
     * Android 15+ draws apps edge to edge, so the page slid under the clock / battery bar.
     * Give the web page margins equal to the status bar, navigation bar, notch and keyboard,
     * and colour the bars to match the app (dark or light, following the phone).
     * Capacitor's own SystemBars inset handling is turned off in capacitor.config.json:
     * it also padded the screen by the keyboard height, so the keyboard space was counted twice.
     * The keyboard is deliberately NOT added to the margin here either: Chromium's web view already
     * shrinks the page by the keyboard height itself. Adding it here as well took it off twice, which
     * squeezed the whole app into a thin strip at the top (tab bar included) whenever a text box was tapped.
     */
    private void keepContentClearOfSystemBars() {
        boolean dark = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        getWindow().getDecorView().setBackgroundColor(Color.parseColor(dark ? "#121211" : "#f3f2ee"));
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        bars.setAppearanceLightStatusBars(!dark);
        bars.setAppearanceLightNavigationBars(!dark);

        View web = getBridge().getWebView();
        ViewCompat.setOnApplyWindowInsetsListener(web, (v, insets) -> {
            Insets sys = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
            ViewGroup.LayoutParams lp = v.getLayoutParams();
            if (lp instanceof ViewGroup.MarginLayoutParams) {
                ViewGroup.MarginLayoutParams m = (ViewGroup.MarginLayoutParams) lp;
                m.topMargin = sys.top;
                m.leftMargin = sys.left;
                m.rightMargin = sys.right;
                m.bottomMargin = sys.bottom; // not the keyboard: the web view already shrinks its page for it (see comment above)
                v.setLayoutParams(m);
            }
            return WindowInsetsCompat.CONSUMED;
        });
        ViewCompat.requestApplyInsets(web);
    }
}
