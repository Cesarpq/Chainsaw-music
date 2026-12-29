package com.chainsawmusic.app;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Context;
import android.content.UriPermission;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.util.Log;
import android.webkit.MimeTypeMap;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import androidx.annotation.Nullable;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The Android counterpart of the desktop app's chainsaw-media:// protocol, under the page's
 * own origin (https://localhost/_chainsaw/...):
 *  - /_chainsaw/local?p=   audio from the downloads folder or from music folders the user picked
 *  - /_chainsaw/cover?u=   cover images, from the disk cache when available
 * Cover images the page loads straight from YouTube's image servers go through the
 * same cache, so covers keep showing without internet.
 */
public class ChainsawWebViewClient extends BridgeWebViewClient {

    static final String USER_AGENT =
        "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36";
    static final Pattern COVER_HOST = Pattern.compile("(^|\\.)(ytimg\\.com|googleusercontent\\.com|ggpht\\.com)$", Pattern.CASE_INSENSITIVE);
    private static final Pattern RANGE = Pattern.compile("^bytes=(\\d*)-(\\d*)$");
    private static final long COVER_MAX_BYTES = 5L * 1024 * 1024;
    static final long COVER_CACHE_MAX_BYTES = 300L * 1024 * 1024;

    private static final Map<String, String> MEDIA_TYPES = new HashMap<>();
    static {
        MEDIA_TYPES.put("mp3", "audio/mpeg");
        MEDIA_TYPES.put("flac", "audio/flac");
        MEDIA_TYPES.put("wav", "audio/wav");
        MEDIA_TYPES.put("m4a", "audio/mp4");
        MEDIA_TYPES.put("mp4", "audio/mp4");
        MEDIA_TYPES.put("ogg", "audio/ogg");
        MEDIA_TYPES.put("aac", "audio/aac");
        MEDIA_TYPES.put("opus", "audio/ogg");
        MEDIA_TYPES.put("webm", "audio/webm");
        MEDIA_TYPES.put("jpg", "image/jpeg");
        MEDIA_TYPES.put("jpeg", "image/jpeg");
        MEDIA_TYPES.put("png", "image/png");
        MEDIA_TYPES.put("webp", "image/webp");
        MEDIA_TYPES.put("gif", "image/gif");
    }

    private final Context context;
    private final Bridge bridge;
    private static final long CRASH_WINDOW_MS = 60000;
    private static final int MAX_CRASHES = 3;
    private static long firstCrashAt;
    private static int crashes;

    /**
     * The page's process ended: Android closed it to free memory (usual with the app in the
     * background for long) or it crashed. Not handling it closes the whole app, music
     * included. The activity is created again with a new page, which picks up the song the
     * service is playing. If it keeps failing, the app is allowed to close.
     */
    @Override
    public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
        long now = SystemClock.elapsedRealtime();
        if (crashes == 0 || now - firstCrashAt > CRASH_WINDOW_MS) {
            firstCrashAt = now;
            crashes = 0;
        }
        Log.w("Chainsaw", "Page process gone, crashed: " + detail.didCrash());
        Activity activity = bridge.getActivity();
        if (++crashes > MAX_CRASHES || activity == null || activity.isFinishing()) return false;
        new Handler(Looper.getMainLooper()).post(activity::recreate);
        return true;
    }

    public ChainsawWebViewClient(Bridge bridge) {
        super(bridge);
        this.bridge = bridge;
        this.context = bridge.getContext().getApplicationContext();
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        Uri url = request.getUrl();
        String host = url.getHost() == null ? "" : url.getHost();
        String path = url.getPath() == null ? "" : url.getPath();
        try {
            if ("localhost".equals(host)) {
                // Capacitor's own file routes would let the page read any app file: not used
                if (path.startsWith("/_capacitor_file_") || path.startsWith("/_capacitor_content_")) {
                    return text(403, "Forbidden");
                }
                if (path.equals("/_chainsaw/local")) return serveLocal(url.getQueryParameter("p"), request);
                if (path.equals("/_chainsaw/cover")) return serveCover(url.getQueryParameter("u"));
                if (path.equals("/_chainsaw/local-cover")) return serveLocalCover(url.getQueryParameter("p"));
            } else if ("https".equals(url.getScheme()) && COVER_HOST.matcher(host).find() && isImageRequest(request)) {
                return serveCover(url.toString());
            }
        } catch (Exception e) {
            return text(500, "Error");
        }
        return super.shouldInterceptRequest(view, request);
    }

    private static boolean isImageRequest(WebResourceRequest request) {
        String accept = request.getRequestHeaders().get("Accept");
        return "GET".equalsIgnoreCase(request.getMethod()) && accept != null && accept.startsWith("image/");
    }

    // ── Local audio ────────────────────────────────────────────────
    private WebResourceResponse serveLocal(String target, WebResourceRequest request) throws IOException {
        if (target == null || target.isEmpty()) return text(400, "Bad request");
        if (target.startsWith("content://")) {
            Uri uri = Uri.parse(target);
            if (!isInsidePickedFolder(context, uri)) return text(403, "Forbidden");
            ContentResolver resolver = context.getContentResolver();
            String mime = resolver.getType(uri);
            if (mime == null || !(mime.startsWith("audio/") || mime.equals("application/ogg"))) return text(403, "Forbidden");
            ParcelFileDescriptor pfd = resolver.openFileDescriptor(uri, "r");
            if (pfd == null) return text(404, "Not found");
            long size = pfd.getStatSize();
            InputStream in = new ParcelFileDescriptor.AutoCloseInputStream(pfd);
            return rangeResponse(in, size, mime, request);
        }

        File file = new File(target).getCanonicalFile();
        String mime = MEDIA_TYPES.get(extension(file.getName()));
        if (mime == null || !isAppFile(context, file)) return text(403, "Forbidden");
        if (!file.isFile()) return text(404, "Not found");
        return rangeResponse(new FileInputStream(file), file.length(), mime, request);
    }

    /** Files the page may read: downloads and the app's playlist covers. */
    static boolean isAppFile(Context context, File file) throws IOException {
        String p = file.getCanonicalPath() + "";
        for (String dir : new String[] { "downloads", "covers" }) {
            String base = new File(context.getFilesDir(), dir).getCanonicalPath() + File.separator;
            if (p.startsWith(base)) return true;
        }
        return false;
    }

    /** Documents inside a folder the user picked (and the app still has access to). */
    static boolean isInsidePickedFolder(Context context, Uri uri) {
        String s = uri.toString();
        for (UriPermission perm : context.getContentResolver().getPersistedUriPermissions()) {
            if (!perm.isReadPermission()) continue;
            String tree = perm.getUri().toString();
            if (s.startsWith(tree + "/document/")) return true;
        }
        return false;
    }

    private WebResourceResponse rangeResponse(InputStream in, long size, String mime, WebResourceRequest request) throws IOException {
        Map<String, String> headers = baseHeaders();
        headers.put("Accept-Ranges", "bytes");
        String range = request.getRequestHeaders().get("Range");
        Matcher m = range == null ? null : RANGE.matcher(range.trim());
        if (m != null && m.matches() && size > 0) {
            long start = m.group(1).isEmpty() ? 0 : Long.parseLong(m.group(1));
            long end = m.group(2).isEmpty() ? size - 1 : Math.min(Long.parseLong(m.group(2)), size - 1);
            if (m.group(1).isEmpty() && !m.group(2).isEmpty()) {
                start = Math.max(size - Long.parseLong(m.group(2)), 0);
                end = size - 1;
            }
            if (start > end || start >= size) {
                in.close();
                headers.put("Content-Range", "bytes */" + size);
                return new WebResourceResponse(mime, null, 416, "Range Not Satisfiable", headers, new ByteArrayInputStream(new byte[0]));
            }
            skipFully(in, start);
            headers.put("Content-Range", "bytes " + start + "-" + end + "/" + size);
            headers.put("Content-Length", String.valueOf(end - start + 1));
            return new WebResourceResponse(mime, null, 206, "Partial Content", headers, new LimitedStream(in, end - start + 1));
        }
        headers.put("Content-Length", String.valueOf(size));
        return new WebResourceResponse(mime, null, 200, "OK", headers, in);
    }

    private static void skipFully(InputStream in, long n) throws IOException {
        while (n > 0) {
            long skipped = in.skip(n);
            if (skipped <= 0) {
                if (in.read() < 0) return;
                skipped = 1;
            }
            n -= skipped;
        }
    }

    // ── Cover cache ────────────────────────────────────────────────
    /**
     * Kept with the app's files, not in its cache folder, which Android may empty when
     * storage runs low: the covers of downloaded songs must stay for offline listening.
     * The size limit still applies (trimCoverCache). Covers from older versions move here.
     */
    /** The cover inside a downloaded file (shown when its web cover cannot load). */
    private WebResourceResponse serveLocalCover(String target) throws IOException {
        if (target == null || target.isEmpty() || target.startsWith("content://")) return text(400, "Bad request");
        File file = new File(target).getCanonicalFile();
        if (!isAppFile(context, file) || MEDIA_TYPES.get(extension(file.getName())) == null) return text(403, "Forbidden");
        if (!file.isFile()) return text(404, "Not found");
        android.media.MediaMetadataRetriever r = new android.media.MediaMetadataRetriever();
        try {
            r.setDataSource(file.getPath());
            byte[] picture = r.getEmbeddedPicture();
            return picture == null || imageType(picture) == null ? text(404, "No cover") : image(picture);
        } catch (RuntimeException e) {
            return text(404, "No cover");
        } finally {
            try { r.release(); } catch (Exception ignored) {}
        }
    }

    static File coverCacheDir(Context context) {
        File dir = new File(context.getFilesDir(), "cover-cache");
        File old = new File(context.getCacheDir(), "cover-cache");
        if (!dir.exists() && old.isDirectory() && !old.renameTo(dir)) dir.mkdirs();
        return dir;
    }

    /**
     * The same picture at any size: the app asks for covers at the size they are shown
     * (=w226, =w544, =w1080…), so without internet a cover saved at another size is used.
     * YouTube video thumbnails (hqdefault, mqdefault…) of one video count as one picture.
     */
    @Nullable
    static String coverBaseKey(String target) {
        Uri uri = Uri.parse(target);
        String host = uri.getHost() == null ? "" : uri.getHost();
        String path = uri.getPath() == null ? "" : uri.getPath();
        if (host.endsWith("ytimg.com")) {
            String[] parts = path.split("/");
            return parts.length >= 3 ? "ytimg:" + parts[2] : null;
        }
        // googleusercontent / ggpht: the size follows "=" (…/abc=w544-h544-l90-rj)
        int eq = path.indexOf('=');
        return "guc:" + (eq >= 0 ? path.substring(0, eq) : path);
    }

    /** The saved copy of a cover (at this size or any other), or null. */
    @Nullable
    static byte[] cachedCover(Context context, String target) {
        String key = coverBaseKey(target);
        File dir = coverCacheDir(context);
        File[] candidates = { new File(dir, sha1(target)), key == null ? null : new File(dir, sha1("base|" + key)) };
        for (File f : candidates) {
            if (f == null || !f.isFile()) continue;
            try (InputStream in = new FileInputStream(f)) {
                return readAll(in, COVER_MAX_BYTES);
            } catch (IOException ignored) {}
        }
        return null;
    }

    private File aliasFile(String target) {
        String key = coverBaseKey(target);
        return key == null ? null : new File(coverCacheDir(context), sha1("base|" + key));
    }

    /** Is there a connection that reaches the internet? Without one, covers fail at once. */
    private boolean online() {
        try {
            android.net.ConnectivityManager cm = (android.net.ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return true;
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.M) {
                android.net.NetworkCapabilities caps = cm.getNetworkCapabilities(cm.getActiveNetwork());
                return caps != null && caps.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    && caps.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_VALIDATED);
            }
            android.net.NetworkInfo info = cm.getActiveNetworkInfo();
            return info != null && info.isConnected();
        } catch (RuntimeException e) {
            return true;
        }
    }

    private WebResourceResponse cachedAlias(String target) {
        File alias = aliasFile(target);
        if (alias == null || !alias.isFile()) return text(504, "Sin conexión");
        try {
            byte[] cached = readAll(new FileInputStream(alias), COVER_MAX_BYTES);
            alias.setLastModified(System.currentTimeMillis());
            return image(cached);
        } catch (IOException e) {
            return text(504, "Sin conexión");
        }
    }

    private WebResourceResponse serveCover(String target) {
        if (target == null) return text(400, "Bad request");
        Uri uri = Uri.parse(target);
        if (!"https".equals(uri.getScheme()) || uri.getHost() == null || !COVER_HOST.matcher(uri.getHost()).find()) {
            return text(403, "Forbidden");
        }
        File file = new File(coverCacheDir(context), sha1(target));
        if (file.isFile()) {
            try {
                byte[] cached = readAll(new FileInputStream(file), COVER_MAX_BYTES);
                file.setLastModified(System.currentTimeMillis()); // recently used: kept when trimming
                // Covers saved before the size-free copies existed get theirs now
                File alias = aliasFile(target);
                if (alias != null && !alias.isFile()) writeAtomically(coverCacheDir(context), alias, cached);
                return image(cached);
            } catch (IOException e) {
                // Unreadable: download again
            }
        }
        if (!online()) return cachedAlias(target);
        try {
            byte[] data = downloadCover(target);
            if (data == null) return cachedAlias(target);
            if (imageType(data) != null) {
                File dir = coverCacheDir(context);
                dir.mkdirs();
                writeAtomically(dir, file, data);
                // Also kept under the picture's size-free name (see coverBaseKey)
                File alias = aliasFile(target);
                if (alias != null) writeAtomically(dir, alias, data);
            }
            return image(data);
        } catch (IOException e) {
            return cachedAlias(target);
        }
    }

    private static void writeAtomically(File dir, File target, byte[] data) throws IOException {
        File tmp = new File(dir, target.getName() + ".tmp");
        try (java.io.FileOutputStream out = new java.io.FileOutputStream(tmp)) {
            out.write(data);
        }
        if (!tmp.renameTo(target)) {
            target.delete();
            if (!tmp.renameTo(target)) tmp.delete();
        }
    }

    /**
     * Downloads a cover. Redirects are followed by hand, and only to another cover
     * server, so a cover link can never make the app request another host. Returns null
     * when the server answers with an error.
     */
    private static byte[] downloadCover(String target) throws IOException {
        String current = target;
        for (int hop = 0; hop < 4; hop++) {
            URL url = new URL(current);
            if (!"https".equals(url.getProtocol()) || !COVER_HOST.matcher(url.getHost()).find()) return null;
            HttpURLConnection conn = (HttpURLConnection) url.openConnection();
            try {
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(20000);
                conn.setRequestProperty("User-Agent", USER_AGENT);
                int status = conn.getResponseCode();
                if (status >= 300 && status < 400 && conn.getHeaderField("Location") != null) {
                    current = new URL(url, conn.getHeaderField("Location")).toString();
                    continue;
                }
                if (status != 200) return null;
                return readAll(conn.getInputStream(), COVER_MAX_BYTES);
            } finally {
                conn.disconnect();
            }
        }
        return null;
    }

    /** Keeps the cover cache under its limit, removing the covers unused for longest. */
    static void trimCoverCache(Context context) {
        File[] files = coverCacheDir(context).listFiles();
        if (files == null) return;
        long total = 0;
        for (File f : files) total += f.length();
        if (total <= COVER_CACHE_MAX_BYTES) return;
        Arrays.sort(files, (a, b) -> Long.compare(a.lastModified(), b.lastModified()));
        for (File f : files) {
            if (total <= COVER_CACHE_MAX_BYTES * 0.8) break;
            long size = f.length();
            if (f.delete()) total -= size;
        }
    }

    private static WebResourceResponse image(byte[] data) {
        String type = imageType(data);
        return new WebResourceResponse(type == null ? "image/jpeg" : type, null, 200, "OK", baseHeaders(), new ByteArrayInputStream(data));
    }

    static String imageType(byte[] b) {
        if (b.length < 12) return null;
        if ((b[0] & 0xFF) == 0xFF && (b[1] & 0xFF) == 0xD8) return "image/jpeg";
        if ((b[0] & 0xFF) == 0x89 && b[1] == 0x50) return "image/png";
        if (b[0] == 'R' && b[1] == 'I' && b[2] == 'F' && b[3] == 'F' && b[8] == 'W' && b[9] == 'E' && b[10] == 'B' && b[11] == 'P') return "image/webp";
        if (b[0] == 'G' && b[1] == 'I' && b[2] == 'F') return "image/gif";
        return null;
    }

    // ── Helpers ────────────────────────────────────────────────────
    private static Map<String, String> baseHeaders() {
        Map<String, String> headers = new HashMap<>();
        headers.put("Access-Control-Allow-Origin", "*");
        headers.put("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
        return headers;
    }

    private static WebResourceResponse text(int status, String message) {
        return new WebResourceResponse("text/plain", "utf-8", status, message, baseHeaders(),
            new ByteArrayInputStream(message.getBytes(StandardCharsets.UTF_8)));
    }

    static String extension(String name) {
        int dot = name.lastIndexOf('.');
        return dot < 0 ? "" : name.substring(dot + 1).toLowerCase(Locale.ROOT);
    }

    static String mediaType(String name) {
        String type = MEDIA_TYPES.get(extension(name));
        if (type != null) return type;
        String guess = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension(name));
        return guess == null ? "application/octet-stream" : guess;
    }

    static byte[] readAll(InputStream in, long max) throws IOException {
        try (InputStream input = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = input.read(buf)) > 0) {
                out.write(buf, 0, n);
                if (out.size() > max) throw new IOException("Too large");
            }
            return out.toByteArray();
        }
    }

    static String sha1(String text) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-1").digest(text.getBytes(StandardCharsets.UTF_8));
            StringBuilder sb = new StringBuilder();
            for (byte x : d) sb.append(String.format("%02x", x));
            return sb.toString();
        } catch (Exception e) {
            return Integer.toHexString(text.hashCode());
        }
    }

    /** Reads at most {@code remaining} bytes (the requested range). */
    private static class LimitedStream extends FilterInputStream {
        private long remaining;

        LimitedStream(InputStream in, long length) {
            super(in);
            this.remaining = length;
        }

        @Override
        public int read() throws IOException {
            if (remaining <= 0) return -1;
            int b = super.read();
            if (b >= 0) remaining--;
            return b;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            if (remaining <= 0) return -1;
            int n = super.read(b, off, (int) Math.min(len, remaining));
            if (n > 0) remaining -= n;
            return n;
        }
    }
}
