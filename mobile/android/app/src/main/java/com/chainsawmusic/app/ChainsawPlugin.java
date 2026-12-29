package com.chainsawmusic.app;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.provider.DocumentsContract;
import android.util.Base64;
import android.util.Log;
import android.view.Window;
import androidx.activity.result.ActivityResult;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import androidx.documentfile.provider.DocumentFile;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.exoplayer.ExoPlayer;
import com.chaquo.python.PyObject;
import com.chaquo.python.Python;
import com.chaquo.python.android.AndroidPlatform;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Date;
import java.util.Deque;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Native side of window.chainsawAPI on Android (the desktop app's main.js):
 * the Python music service (Chaquopy), the library file, downloads, music folders
 * picked by the user (Storage Access Framework), file pickers and the back button.
 * The page talks to it through mobile/web/js/android-bridge.js.
 */
@CapacitorPlugin(name = "Chainsaw")
public class ChainsawPlugin extends Plugin {

    private static final String TAG = "ChainsawPlugin";
    private static volatile ChainsawPlugin instance;

    /** Actions of stream_resolver.py the page may run. */
    private static final Set<String> MUSIC_ACTIONS = new HashSet<>(Arrays.asList(
        "resolve", "search_music", "get_album", "download", "artist", "radio",
        "home", "moods", "mood_playlists", "playlist", "suggestions"));

    /** Hosts the playlist import may read (Spotify, Apple Music, Deezer). */
    private static final Pattern IMPORT_HOST = Pattern.compile(
        "^(open\\.spotify\\.com|music\\.apple\\.com|(www\\.)?deezer\\.com|api\\.deezer\\.com)$", Pattern.CASE_INSENSITIVE);
    private static final Pattern PLAYLIST_ID = Pattern.compile("^pl_[\\w-]{1,60}$");
    private static final Set<String> AUDIO_EXTENSIONS = new HashSet<>(Arrays.asList(
        "mp3", "flac", "wav", "m4a", "mp4", "ogg", "aac", "opus", "webm"));

    private static final long MAX_IMPORT_BYTES = 20L * 1024 * 1024;
    private static final long MAX_COVER_BYTES = 10L * 1024 * 1024;
    private static final int MAX_SCAN_FILES = 5000;
    private static final int MAX_SCAN_DEPTH = 12;

    private final ExecutorService musicPool = Executors.newFixedThreadPool(4);
    private final ExecutorService downloadPool = Executors.newSingleThreadExecutor();
    private volatile String lastUpdateUrl; // the newer release found by checkAppUpdate
    private final ExecutorService ioPool = Executors.newSingleThreadExecutor(); // library writes stay in order
    private final ExecutorService workPool = Executors.newCachedThreadPool();
    private final CountDownLatch pythonReady = new CountDownLatch(1);
    private volatile PyObject module;
    private volatile String resolverError;

    public static ChainsawPlugin instance() {
        return instance;
    }

    @Override
    public void load() {
        instance = this;
        final Context context = getContext().getApplicationContext();
        workPool.execute(() -> {
            try {
                if (!Python.isStarted()) Python.start(new AndroidPlatform(context));
                PyObject m = Python.getInstance().getModule("chainsaw_android");
                m.callAttr("setup", context.getFilesDir().getAbsolutePath());
                m.callAttr("clean_partial_downloads");
                module = m;
            } catch (Throwable t) {
                Log.e(TAG, "Python failed to start", t);
                resolverError = "No se pudo iniciar el servicio de música: la música online no funcionará";
                JSObject data = new JSObject();
                data.put("message", resolverError);
                notifyListeners("resolverError", data, true);
            } finally {
                pythonReady.countDown();
            }
            ChainsawWebViewClient.trimCoverCache(context);
        });
        // State, automatic song changes and the notification's next/previous go to the page
        PlaybackService.events = playerEvents;
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        PlaybackService.pageVisible = true;
        emitPlayerState(); // the progress bar catches up at once
    }

    // Hidden app: the page hears from the player less often (battery)
    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        PlaybackService.pageVisible = false;
    }

    @Override
    protected void handleOnDestroy() {
        if (instance == this) instance = null;
        if (PlaybackService.events == playerEvents) PlaybackService.events = null;
        mainHandler.removeCallbacksAndMessages(null);
        musicPool.shutdownNow();
        downloadPool.shutdownNow();
        workPool.shutdownNow();
        ioPool.shutdown();
    }

    // ── Native player (PlaybackService) ────────────────────────────
    private static final Pattern STREAM_HOST = Pattern.compile("(^|\\.)googlevideo\\.com$", Pattern.CASE_INSENSITIVE);
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private Runnable sleepFade;

    private final PlaybackService.Events playerEvents = new PlaybackService.Events() {
        @Override
        public void onState() {
            emitPlayerState();
        }

        @Override
        public void onCarTrack(String songJson, int loadId, boolean takeover) {
            try {
                JSObject data = new JSObject();
                data.put("song", new JSObject(songJson));
                data.put("loadId", loadId);
                data.put("takeover", takeover);
                notifyListeners("playerCarTrack", data);
            } catch (Exception e) {
                Log.w(TAG, "Bad car song", e);
            }
        }

        @Override
        public void onAdvanced(String nextId, int loadId) {
            JSObject data = new JSObject();
            data.put("id", nextId);
            data.put("loadId", loadId);
            notifyListeners("playerAdvanced", data);
        }

        @Override
        public void onCommand(String command) {
            JSObject data = new JSObject();
            data.put("command", command);
            PlaybackService service = PlaybackService.get();
            if (service != null) data.put("loadId", service.loadId()); // the song it was pressed in
            notifyListeners("playerCommand", data);
        }
    };

    /** Runs on the main thread with the service, which is started if needed. */
    private void withService(PluginCall call, java.util.function.Consumer<PlaybackService> task) {
        PlaybackService.whenReady(getContext().getApplicationContext(), () -> {
            PlaybackService service = PlaybackService.get();
            if (service == null) {
                if (call != null) call.reject("El reproductor no está disponible");
                return;
            }
            try {
                task.accept(service);
                if (call != null && !call.isReleased() && !call.isSaved()) call.resolve();
            } catch (Exception e) {
                if (call != null) call.reject(message(e, "Error del reproductor"));
            }
        });
    }

    private void emitPlayerState() {
        PlaybackService service = PlaybackService.get();
        if (service == null) return;
        ExoPlayer p = service.activePlayer();
        JSObject s = new JSObject();
        s.put("loadId", service.loadId());
        s.put("isPlaying", p.isPlaying());
        s.put("playWhenReady", p.getPlayWhenReady());
        int st = p.getPlaybackState();
        s.put("state", st == Player.STATE_BUFFERING ? "buffering" : st == Player.STATE_READY ? "ready" : st == Player.STATE_ENDED ? "ended" : "idle");
        s.put("position", Math.max(0, p.getCurrentPosition()) / 1000.0);
        long dur = p.getDuration();
        s.put("duration", dur == C.TIME_UNSET ? 0 : dur / 1000.0);
        s.put("buffered", Math.max(0, p.getBufferedPosition()) / 1000.0);
        PlaybackException err = p.getPlayerError();
        if (err != null) {
            s.put("error", err.getErrorCodeName());
            s.put("errorCode", err.errorCode);
        }
        notifyListeners("playerState", s);
    }

    /** Only YouTube streams, the app's downloads and documents in picked folders may play. */
    private Uri playableUri(String url) throws IOException {
        if (url == null || url.isEmpty()) throw new IOException("Sin audio");
        if (url.startsWith("content://")) {
            Uri uri = Uri.parse(url);
            if (!ChainsawWebViewClient.isInsidePickedFolder(getContext(), uri)) throw new IOException("Archivo no permitido");
            return uri;
        }
        if (url.startsWith("/")) {
            File f = new File(url).getCanonicalFile();
            if (!ChainsawWebViewClient.isAppFile(getContext(), f) || !f.isFile()) throw new IOException("Archivo no permitido");
            return Uri.fromFile(f);
        }
        Uri uri = Uri.parse(url);
        if (!"https".equals(uri.getScheme()) || uri.getHost() == null || !STREAM_HOST.matcher(uri.getHost()).find()) {
            throw new IOException("Origen de audio no permitido");
        }
        return uri;
    }

    /** { url, title, artist, album, artwork } → a playable item with notification metadata. */
    private MediaItem mediaItem(PluginCall call) throws IOException {
        Uri uri = playableUri(call.getString("url"));
        MediaMetadata.Builder meta = new MediaMetadata.Builder()
            .setTitle(call.getString("title", "Chainsaw Music"))
            .setArtist(call.getString("artist", ""))
            .setAlbumTitle(call.getString("album", ""));
        String artwork = call.getString("artwork");
        byte[] picture = null;
        if (!"https".equals(uri.getScheme())) {
            // Downloaded and local songs play without internet, and so does their cover:
            // the one inside the file, else the saved copy of the web cover
            picture = embeddedArtwork(uri);
            if (picture == null && artwork != null) picture = ChainsawWebViewClient.cachedCover(getContext(), artwork);
        }
        if (picture != null) {
            meta.setArtworkData(picture, MediaMetadata.PICTURE_TYPE_FRONT_COVER);
        } else if (artwork != null && artwork.startsWith("https://")) {
            meta.setArtworkUri(Uri.parse(artwork));
        }
        return new MediaItem.Builder().setUri(uri).setMediaMetadata(meta.build()).build();
    }

    /** { url, title, artist, album, artwork, startSeconds, autoplay } → { loadId } */
    @PluginMethod
    public void playerLoad(PluginCall call) {
        final MediaItem item;
        try {
            item = mediaItem(call);
        } catch (IOException e) {
            call.reject(e.getMessage());
            return;
        }
        long startMs = Math.round(call.getDouble("startSeconds", 0.0) * 1000);
        boolean autoplay = Boolean.TRUE.equals(call.getBoolean("autoplay", true));
        String id = call.getString("id");
        PlaybackService.events = playerEvents;
        withService(null, service -> {
            JSObject ret = new JSObject();
            service.leaveCarQueue(); // the page drives playback again
            ret.put("loadId", service.load(item, startMs, autoplay));
            service.setCurrentId(id);
            call.resolve(ret);
        });
    }

    /**
     * What the player has now: { id, loadId, position, duration, playing, takeover }, or {}
     * when it has nothing. Asked by a page that has just been loaded: Android may close the
     * page's process (or the activity) while the service keeps playing.
     */
    @PluginMethod
    public void playerCurrent(PluginCall call) {
        PlaybackService.events = playerEvents;
        mainHandler.post(() -> {
            JSObject ret = new JSObject();
            PlaybackService service = PlaybackService.get(); // not started just for this
            String id = service == null ? null : service.currentSongId();
            ExoPlayer p = service == null ? null : service.activePlayer();
            if (id != null && p != null && p.getMediaItemCount() > 0 && p.getPlayerError() == null
                && p.getPlaybackState() != Player.STATE_IDLE && p.getPlaybackState() != Player.STATE_ENDED) {
                ret.put("id", id);
                ret.put("loadId", service.loadId());
                ret.put("position", Math.max(0, p.getCurrentPosition()) / 1000.0);
                ret.put("duration", p.getDuration() == C.TIME_UNSET ? 0 : p.getDuration() / 1000.0);
                ret.put("playing", p.getPlayWhenReady());
                ret.put("carQueue", service.inCarQueue());
            }
            call.resolve(ret);
        });
    }

    /** { id, url, title, … }: the song that follows, loaded ahead of time. */
    @PluginMethod
    public void playerPrepareNext(PluginCall call) {
        final MediaItem item;
        try {
            item = mediaItem(call);
        } catch (IOException e) {
            call.reject(e.getMessage());
            return;
        }
        String id = call.getString("id");
        // While a queue chosen in Android Auto plays, the service picks the next song itself
        withService(call, service -> { if (!service.inCarQueue()) service.prepareNext(item, id); });
    }

    @PluginMethod
    public void playerClearNext(PluginCall call) {
        withService(call, service -> { if (!service.inCarQueue()) service.clearNext(); });
    }

    /** { id } → { loadId } (-1 when that song is not the prepared one). */
    @PluginMethod
    public void playerSkipToPrepared(PluginCall call) {
        String id = call.getString("id");
        withService(null, service -> {
            JSObject ret = new JSObject();
            ret.put("loadId", service.skipToPrepared(id));
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void playerSetCrossfade(PluginCall call) {
        long ms = Math.round(Math.max(0, Math.min(12, call.getDouble("seconds", 0.0))) * 1000);
        PlaybackService.crossfadeMs = ms;
        PlaybackService service = PlaybackService.get();
        if (service != null) mainHandler.post(() -> service.setCrossfade(ms));
        call.resolve();
    }

    /** Latest published version: { version, current, newer, url } (see AppUpdates). */
    @PluginMethod
    public void checkAppUpdate(PluginCall call) {
        workPool.execute(() -> {
            try {
                org.json.JSONObject info = AppUpdates.latest(getContext());
                if (info.optBoolean("newer")) lastUpdateUrl = info.optString("url");
                call.resolve(new JSObject(info.toString()));
            } catch (Exception e) {
                JSObject ret = new JSObject();
                ret.put("current", AppUpdates.installedVersion(getContext()));
                ret.put("error", e instanceof java.net.UnknownHostException || e instanceof java.net.SocketTimeoutException
                    ? "Sin conexión" : "No se pudo comprobar");
                call.resolve(ret);
            }
        });
    }

    @PluginMethod
    public void appVersion(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("version", AppUpdates.installedVersion(getContext()));
        call.resolve(ret);
    }

    /** Opens the new version's APK download in the browser (only the project's releases). */
    @PluginMethod
    public void openAppUpdate(PluginCall call) {
        String url = lastUpdateUrl;
        if (url == null || !url.startsWith(AppUpdates.DOWNLOAD_PREFIX)) {
            call.reject("No hay ninguna versión nueva");
            return;
        }
        Intent view = new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(view);
        call.resolve();
    }

    /** "Ahorrar datos móviles" on or off: see DataSaver. */
    @PluginMethod
    public void setDataSaver(PluginCall call) {
        DataSaver.enabled = !Boolean.FALSE.equals(call.getBoolean("enabled", true));
        call.resolve();
    }

    /** Downloads or an import are running (text) or finished (empty): see TaskService. */
    @PluginMethod
    public void backgroundTask(PluginCall call) {
        String text = call.getString("text", "");
        TaskService.update(getContext(), text);
        call.resolve();
    }

    /** The songs after the current one: the service plays them if the page stops answering. */
    @PluginMethod
    public void playerSetUpcoming(PluginCall call) {
        com.getcapacitor.JSArray list = call.getArray("songs");
        java.util.List<org.json.JSONObject> songs = new java.util.ArrayList<>();
        for (int i = 0; list != null && i < list.length() && songs.size() < 50; i++) {
            org.json.JSONObject song = list.optJSONObject(i);
            if (song != null) songs.add(song);
        }
        withService(call, service -> service.setUpcoming(songs));
    }

    /** The page takes back the songs the service played by itself (see adoptTakeover). */
    @PluginMethod
    public void playerAdoptTakeover(PluginCall call) {
        int id = call.getInt("loadId", -1);
        withService(null, service -> {
            JSObject ret = new JSObject();
            ret.put("adopted", service.adoptTakeover(id));
            call.resolve(ret);
        });
    }

    /** The page got a playerCommand (it is running). */
    @PluginMethod
    public void playerCommandAck(PluginCall call) {
        Integer id = call.getInt("loadId");
        mainHandler.post(() -> {
            PlaybackService service = PlaybackService.get();
            boolean stale = service != null && id != null && service.isStale(id);
            if (service != null && !stale) service.commandAnswered();
            JSObject ret = new JSObject();
            ret.put("stale", stale);
            call.resolve(ret);
        });
    }

    /** Shuffle and repeat as the page has them: the notification shows them. */
    @PluginMethod
    public void playerSetModes(PluginCall call) {
        boolean shuffle = Boolean.TRUE.equals(call.getBoolean("shuffle", false));
        String repeat = call.getString("repeat", "none");
        PlaybackService.shuffle = shuffle;
        PlaybackService.repeat = "all".equals(repeat) || "one".equals(repeat) ? repeat : "none";
        PlaybackService service = PlaybackService.get();
        if (service != null) mainHandler.post(() -> service.setModes(shuffle, repeat));
        call.resolve();
    }

    @PluginMethod
    public void playerSetReverb(PluginCall call) {
        AudioEffects.setReverb(Boolean.TRUE.equals(call.getBoolean("enabled", false)),
            (float) (double) call.getDouble("wetness", 0.35));
        call.resolve();
    }

    @PluginMethod
    public void playerSetNormalization(PluginCall call) {
        AudioEffects.normalizationEnabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        call.resolve();
    }

    @PluginMethod
    public void playerPlay(PluginCall call) {
        withService(call, PlaybackService::play);
    }

    @PluginMethod
    public void playerPause(PluginCall call) {
        withService(call, PlaybackService::pause);
    }

    @PluginMethod
    public void playerSeek(PluginCall call) {
        double seconds = call.getDouble("seconds", 0.0);
        withService(call, service -> service.seek(Math.round(seconds * 1000)));
    }

    @PluginMethod
    public void playerSetVolume(PluginCall call) {
        PlaybackService.volume = (float) Math.max(0, Math.min(1, call.getDouble("volume", 0.85)));
        PlaybackService service = PlaybackService.get();
        if (service != null) mainHandler.post(service::applyVolume);
        call.resolve();
    }

    @PluginMethod
    public void playerSetSpeed(PluginCall call) {
        PlaybackService.speed = (float) Math.max(0.25, Math.min(3.0, call.getDouble("speed", 1.0)));
        PlaybackService service = PlaybackService.get();
        if (service != null) mainHandler.post(service::applySpeed);
        call.resolve();
    }

    @PluginMethod
    public void playerSetEq(PluginCall call) {
        JSArray gains = call.getArray("gains", new JSArray());
        float[] values = new float[EqualizerProcessor.FREQUENCIES.length];
        for (int i = 0; i < values.length; i++) values[i] = (float) gains.optDouble(i, 0);
        AudioEffects.setEqGains(values);
        call.resolve();
    }

    /** Next / previous of the queue chosen in Android Auto, from the app's own buttons. */
    @PluginMethod
    public void playerCarSkip(PluginCall call) {
        boolean forward = !"prev".equals(call.getString("direction", "next"));
        withService(call, service -> { if (forward) service.carNext(); else service.carPrevious(); });
    }

    @PluginMethod
    public void playerStop(PluginCall call) {
        mainHandler.post(() -> {
            PlaybackService service = PlaybackService.get();
            if (service != null) service.stopEverything();
        });
        call.resolve();
    }

    /** { seconds }: pauses after that time, fading out over the last 30 s. 0 cancels. */
    @PluginMethod
    public void playerSleep(PluginCall call) {
        double seconds = call.getDouble("seconds", 0.0);
        mainHandler.post(() -> {
            if (sleepFade != null) {
                mainHandler.removeCallbacks(sleepFade);
                sleepFade = null;
                PlaybackService service = PlaybackService.get();
                if (service != null) service.setSleepFactor(1f);
            }
            if (seconds <= 0) return;
            final long fadeMs = 30000;
            final int steps = 60;
            final int[] step = { 0 };
            sleepFade = new Runnable() {
                @Override
                public void run() {
                    PlaybackService service = PlaybackService.get();
                    step[0]++;
                    if (service != null) service.setSleepFactor(1f - step[0] / (float) steps);
                    if (step[0] < steps) {
                        mainHandler.postDelayed(this, fadeMs / steps);
                        return;
                    }
                    if (service != null) {
                        service.pause();
                        service.setSleepFactor(1f);
                    }
                    sleepFade = null;
                    notifyListeners("sleepEnded", new JSObject());
                }
            };
            mainHandler.postDelayed(sleepFade, Math.max(0, Math.round(seconds * 1000) - fadeMs));
        });
        call.resolve();
    }

    // ── Back button (called by MainActivity) ───────────────────────
    // ── Links shared from other apps (MainActivity) ────────────────
    private static volatile String pendingSharedText;

    /** Text shared with the app: sent to the page now, or kept until it asks for it. */
    public static void deliverSharedText(String text) {
        if (text == null || text.trim().isEmpty()) return;
        ChainsawPlugin plugin = instance;
        if (plugin != null && plugin.hasListeners("sharedText")) {
            JSObject data = new JSObject();
            data.put("text", text);
            plugin.notifyListeners("sharedText", data);
        } else {
            pendingSharedText = text;
        }
    }

    /** The text shared before the page was listening, if any: { text } */
    @PluginMethod
    public void takeSharedText(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("text", pendingSharedText);
        pendingSharedText = null;
        call.resolve(ret);
    }

    public void sendBackButton() {
        if (hasListeners("backButton")) {
            notifyListeners("backButton", new JSObject());
        } else {
            moveTaskToBack();
        }
    }

    private void moveTaskToBack() {
        Activity activity = getActivity();
        if (activity != null) activity.runOnUiThread(() -> activity.moveTaskToBack(true));
    }

    @PluginMethod
    public void moveToBack(PluginCall call) {
        moveTaskToBack();
        call.resolve();
    }

    // ── Python music service ───────────────────────────────────────
    private PyObject python() throws Exception {
        if (!pythonReady.await(90, TimeUnit.SECONDS)) throw new Exception("El servicio de música tarda demasiado en iniciar");
        if (module == null) throw new Exception(resolverError != null ? resolverError : "El servicio de música no está disponible");
        return module;
    }

    @PluginMethod
    public void getResolverError(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("message", resolverError);
        call.resolve(ret);
    }

    /** Runs one stream_resolver action: { request: { action, ... } } → its JSON answer. */
    @PluginMethod
    public void music(PluginCall call) {
        JSObject request = call.getObject("request");
        String action = request == null ? null : request.getString("action");
        if (action == null || !MUSIC_ACTIONS.contains(action)) {
            call.reject("Acción no permitida");
            return;
        }
        if ("resolve".equals(action) && DataSaver.lowQuality(getContext())) request.put("quality", "low");
        ExecutorService pool = "download".equals(action) ? downloadPool : musicPool;
        pool.execute(() -> {
            try {
                String answer = python().callAttr("call", request.toString()).toString();
                JSObject result = new JSObject(answer);
                if (result.has("error") && !result.isNull("error")) {
                    call.reject(result.getString("error"));
                } else {
                    call.resolve(result);
                }
            } catch (Throwable t) {
                call.reject(message(t, "El servicio de música falló"));
            }
        });
    }

    @PluginMethod
    public void ytdlpVersion(PluginCall call) {
        workPool.execute(() -> {
            JSObject ret = new JSObject();
            try {
                PyObject v = python().callAttr("ytdlp_version");
                ret.put("version", v == null ? null : v.toString());
            } catch (Throwable t) {
                ret.put("version", null);
            }
            call.resolve(ret);
        });
    }

    @PluginMethod
    public void updateYtdlp(PluginCall call) {
        workPool.execute(() -> {
            try {
                call.resolve(new JSObject(python().callAttr("update_ytdlp").toString()));
            } catch (Throwable t) {
                call.reject(message(t, "No se pudo actualizar yt-dlp"));
            }
        });
    }

    // ── Library file ───────────────────────────────────────────────
    private File libraryFile() {
        return new File(getContext().getFilesDir(), "chainsaw_library.json");
    }

    private File downloadsDir() {
        return new File(getContext().getFilesDir(), "downloads");
    }

    private File coversDir() {
        return new File(getContext().getFilesDir(), "covers");
    }

    /** The saved library text (or its backup), plus the audio files in the downloads folder. */
    @PluginMethod
    public void loadLibrary(PluginCall call) {
        ioPool.execute(() -> {
            JSObject ret = new JSObject();
            File main = libraryFile();
            File backup = new File(main.getPath() + ".bak");
            String text = null;
            List<File> files = new ArrayList<>(Arrays.asList(main, backup));
            List<File> copies = libraryCopies();
            files.addAll(copies);
            for (File f : files) {
                if (!f.isFile()) continue;
                String candidate;
                try (InputStream in = new FileInputStream(f)) {
                    candidate = decodeText(readBytes(in, Long.MAX_VALUE));
                } catch (IOException | OutOfMemoryError e) {
                    // It exists but can't be read now: not the same as a damaged or missing
                    // one. The page is told, so it saves nothing over it.
                    call.reject("No se pudo leer la biblioteca");
                    return;
                }
                try {
                    JSONObject data = new JSONObject(candidate); // must be readable
                    text = candidate;
                    keepLibraryCopy(data, candidate, copies);
                    break;
                } catch (Exception e) {
                    Log.w(TAG, "Unreadable library file " + f.getName(), e);
                    if (f == main) {
                        // Kept aside: the next save would otherwise copy it over the good backup
                        main.renameTo(new File(main.getPath() + ".corrupt-" + System.currentTimeMillis()));
                    }
                }
            }
            ret.put("text", text);
            JSArray downloads = new JSArray();
            File[] audio = downloadsDir().listFiles();
            if (audio != null) {
                for (File f : audio) {
                    if (f.isFile() && AUDIO_EXTENSIONS.contains(ChainsawWebViewClient.extension(f.getName()))) {
                        downloads.put(f.getAbsolutePath());
                    }
                }
            }
            ret.put("downloads", downloads);
            ret.put("downloadsDir", downloadsDir().getAbsolutePath());
            call.resolve(ret);
        });
    }

    // Dated copies of the library, as on the desktop: one per day and per app version, made
    // at startup before anything is saved. The last LIBRARY_COPIES are kept.
    private static final int LIBRARY_COPIES = 10;

    private File libraryCopiesDir() {
        return new File(getContext().getFilesDir(), "library-copies");
    }

    /** Newest first. */
    private List<File> libraryCopies() {
        List<File> copies = new ArrayList<>();
        File[] found = libraryCopiesDir().listFiles((dir, name) -> name.endsWith(".json"));
        if (found != null) copies.addAll(Arrays.asList(found));
        Collections.sort(copies, (a, b) -> Long.compare(b.lastModified(), a.lastModified()));
        return copies;
    }

    private void keepLibraryCopy(JSONObject data, String text, List<File> existing) {
        boolean hasContent = false;
        for (String key : new String[] { "favorites", "downloads", "playlists", "history" }) {
            hasContent |= data.optJSONArray(key) != null && data.optJSONArray(key).length() > 0;
        }
        if (!hasContent) return; // an empty library must not push out the good copies
        String day = new SimpleDateFormat("yyyy-MM-dd", Locale.ROOT).format(new Date());
        File file = new File(libraryCopiesDir(), day + "-v" + AppUpdates.installedVersion(getContext()) + ".json");
        if (file.exists()) return;
        File tmp = new File(file.getPath() + ".tmp");
        try {
            libraryCopiesDir().mkdirs();
            try (FileOutputStream out = new FileOutputStream(tmp)) {
                out.write(text.getBytes(StandardCharsets.UTF_8));
            }
            if (!tmp.renameTo(file)) throw new IOException("rename");
            for (int i = LIBRARY_COPIES - 1; i < existing.size(); i++) existing.get(i).delete();
        } catch (IOException e) {
            Log.w(TAG, "Could not keep a library copy", e);
            tmp.delete();
        }
    }

    /** Writes a temp file and renames it over the library, keeping the previous version as .bak. */
    @PluginMethod
    public void saveLibrary(PluginCall call) {
        String text = call.getString("text");
        if (text == null) {
            call.reject("Sin datos");
            return;
        }
        ioPool.execute(() -> {
            try {
                File main = libraryFile();
                File tmp = new File(main.getPath() + ".tmp");
                try (FileOutputStream out = new FileOutputStream(tmp)) {
                    out.write(text.getBytes(StandardCharsets.UTF_8));
                    out.flush();
                    out.getFD().sync(); // on disk before the rename: a power cut can't leave it empty
                }
                if (main.isFile()) {
                    try {
                        copyFile(main, new File(main.getPath() + ".bak"));
                    } catch (IOException e) { // a second safety net: the new data is saved anyway
                        Log.w(TAG, "Could not update the library backup", e);
                    }
                }
                if (!tmp.renameTo(main)) throw new IOException("No se pudo guardar la biblioteca");
                call.resolve();
            } catch (Exception e) {
                call.reject(message(e, "No se pudo guardar la biblioteca"));
            }
        });
    }

    // ── Downloads ──────────────────────────────────────────────────
    @PluginMethod
    public void deleteDownload(PluginCall call) {
        String path = call.getString("path");
        JSObject ret = new JSObject();
        try {
            File file = path == null ? null : new File(path).getCanonicalFile();
            String base = downloadsDir().getCanonicalPath() + File.separator;
            if (file == null || !file.getPath().startsWith(base)) {
                ret.put("deleted", false);
            } else {
                ret.put("deleted", !file.exists() || (file.isFile() && file.delete()));
            }
        } catch (IOException e) {
            ret.put("deleted", false);
        }
        call.resolve(ret);
    }

    // ── Audio metadata (downloads and picked music folders) ────────
    /** { paths: [file path or content:// document] } → { songs: [...] } in the desktop format. */
    @PluginMethod
    public void describeAudio(PluginCall call) {
        JSArray paths = call.getArray("paths", new JSArray());
        workPool.execute(() -> {
            JSArray songs = new JSArray();
            for (int i = 0; i < paths.length(); i++) {
                String p = paths.optString(i, null);
                if (p == null) continue;
                try {
                    if (p.startsWith("content://")) {
                        Uri uri = Uri.parse(p);
                        if (!ChainsawWebViewClient.isInsidePickedFolder(getContext(), uri)) continue;
                        DocumentFile doc = DocumentFile.fromSingleUri(getContext(), uri);
                        if (doc == null || !doc.isFile()) continue;
                        songs.put(describe(p, doc.getName(), doc.length()));
                    } else {
                        File f = new File(p).getCanonicalFile();
                        if (!ChainsawWebViewClient.isAppFile(getContext(), f) || !f.isFile()) continue;
                        songs.put(describe(f.getAbsolutePath(), f.getName(), f.length()));
                    }
                } catch (Exception e) {
                    Log.w(TAG, "Could not read " + p, e);
                }
            }
            JSObject ret = new JSObject();
            ret.put("songs", songs);
            call.resolve(ret);
        });
    }

    private JSObject describe(String path, String name, long size) {
        String fileName = name == null ? "audio" : name;
        int dot = fileName.lastIndexOf('.');
        String baseName = dot > 0 ? fileName.substring(0, dot) : fileName;
        JSObject meta = new JSObject();
        meta.put("id", "local_" + ChainsawWebViewClient.sha1(path).substring(0, 16));
        meta.put("isLocal", true);
        meta.put("path", path);
        meta.put("title", baseName);
        meta.put("artist", "Artista Desconocido");
        meta.put("album", "Álbum Desconocido");
        meta.put("duration", 0);
        meta.put("year", "");
        meta.put("format", ChainsawWebViewClient.extension(fileName).toUpperCase(Locale.ROOT));
        meta.put("fileSize", size);
        meta.put("cover", (String) null);

        MediaMetadataRetriever r = new MediaMetadataRetriever();
        try {
            if (path.startsWith("content://")) r.setDataSource(getContext(), Uri.parse(path));
            else r.setDataSource(path);
            putIfPresent(meta, "title", r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_TITLE));
            String artist = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ARTIST);
            if (artist == null || artist.trim().isEmpty()) artist = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUMARTIST);
            putIfPresent(meta, "artist", artist);
            putIfPresent(meta, "album", r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_ALBUM));
            putIfPresent(meta, "year", r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_YEAR));
            String duration = r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
            if (duration != null) meta.put("duration", Math.round(Long.parseLong(duration.trim()) / 1000.0));
            byte[] picture = r.getEmbeddedPicture();
            if (picture != null) meta.put("cover", coverDataUrl(picture));
        } catch (Exception e) {
            // Keep the file name as title
        } finally {
            try { r.release(); } catch (Exception ignored) {}
        }
        return meta;
    }

    private static void putIfPresent(JSObject meta, String key, String value) {
        if (value != null && !value.trim().isEmpty()) meta.put(key, value.trim());
    }

    /** Embedded artwork as a small JPEG data URL (the library file stays small). */
    private static String coverDataUrl(byte[] picture) {
        byte[] jpeg = scaledJpeg(picture, 400);
        return jpeg == null ? null : "data:image/jpeg;base64," + Base64.encodeToString(jpeg, Base64.NO_WRAP);
    }

    /** The picture as a JPEG whose longest side is at most about {@code maxSide} pixels. */
    private static byte[] scaledJpeg(byte[] picture, int maxSide) {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(picture, 0, picture.length, bounds);
        if (bounds.outWidth <= 0) return null;
        int sample = 1;
        while (Math.max(bounds.outWidth, bounds.outHeight) / (sample * 2) >= maxSide) sample *= 2;
        BitmapFactory.Options opts = new BitmapFactory.Options();
        opts.inSampleSize = sample;
        Bitmap bmp = BitmapFactory.decodeByteArray(picture, 0, picture.length, opts);
        if (bmp == null) return null;
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        bmp.compress(Bitmap.CompressFormat.JPEG, 85, out);
        bmp.recycle();
        return out.toByteArray();
    }

    /** The cover inside a local file or picked document, for the notification and lock screen. */
    private byte[] embeddedArtwork(Uri uri) {
        MediaMetadataRetriever r = new MediaMetadataRetriever();
        try {
            if ("content".equals(uri.getScheme())) r.setDataSource(getContext(), uri);
            else r.setDataSource(uri.getPath());
            byte[] picture = r.getEmbeddedPicture();
            return picture == null ? null : scaledJpeg(picture, 512);
        } catch (Exception e) {
            return null;
        } finally {
            try { r.release(); } catch (Exception ignored) {}
        }
    }

    // ── Music folders (Storage Access Framework) ───────────────────
    @PluginMethod
    public void pickFolder(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(call, intent, "folderPicked");
    }

    @ActivityCallback
    private void folderPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Uri uri = resultUri(result);
        JSObject ret = new JSObject();
        if (uri == null) {
            ret.put("uri", (String) null);
            call.resolve(ret);
            return;
        }
        try {
            getContext().getContentResolver().takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } catch (SecurityException e) {
            call.reject("Android no permitió acceder a esa carpeta");
            return;
        }
        ret.put("uri", uri.toString());
        call.resolve(ret);
    }

    /** { uri } of a folder removed from the local library: its access is given back. */
    @PluginMethod
    public void forgetFolder(PluginCall call) {
        String tree = call.getString("uri");
        try {
            if (tree != null && tree.startsWith("content://")) {
                getContext().getContentResolver().releasePersistableUriPermission(Uri.parse(tree), Intent.FLAG_GRANT_READ_URI_PERMISSION);
            }
        } catch (Exception e) {
            // Already released or never granted: nothing to give back
        }
        call.resolve();
    }

    /** { uri } of a picked folder → the audio documents inside it (recursively). */
    @PluginMethod
    public void listFolderAudio(PluginCall call) {
        String tree = call.getString("uri");
        workPool.execute(() -> {
            JSArray files = new JSArray();
            try {
                Uri treeUri = Uri.parse(tree);
                boolean allowed = false;
                for (android.content.UriPermission perm : getContext().getContentResolver().getPersistedUriPermissions()) {
                    if (perm.isReadPermission() && perm.getUri().equals(treeUri)) allowed = true;
                }
                if (!allowed) {
                    JSObject ret = new JSObject();
                    ret.put("files", files);
                    ret.put("missing", true);
                    call.resolve(ret);
                    return;
                }
                listAudio(treeUri, files);
            } catch (Exception e) {
                Log.w(TAG, "Folder scan failed", e);
            }
            JSObject ret = new JSObject();
            ret.put("files", files);
            call.resolve(ret);
        });
    }

    /** Walks the tree with DocumentsContract queries (much faster than DocumentFile). */
    private void listAudio(Uri treeUri, JSArray out) {
        ContentResolver resolver = getContext().getContentResolver();
        Deque<Object[]> pending = new ArrayDeque<>();
        pending.add(new Object[] { DocumentsContract.getTreeDocumentId(treeUri), 0 });
        String[] columns = {
            DocumentsContract.Document.COLUMN_DOCUMENT_ID,
            DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            DocumentsContract.Document.COLUMN_MIME_TYPE
        };
        while (!pending.isEmpty() && out.length() < MAX_SCAN_FILES) {
            Object[] item = pending.poll();
            String parentId = (String) item[0];
            int depth = (Integer) item[1];
            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentId);
            try (android.database.Cursor c = resolver.query(children, columns, null, null, null)) {
                if (c == null) continue;
                while (c.moveToNext() && out.length() < MAX_SCAN_FILES) {
                    String id = c.getString(0);
                    String name = c.getString(1);
                    String mime = c.getString(2);
                    if (DocumentsContract.Document.MIME_TYPE_DIR.equals(mime)) {
                        if (depth < MAX_SCAN_DEPTH) pending.add(new Object[] { id, depth + 1 });
                    } else if (name != null && AUDIO_EXTENSIONS.contains(ChainsawWebViewClient.extension(name))
                        && (mime == null || mime.startsWith("audio/") || mime.equals("application/ogg") || mime.startsWith("video/"))) {
                        out.put(DocumentsContract.buildDocumentUriUsingTree(treeUri, id).toString());
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "Could not list a folder", e);
            }
        }
    }

    // ── Files picked or saved by the user ──────────────────────────
    /** Opens a document picker and returns the chosen text file: { name, text }. */
    @PluginMethod
    public void pickTextFile(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        startActivityForResult(call, intent, "textFilePicked");
    }

    @ActivityCallback
    private void textFilePicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Uri uri = resultUri(result);
        if (uri == null) {
            call.resolve(new JSObject());
            return;
        }
        long max = call.getLong("maxBytes", MAX_IMPORT_BYTES);
        workPool.execute(() -> {
            try {
                DocumentFile doc = DocumentFile.fromSingleUri(getContext(), uri);
                if (doc != null && doc.length() > max) throw new IOException("El archivo es demasiado grande");
                InputStream in = getContext().getContentResolver().openInputStream(uri);
                if (in == null) throw new IOException("No se pudo abrir el archivo");
                JSObject ret = new JSObject();
                ret.put("name", doc == null ? "archivo" : doc.getName());
                ret.put("text", decodeText(readBytes(in, max)));
                call.resolve(ret);
            } catch (Exception e) {
                call.reject(message(e, "No se pudo leer el archivo"));
            }
        });
    }

    /** Lets the user choose where to save a text file: { fileName, text } → { name }. */
    @PluginMethod
    public void saveTextFile(PluginCall call) {
        if (call.getString("text") == null) {
            call.reject("Sin datos");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("application/json");
        intent.putExtra(Intent.EXTRA_TITLE, call.getString("fileName", "chainsaw-music.json"));
        startActivityForResult(call, intent, "textFileCreated");
    }

    @ActivityCallback
    private void textFileCreated(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Uri uri = resultUri(result);
        if (uri == null) {
            call.resolve(new JSObject());
            return;
        }
        String text = call.getString("text");
        workPool.execute(() -> {
            try (OutputStream out = getContext().getContentResolver().openOutputStream(uri, "wt")) {
                if (out == null) throw new IOException("No se pudo crear el archivo");
                out.write(text.getBytes(StandardCharsets.UTF_8));
                DocumentFile doc = DocumentFile.fromSingleUri(getContext(), uri);
                JSObject ret = new JSObject();
                ret.put("name", doc == null ? uri.getLastPathSegment() : doc.getName());
                call.resolve(ret);
            } catch (Exception e) {
                call.reject(message(e, "No se pudo guardar el archivo"));
            }
        });
    }

    // ── Playlist covers ────────────────────────────────────────────
    @PluginMethod
    public void pickPlaylistCover(PluginCall call) {
        String playlistId = call.getString("playlistId");
        if (playlistId == null || !PLAYLIST_ID.matcher(playlistId).matches()) {
            call.reject("Playlist no válida");
            return;
        }
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("image/*");
        startActivityForResult(call, intent, "coverPicked");
    }

    @ActivityCallback
    private void coverPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Uri uri = resultUri(result);
        if (uri == null) {
            call.resolve(new JSObject());
            return;
        }
        String playlistId = call.getString("playlistId");
        workPool.execute(() -> {
            try {
                InputStream in = getContext().getContentResolver().openInputStream(uri);
                if (in == null) throw new IOException("No se pudo abrir la imagen");
                byte[] data = readBytes(in, MAX_COVER_BYTES);
                String type = ChainsawWebViewClient.imageType(data);
                if (type == null) throw new IOException("Ese archivo no es una imagen compatible");
                String ext = type.substring("image/".length()).replace("jpeg", "jpg");
                File dir = coversDir();
                dir.mkdirs();
                removeCoverFiles(playlistId);
                File dest = new File(dir, playlistId + "." + ext);
                try (OutputStream out = new FileOutputStream(dest)) {
                    out.write(data);
                }
                JSObject ret = new JSObject();
                ret.put("path", dest.getAbsolutePath());
                call.resolve(ret);
            } catch (IOException e) {
                call.reject(message(e, "No se pudo usar esa imagen"));
            }
        });
    }

    @PluginMethod
    public void removePlaylistCover(PluginCall call) {
        String playlistId = call.getString("playlistId");
        if (playlistId != null && PLAYLIST_ID.matcher(playlistId).matches()) removeCoverFiles(playlistId);
        call.resolve();
    }

    private void removeCoverFiles(String playlistId) {
        File[] files = coversDir().listFiles();
        if (files == null) return;
        for (File f : files) {
            if (f.getName().startsWith(playlistId + ".")) f.delete();
        }
    }

    // ── Playlist import from Spotify / Apple Music / Deezer ────────
    /** { url } → { url (final), status, text }. Only the import hosts, redirects included. */
    @PluginMethod
    public void fetchImport(PluginCall call) {
        String target = call.getString("url");
        workPool.execute(() -> {
            try {
                String current = target;
                for (int hop = 0; hop < 5; hop++) {
                    URL url = new URL(current);
                    if (!"https".equals(url.getProtocol()) || !IMPORT_HOST.matcher(url.getHost()).matches()) {
                        throw new IOException("El enlace llevó a otra página");
                    }
                    HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                    conn.setInstanceFollowRedirects(false);
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(30000);
                    conn.setRequestProperty("User-Agent", ChainsawWebViewClient.USER_AGENT);
                    conn.setRequestProperty("Accept-Language", "es-ES,es;q=0.9,en;q=0.8");
                    int status = conn.getResponseCode();
                    if (status >= 300 && status < 400 && conn.getHeaderField("Location") != null) {
                        current = new URL(url, conn.getHeaderField("Location")).toString();
                        conn.disconnect();
                        continue;
                    }
                    InputStream body = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                    String text = body == null ? "" : new String(readBytes(body, MAX_IMPORT_BYTES), StandardCharsets.UTF_8);
                    conn.disconnect();
                    JSObject ret = new JSObject();
                    ret.put("url", current);
                    ret.put("status", status);
                    ret.put("text", text);
                    call.resolve(ret);
                    return;
                }
                throw new IOException("Demasiadas redirecciones");
            } catch (Exception e) {
                call.reject(message(e, "No se pudo leer el enlace"));
            }
        });
    }

    // ── Full screen (hides the system bars) ────────────────────────
    @PluginMethod
    public void setFullscreen(PluginCall call) {
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        Activity activity = getActivity();
        if (activity == null) {
            call.resolve(result("enabled", false));
            return;
        }
        activity.runOnUiThread(() -> {
            Window window = activity.getWindow();
            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
            if (enabled) {
                controller.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
                controller.hide(WindowInsetsCompat.Type.systemBars());
            } else {
                controller.show(WindowInsetsCompat.Type.systemBars());
            }
            call.resolve(result("enabled", enabled));
        });
    }

    // ── Helpers ────────────────────────────────────────────────────
    private static JSObject result(String key, Object value) {
        JSObject ret = new JSObject();
        ret.put(key, value);
        return ret;
    }

    private static Uri resultUri(ActivityResult result) {
        if (result == null || result.getResultCode() != Activity.RESULT_OK || result.getData() == null) return null;
        return result.getData().getData();
    }

    private static String message(Throwable t, String fallback) {
        String m = t.getMessage();
        if (m == null || m.trim().isEmpty()) return fallback;
        // Python errors arrive as "Exception: text"
        int colon = m.indexOf(": ");
        return colon > 0 && colon < 40 && m.substring(0, colon).matches("[\\w.]+") ? m.substring(colon + 2) : m;
    }

    private static byte[] readBytes(InputStream in, long max) throws IOException {
        try (InputStream input = in) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = input.read(buf)) > 0) {
                out.write(buf, 0, n);
                if (out.size() > max) throw new IOException("El archivo es demasiado grande");
            }
            return out.toByteArray();
        }
    }

    /** UTF-16 with BOM (Apple Music .txt) or UTF-8, with or without BOM. */
    private static String decodeText(byte[] b) {
        if (b.length >= 2 && (b[0] & 0xFF) == 0xFF && (b[1] & 0xFF) == 0xFE) {
            return new String(b, 2, b.length - 2, Charset.forName("UTF-16LE"));
        }
        if (b.length >= 2 && (b[0] & 0xFF) == 0xFE && (b[1] & 0xFF) == 0xFF) {
            return new String(b, 2, b.length - 2, Charset.forName("UTF-16BE"));
        }
        if (b.length >= 3 && (b[0] & 0xFF) == 0xEF && (b[1] & 0xFF) == 0xBB && (b[2] & 0xFF) == 0xBF) {
            return new String(b, 3, b.length - 3, StandardCharsets.UTF_8);
        }
        return new String(b, StandardCharsets.UTF_8);
    }

    private static void copyFile(File from, File to) throws IOException {
        try (InputStream in = new FileInputStream(from); OutputStream out = new FileOutputStream(to)) {
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
        }
    }
}
