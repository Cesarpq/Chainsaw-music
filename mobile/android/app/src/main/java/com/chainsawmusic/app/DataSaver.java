package com.chainsawmusic.app;

import android.content.Context;
import android.net.ConnectivityManager;

/**
 * "Ahorrar datos móviles": on a metered connection (mobile data, a phone's hotspot)
 * online songs are streamed in a lighter format (about 70 kbps instead of about
 * 160 kbps). Downloads keep the best quality. The page turns it on or off (setDataSaver).
 */
final class DataSaver {
    static volatile boolean enabled = true;

    private DataSaver() {}

    static boolean lowQuality(Context context) {
        if (!enabled) return false;
        try {
            ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            return cm != null && cm.isActiveNetworkMetered();
        } catch (RuntimeException e) {
            return false;
        }
    }
}
