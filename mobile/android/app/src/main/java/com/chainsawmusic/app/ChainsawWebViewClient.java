package com.chainsawmusic.app;

import android.content.ContentResolver;
import android.content.Context;
import android.content.UriPermission;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.webkit.MimeTypeMap;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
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
 *  - /_chainsaw/remote?u=  YouTube audio streams (googlevideo.com only), with Range support
 *  - /_chainsaw/cover?u=   cover images, from the disk cache when available
 * Cover images the page loads straight from YouTube's image servers go through the
 * same cache, so covers keep showing without internet.
 */
public class ChainsawWebViewClient extends BridgeWebViewClient {

    static final String USER_AGENT =
        "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Mobile Safari/537.36";
    private static final Pattern REMOTE_HOST = Pattern.compile("(^|\\.)googlevideo\\.com$", Pattern.CASE_INSENSITIVE);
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

    public ChainsawWebViewClient(Bridge bridge) {
        super(bridge);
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
                if (path.equals("/_chainsaw/remote")) return proxyRemote(url.getQueryParameter("u"), request);
                if (path.equals("/_chainsaw/cover")) return serveCover(url.getQueryParameter("u"));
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

    // ── YouTube audio streams ──────────────────────────────────────
    private WebResourceResponse proxyRemote(String target, WebResourceRequest request) throws IOException {
        if (target == null) return text(400, "Bad request");
        Uri uri = Uri.parse(target);
        if (!"https".equals(uri.getScheme()) || uri.getHost() == null || !REMOTE_HOST.matcher(uri.getHost()).find()) {
            return text(403, "Forbidden");
        }
        HttpURLConnection conn = (HttpURLConnection) new URL(target).openConnection();
        conn.setInstanceFollowRedirects(false);
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(30000);
        conn.setRequestProperty("User-Agent", USER_AGENT);
        String range = request.getRequestHeaders().get("Range");
        if (range != null) conn.setRequestProperty("Range", range);
        int status = conn.getResponseCode();
        if (status >= 300 && status < 400) {
            // Stream servers redirect between themselves: follow only to another stream server
            String location = conn.getHeaderField("Location");
            conn.disconnect();
            if (location == null) return text(502, "Bad gateway");
            return proxyRemote(new URL(new URL(target), location).toString(), request);
        }
        Map<String, String> headers = baseHeaders();
        for (String name : new String[] { "Content-Type", "Content-Length", "Content-Range", "Accept-Ranges" }) {
            String value = conn.getHeaderField(name);
            if (value != null) headers.put(name, value);
        }
        String mime = conn.getContentType() == null ? "audio/mp4" : conn.getContentType().split(";")[0].trim();
        InputStream body = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
        if (body == null) body = new ByteArrayInputStream(new byte[0]);
        String reason = conn.getResponseMessage() == null || conn.getResponseMessage().isEmpty() ? "OK" : conn.getResponseMessage();
        return new WebResourceResponse(mime, null, status, reason, headers, body);
    }

    // ── Cover cache ────────────────────────────────────────────────
    static File coverCacheDir(Context context) {
        return new File(context.getCacheDir(), "cover-cache");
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
                return image(cached);
            } catch (IOException e) {
                // Unreadable: download again
            }
        }
        try {
            HttpURLConnection conn = (HttpURLConnection) new URL(target).openConnection();
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(20000);
            conn.setRequestProperty("User-Agent", USER_AGENT);
            int status = conn.getResponseCode();
            if (status != 200) {
                conn.disconnect();
                return text(status, "Error");
            }
            byte[] data = readAll(conn.getInputStream(), COVER_MAX_BYTES);
            if (imageType(data) != null) {
                File dir = coverCacheDir(context);
                dir.mkdirs();
                File tmp = new File(dir, file.getName() + ".tmp");
                try (java.io.FileOutputStream out = new java.io.FileOutputStream(tmp)) {
                    out.write(data);
                }
                if (!tmp.renameTo(file)) tmp.delete();
            }
            return image(data);
        } catch (IOException e) {
            return text(504, "Sin conexión");
        }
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
