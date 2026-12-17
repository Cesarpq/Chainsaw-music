package com.chainsawmusic.app;

import android.content.Context;
import android.content.pm.PackageInfo;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * "Versión de la app" on Android: reads the latest published release of the project on
 * GitHub (the same releases the Windows app updates from) and says whether it is newer
 * than the installed app, with the link to its APK. Android installs it: the app only
 * opens the download (see ChainsawPlugin.openAppUpdate).
 */
final class AppUpdates {
    static final String RELEASES_API = "https://api.github.com/repos/Cesarpq/Chainsaw-music/releases/latest";
    /** Only downloads from the project's own releases are opened. */
    static final String DOWNLOAD_PREFIX = "https://github.com/Cesarpq/Chainsaw-music/releases/";

    private AppUpdates() {}

    static String installedVersion(Context context) {
        try {
            PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), 0);
            return info.versionName == null ? "0" : info.versionName;
        } catch (Exception e) {
            return "0";
        }
    }

    /** { version, url, newer } of the latest release. Network: never on the main thread. */
    static JSONObject latest(Context context) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(RELEASES_API).openConnection();
        try {
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(20000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("Accept", "application/vnd.github+json");
            conn.setRequestProperty("User-Agent", "ChainsawMusic-Android");
            int status = conn.getResponseCode();
            if (status == 404) return new JSONObject().put("none", true);
            if (status != 200) throw new IOException("GitHub respondió " + status);
            JSONObject release = new JSONObject(read(conn.getInputStream()));
            String version = release.optString("tag_name", "").replaceFirst("^[vV]", "");
            String url = release.optString("html_url", "");
            JSONArray assets = release.optJSONArray("assets");
            for (int i = 0; assets != null && i < assets.length(); i++) {
                JSONObject asset = assets.optJSONObject(i);
                if (asset != null && asset.optString("name", "").toLowerCase().endsWith(".apk")) {
                    url = asset.optString("browser_download_url", url);
                    break;
                }
            }
            if (!url.startsWith(DOWNLOAD_PREFIX)) url = DOWNLOAD_PREFIX + "latest";
            String current = installedVersion(context);
            return new JSONObject()
                .put("version", version)
                .put("url", url)
                .put("current", current)
                .put("newer", compare(version, current) > 0);
        } finally {
            conn.disconnect();
        }
    }

    /** Compares "1.2.10" with "1.2.9" number by number. */
    static int compare(String a, String b) {
        String[] x = a.split("[.\\-+]");
        String[] y = b.split("[.\\-+]");
        for (int i = 0; i < Math.max(x.length, y.length); i++) {
            int p = i < x.length ? number(x[i]) : 0;
            int q = i < y.length ? number(y[i]) : 0;
            if (p != q) return Integer.compare(p, q);
        }
        return 0;
    }

    private static int number(String s) {
        try {
            return Integer.parseInt(s.replaceAll("\\D.*$", ""));
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    private static String read(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        long total = 0;
        while ((n = in.read(buf)) > 0) {
            total += n;
            if (total > 2 * 1024 * 1024) throw new IOException("Respuesta demasiado grande");
            out.write(buf, 0, n);
        }
        return new String(out.toByteArray(), StandardCharsets.UTF_8);
    }
}
