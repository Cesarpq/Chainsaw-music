package com.chainsawmusic.app;

import android.content.Context;
import android.net.Uri;
import android.os.Bundle;
import android.util.Log;
import android.util.Pair;
import androidx.annotation.Nullable;
import androidx.annotation.OptIn;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.util.UnstableApi;
import com.chaquo.python.PyObject;
import com.chaquo.python.Python;
import com.chaquo.python.android.AndroidPlatform;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * The music library as Android Auto (and other media browsers) see it, read from the
 * library file the page saves: Favoritas, Descargas, Recientes and the playlists.
 * It also turns a song into something the player can open without the page: a
 * downloaded file, a document in a picked folder, or a YouTube stream resolved with the
 * same Python service the page uses.
 */
@OptIn(markerClass = UnstableApi.class)
final class CarLibrary {
    private static final String TAG = "CarLibrary";

    static final String ROOT = "root";
    static final String FAVORITES = "fav";
    static final String DOWNLOADS = "dl";
    static final String RECENT = "recent";
    static final String PLAYLISTS = "pls";
    static final String PLAYLIST_PREFIX = "pl:";
    /** Last session's queue (see app.js _playbackSnapshot): used to resume playback. */
    static final String PLAYBACK = "playback";
    /** Song ids: "s|<list>|<index>" */
    private static final String SONG_PREFIX = "s|";

    private static final Pattern STREAM_HOST = Pattern.compile("(^|\\.)googlevideo\\.com$", Pattern.CASE_INSENSITIVE);
    private static final Pattern VIDEO_ID = Pattern.compile("^[A-Za-z0-9_-]{11}$");

    private final Context context;
    private JSONObject library = new JSONObject();
    private long loadedStamp = Long.MIN_VALUE;

    private static boolean pythonSetUp;

    CarLibrary(Context context) {
        this.context = context.getApplicationContext();
    }

    // ── Library file ───────────────────────────────────────────────
    /** The saved library, read again only when the file changed. */
    synchronized JSONObject library() {
        File file = new File(context.getFilesDir(), "chainsaw_library.json");
        long stamp = file.lastModified() * 31 + file.length();
        if (stamp == loadedStamp) return library;
        loadedStamp = stamp;
        for (File f : new File[] { file, new File(file.getPath() + ".bak") }) {
            if (!f.isFile()) continue;
            try (InputStream in = new FileInputStream(f)) {
                String text = new String(ChainsawWebViewClient.readAll(in, 64L * 1024 * 1024), StandardCharsets.UTF_8);
                if (text.startsWith("﻿")) text = text.substring(1);
                library = new JSONObject(text);
                return library;
            } catch (Exception e) {
                Log.w(TAG, "Unreadable library " + f.getName(), e);
            }
        }
        library = new JSONObject();
        return library;
    }

    /** Songs of a list: fav, dl, recent, playback or pl:<id>. */
    JSONArray songsOf(String list) {
        JSONObject lib = library();
        switch (list) {
            case FAVORITES: return lib.optJSONArray("favorites") != null ? lib.optJSONArray("favorites") : new JSONArray();
            case DOWNLOADS: return lib.optJSONArray("downloads") != null ? lib.optJSONArray("downloads") : new JSONArray();
            case RECENT: return lib.optJSONArray("history") != null ? lib.optJSONArray("history") : new JSONArray();
            case PLAYBACK: {
                JSONObject pb = lib.optJSONObject("playback");
                JSONArray queue = pb == null ? null : pb.optJSONArray("queue");
                return queue != null ? queue : new JSONArray();
            }
            default: {
                if (!list.startsWith(PLAYLIST_PREFIX)) return new JSONArray();
                JSONObject pl = playlist(list.substring(PLAYLIST_PREFIX.length()));
                JSONArray songs = pl == null ? null : pl.optJSONArray("songs");
                return songs != null ? songs : new JSONArray();
            }
        }
    }

    @Nullable
    private JSONObject playlist(String id) {
        JSONArray pls = library().optJSONArray("playlists");
        if (pls == null) return null;
        for (int i = 0; i < pls.length(); i++) {
            JSONObject pl = pls.optJSONObject(i);
            if (pl != null && id.equals(pl.optString("id"))) return pl;
        }
        return null;
    }

    // ── Browse tree ────────────────────────────────────────────────
    MediaItem root() {
        return folder(ROOT, "Chainsaw Music", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED);
    }

    List<MediaItem> children(String parentId) {
        List<MediaItem> items = new ArrayList<>();
        if (ROOT.equals(parentId)) {
            items.add(folder(FAVORITES, "Favoritas", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED));
            items.add(folder(RECENT, "Recientes", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED));
            items.add(folder(DOWNLOADS, "Descargas", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED));
            items.add(folder(PLAYLISTS, "Playlists", MediaMetadata.MEDIA_TYPE_FOLDER_PLAYLISTS));
        } else if (PLAYLISTS.equals(parentId)) {
            JSONArray pls = library().optJSONArray("playlists");
            for (int i = 0; pls != null && i < pls.length(); i++) {
                JSONObject pl = pls.optJSONObject(i);
                if (pl == null || pl.optString("id").isEmpty()) continue;
                items.add(folder(PLAYLIST_PREFIX + pl.optString("id"), pl.optString("name", "Playlist"), MediaMetadata.MEDIA_TYPE_PLAYLIST));
            }
        } else {
            JSONArray songs = songsOf(parentId);
            for (int i = 0; i < songs.length(); i++) {
                JSONObject song = songs.optJSONObject(i);
                if (song != null) items.add(songItem(parentId, i, song));
            }
        }
        return items;
    }

    @Nullable
    MediaItem item(String mediaId) {
        switch (mediaId) {
            case ROOT: return root();
            case FAVORITES: return folder(FAVORITES, "Favoritas", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED);
            case RECENT: return folder(RECENT, "Recientes", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED);
            case DOWNLOADS: return folder(DOWNLOADS, "Descargas", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED);
            case PLAYLISTS: return folder(PLAYLISTS, "Playlists", MediaMetadata.MEDIA_TYPE_FOLDER_PLAYLISTS);
            default: break;
        }
        if (mediaId.startsWith(PLAYLIST_PREFIX)) {
            JSONObject pl = playlist(mediaId.substring(PLAYLIST_PREFIX.length()));
            return pl == null ? null : folder(mediaId, pl.optString("name", "Playlist"), MediaMetadata.MEDIA_TYPE_PLAYLIST);
        }
        Pair<String, Integer> ref = songRef(mediaId);
        JSONObject song = ref == null ? null : songsOf(ref.first).optJSONObject(ref.second);
        return song == null ? null : songItem(ref.first, ref.second, song);
    }

    /** A song chosen in the car plays with the rest of its list after it. */
    @Nullable
    Pair<List<MediaItem>, Integer> listOf(String songMediaId) {
        Pair<String, Integer> ref = songRef(songMediaId);
        if (ref == null) return null;
        List<MediaItem> items = children(ref.first);
        if (ref.second < 0 || ref.second >= items.size()) return null;
        return new Pair<>(items, ref.second);
    }

    @Nullable
    JSONObject song(String mediaId) {
        Pair<String, Integer> ref = songRef(mediaId);
        return ref == null ? null : songsOf(ref.first).optJSONObject(ref.second);
    }

    /** Last session's queue, index and position, or null. */
    @Nullable
    Object[] lastPlayback() {
        JSONObject pb = library().optJSONObject(PLAYBACK);
        if (pb == null) return null;
        List<MediaItem> items = children(PLAYBACK);
        int index = pb.optInt("index", 0);
        if (items.isEmpty() || index < 0 || index >= items.size()) return null;
        return new Object[] { items, index, Math.max(0L, pb.optLong("position", 0) * 1000) };
    }

    @Nullable
    private static Pair<String, Integer> songRef(String mediaId) {
        if (mediaId == null || !mediaId.startsWith(SONG_PREFIX)) return null;
        int last = mediaId.lastIndexOf('|');
        if (last <= SONG_PREFIX.length()) return null;
        try {
            return new Pair<>(mediaId.substring(SONG_PREFIX.length(), last), Integer.parseInt(mediaId.substring(last + 1)));
        } catch (NumberFormatException e) {
            return null;
        }
    }

    private static MediaItem folder(String id, String title, int mediaType) {
        return new MediaItem.Builder()
            .setMediaId(id)
            .setMediaMetadata(new MediaMetadata.Builder()
                .setTitle(title)
                .setIsBrowsable(true)
                .setIsPlayable(false)
                .setMediaType(mediaType)
                .build())
            .build();
    }

    MediaItem songItem(String list, int index, JSONObject song) {
        return new MediaItem.Builder()
            .setMediaId(SONG_PREFIX + list + "|" + index)
            .setMediaMetadata(metadata(song))
            .build();
    }

    static MediaMetadata metadata(JSONObject song) {
        MediaMetadata.Builder meta = new MediaMetadata.Builder()
            .setTitle(song.optString("title", "Canción"))
            .setArtist(song.optString("artist", ""))
            .setAlbumTitle(song.optString("album", ""))
            .setIsBrowsable(false)
            .setIsPlayable(true)
            .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC);
        String art = song.optString("thumbnail", "");
        if (!art.startsWith("https://")) art = song.optString("cover", "");
        if (art.startsWith("https://")) meta.setArtworkUri(Uri.parse(art.replaceAll("=(w\\d+-h\\d+|s\\d+)[^/]*$", "=w544-h544")));
        Bundle extras = new Bundle();
        extras.putString("songJson", song.toString());
        meta.setExtras(extras);
        return meta.build();
    }

    // ── Playing without the page ───────────────────────────────────
    /** Where the player can open the song: a downloaded file, a picked document or a stream. Slow (network). */
    @Nullable
    Uri playableUri(JSONObject song) {
        String id = song.optString("videoId", song.optString("id", ""));
        try {
            // A downloaded copy plays without internet
            JSONArray downloads = songsOf(DOWNLOADS);
            for (int i = 0; i < downloads.length(); i++) {
                JSONObject d = downloads.optJSONObject(i);
                if (d == null) continue;
                String did = d.optString("videoId", d.optString("id", ""));
                if (!id.isEmpty() && id.equals(did)) {
                    Uri local = localUri(d.optString("path", d.optString("filePath", "")));
                    if (local != null) return local;
                }
            }
            Uri local = localUri(song.optString("path", song.optString("filePath", "")));
            if (local != null) return local;
            if (VIDEO_ID.matcher(id).matches()) return resolveStream(id);
        } catch (Exception e) {
            Log.w(TAG, "Could not open " + id, e);
        }
        return null;
    }

    @Nullable
    private Uri localUri(String path) throws Exception {
        if (path == null || path.isEmpty()) return null;
        if (path.startsWith("content://")) {
            Uri uri = Uri.parse(path);
            return ChainsawWebViewClient.isInsidePickedFolder(context, uri) ? uri : null;
        }
        if (path.startsWith("/")) {
            File f = new File(path).getCanonicalFile();
            return f.isFile() && ChainsawWebViewClient.isAppFile(context, f) ? Uri.fromFile(f) : null;
        }
        return null;
    }

    @Nullable
    private Uri resolveStream(String videoId) throws Exception {
        JSONObject request = new JSONObject().put("action", "resolve").put("videoId", videoId);
        if (DataSaver.lowQuality(context)) request.put("quality", "low");
        String answer = python(context).callAttr("call", request.toString()).toString();
        String url = new JSONObject(answer).optString("url", "");
        Uri uri = Uri.parse(url);
        if (!"https".equals(uri.getScheme()) || uri.getHost() == null || !STREAM_HOST.matcher(uri.getHost()).find()) return null;
        return uri;
    }

    /** The app's Python module, started here when the car opens the app without its page. */
    static synchronized PyObject python(Context context) {
        if (!Python.isStarted()) Python.start(new AndroidPlatform(context.getApplicationContext()));
        PyObject m = Python.getInstance().getModule("chainsaw_android");
        if (!pythonSetUp) {
            m.callAttr("setup", context.getFilesDir().getAbsolutePath());
            pythonSetUp = true;
        }
        return m;
    }
}
