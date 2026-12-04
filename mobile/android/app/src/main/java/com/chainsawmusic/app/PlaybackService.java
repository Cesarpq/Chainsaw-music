package com.chainsawmusic.app;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.annotation.OptIn;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.ForwardingPlayer;
import androidx.media3.common.MediaItem;
import androidx.media3.common.Player;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.audio.AudioSink;
import androidx.media3.exoplayer.audio.DefaultAudioSink;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.session.MediaSession;
import androidx.media3.session.MediaSessionService;
import java.util.ArrayList;
import java.util.List;

/**
 * Plays the music natively (Media3 / ExoPlayer) in a foreground service, so it keeps
 * going smoothly with the screen off or other apps open, and shows the media
 * notification with lock screen, headset and Bluetooth controls.
 *
 * Two decks, like the desktop audio engine: while a song plays, the page sends the next
 * one ({@link #prepareNext}) and it is loaded ahead of time. At the end of the song the
 * service moves on by itself, without waiting for the page:
 *  - crossfade off: the next song is queued on the same deck and starts with no gap;
 *  - crossfade on: it waits, paused and silent, on the other deck, which fades in
 *    while the current one fades out.
 * The page learns about it through {@link Events#onAdvanced}.
 * "Next"/"previous" from the notification go to the page's queue.
 * Closing the app from the recent apps list stops the music.
 */
@OptIn(markerClass = UnstableApi.class)
public class PlaybackService extends MediaSessionService {

    /** Implemented by ChainsawPlugin. Called on the main thread. */
    interface Events {
        void onState();
        void onAdvanced(String nextId, int loadId);
        void onCommand(String command);
    }

    private static volatile PlaybackService instance;
    static volatile Events events;
    private static final List<Runnable> pending = new ArrayList<>();

    // Settings the page may change before the service exists
    static volatile float speed = 1f;
    static volatile float volume = 0.85f;
    static volatile long crossfadeMs = 0;

    private final ExoPlayer[] decks = new ExoPlayer[2];
    private final EqualizerProcessor[] levels = new EqualizerProcessor[2]; // also measure silence
    private final NormalizerProcessor[] normalizers = new NormalizerProcessor[2];
    private int silenceHandledFor = -1; // loadId whose silent ending was already skipped
    private int active = 0;
    private MediaSession session;
    private final Handler main = new Handler(Looper.getMainLooper());

    /** Increases with every song the player starts; the page ignores older states. */
    private int loadId = 0;
    private MediaItem nextItem;
    private String nextId;
    private boolean nextOnOtherDeck;
    private boolean skipping;

    // Running crossfade
    private ExoPlayer fadeFrom;
    private ExoPlayer fadeTo;
    private long fadeStart;
    private long fadeDuration;
    private float sleepFactor = 1f;

    /** Runs {@code task} on the main thread once the service and its decks exist. */
    static void whenReady(Context context, Runnable task) {
        new Handler(Looper.getMainLooper()).post(() -> {
            if (instance != null) {
                task.run();
                return;
            }
            pending.add(task);
            context.startService(new Intent(context, PlaybackService.class));
        });
    }

    static @Nullable PlaybackService get() {
        return instance;
    }

    ExoPlayer activePlayer() {
        return decks[active];
    }

    int loadId() {
        return loadId;
    }

    // ── Setup ──────────────────────────────────────────────────────
    @Override
    public void onCreate() {
        super.onCreate();
        for (int i = 0; i < decks.length; i++) {
            levels[i] = new EqualizerProcessor();
            normalizers[i] = new NormalizerProcessor();
            decks[i] = buildDeck(normalizers[i], levels[i]);
            final int deck = i;
            decks[i].addListener(new Player.Listener() {
                @Override
                public void onEvents(@NonNull Player player, @NonNull Player.Events ev) {
                    if (deck == active) notifyState();
                    if (deck == active && player.isPlaying()) startTicker();
                }

                @Override
                public void onMediaItemTransition(@Nullable MediaItem item, int reason) {
                    if (deck != active || decks[deck].getCurrentMediaItemIndex() == 0) return;
                    normalizers[deck].newSong(); // the queued song began: measure its loudness
                    // The queued next song began on this deck: drop the finished one
                    main.post(() -> {
                        ExoPlayer p = decks[deck];
                        while (p.getMediaItemCount() > 1 && p.getCurrentMediaItemIndex() > 0) p.removeMediaItem(0);
                    });
                    if (skipping) { // skipToPrepared already updated the state
                        skipping = false;
                        return;
                    }
                    String id = nextId;
                    nextItem = null;
                    nextId = null;
                    loadId++;
                    advanced(id);
                }
            });
        }

        Intent open = new Intent(this, MainActivity.class)
            .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openApp = PendingIntent.getActivity(this, 0, open,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        session = new MediaSession.Builder(this, sessionPlayer(decks[active]))
            .setSessionActivity(openApp)
            .build();
        addSession(session);
        setActiveDeck(0);

        instance = this;
        List<Runnable> tasks = new ArrayList<>(pending);
        pending.clear();
        for (Runnable task : tasks) task.run();
    }

    private ExoPlayer buildDeck(final NormalizerProcessor normalizer, final EqualizerProcessor eq) {
        // Each deck has its own effect processors; their settings are shared (AudioEffects)
        final ReverbProcessor reverb = new ReverbProcessor();
        DefaultRenderersFactory renderers = new DefaultRenderersFactory(this) {
            @Override
            protected AudioSink buildAudioSink(@NonNull Context context, boolean enableFloatOutput, boolean enableAudioTrackPlaybackParams) {
                return new DefaultAudioSink.Builder(context)
                    .setAudioProcessors(new AudioProcessor[] { normalizer, eq, reverb })
                    .setEnableFloatOutput(false)
                    .setEnableAudioTrackPlaybackParams(enableAudioTrackPlaybackParams)
                    .build();
            }
        };
        // YouTube's stream servers expect a browser; local files and picked folders
        // (content://) go through the default data source
        DefaultHttpDataSource.Factory http = new DefaultHttpDataSource.Factory()
            .setUserAgent(ChainsawWebViewClient.USER_AGENT)
            .setConnectTimeoutMs(15000)
            .setReadTimeoutMs(30000)
            .setAllowCrossProtocolRedirects(false);
        ExoPlayer p = new ExoPlayer.Builder(this, renderers)
            .setMediaSourceFactory(new DefaultMediaSourceFactory(new DefaultDataSource.Factory(this, http)))
            .setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                .build(), false) // audio focus is handled by the deck that plays (see below)
            .setHandleAudioBecomingNoisy(true) // pause when headphones are unplugged
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build();
        p.setPlaybackSpeed(speed);
        p.setVolume(volume);
        return p;
    }

    /** The session (notification, lock screen) controls the active deck. */
    private Player sessionPlayer(ExoPlayer deck) {
        return new ForwardingPlayer(deck) {
            @Override
            public Player.Commands getAvailableCommands() {
                return super.getAvailableCommands().buildUpon()
                    .addAll(COMMAND_SEEK_TO_NEXT, COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
                        COMMAND_SEEK_TO_PREVIOUS, COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
                    .build();
            }

            @Override
            public boolean isCommandAvailable(int command) {
                return command == COMMAND_SEEK_TO_NEXT || command == COMMAND_SEEK_TO_NEXT_MEDIA_ITEM
                    || command == COMMAND_SEEK_TO_PREVIOUS || command == COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM
                    || super.isCommandAvailable(command);
            }

            @Override public void seekToNext() { command("next"); }
            @Override public void seekToNextMediaItem() { command("next"); }
            @Override public void seekToPrevious() { command("prev"); }
            @Override public void seekToPreviousMediaItem() { command("prev"); }
        };
    }

    /** Only the deck that plays holds audio focus (calls and other apps pause it). */
    private void setActiveDeck(int index) {
        active = index;
        AudioAttributes attrs = new AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build();
        decks[active].setAudioAttributes(attrs, true);
        decks[1 - active].setAudioAttributes(attrs, false);
        session.setPlayer(sessionPlayer(decks[active]));
    }

    // ── Playback ───────────────────────────────────────────────────
    /** Plays a song now, replacing whatever was playing or prepared. Returns its loadId. */
    int load(MediaItem item, long startMs, boolean autoplay) {
        finishFade();
        clearNext();
        ExoPlayer p = decks[active];
        normalizers[active].newSong();
        p.setMediaItem(item, Math.max(0, startMs));
        p.prepare();
        p.setVolume(volume * sleepFactor);
        p.setPlayWhenReady(autoplay);
        loadId++;
        notifyState();
        return loadId;
    }

    /** The song that should follow the current one, loaded now so it starts instantly. */
    void prepareNext(MediaItem item, String id) {
        clearNext();
        nextItem = item;
        nextId = id;
        placeNext();
    }

    void clearNext() {
        if (nextItem == null) return;
        ExoPlayer p = decks[active];
        int current = p.getCurrentMediaItemIndex();
        while (p.getMediaItemCount() > current + 1) p.removeMediaItem(p.getMediaItemCount() - 1);
        if (nextOnOtherDeck && fadeTo == null) {
            ExoPlayer other = decks[1 - active];
            other.stop();
            other.clearMediaItems();
        }
        nextItem = null;
        nextId = null;
        nextOnOtherDeck = false;
    }

    private void placeNext() {
        if (nextItem == null) return;
        if (crossfadeMs > 0) {
            ExoPlayer other = decks[1 - active];
            normalizers[1 - active].newSong();
            other.setVolume(0f);
            other.setPlayWhenReady(false);
            other.setMediaItem(nextItem);
            other.prepare();
            nextOnOtherDeck = true;
        } else {
            decks[active].addMediaItem(nextItem);
            nextOnOtherDeck = false;
        }
    }

    void setCrossfade(long ms) {
        crossfadeMs = Math.max(0, ms);
        if (nextItem != null) {
            MediaItem item = nextItem;
            String id = nextId;
            clearNext();
            nextItem = item;
            nextId = id;
            placeNext();
        }
    }

    /** "Next" pressed for the song already prepared: start it right away. Returns its loadId, or -1. */
    int skipToPrepared(String id) {
        if (nextItem == null || id == null || !id.equals(nextId)) return -1;
        finishFade();
        if (nextOnOtherDeck) {
            ExoPlayer from = decks[active];
            ExoPlayer to = decks[1 - active];
            from.stop();
            from.clearMediaItems();
            setActiveDeck(1 - active);
            to.setVolume(volume * sleepFactor);
            to.play();
            nextItem = null;
            nextId = null;
            nextOnOtherDeck = false;
            loadId++;
        } else {
            skipping = true;
            nextItem = null;
            nextId = null;
            loadId++;
            decks[active].seekToNextMediaItem(); // the finished song is dropped in onMediaItemTransition
            decks[active].play();
        }
        notifyState();
        return loadId;
    }

    void play() {
        ExoPlayer p = decks[active];
        if (p.getPlaybackState() == Player.STATE_IDLE) p.prepare(); // e.g. after a failed stream
        if (p.getPlaybackState() == Player.STATE_ENDED) p.seekTo(0);
        p.play();
    }

    void pause() {
        finishFade(); // pausing mid-fade must not leave the old song playing underneath
        decks[active].pause();
    }

    void seek(long ms) {
        decks[active].seekTo(Math.max(0, ms));
    }

    void applyVolume() {
        if (fadeTo != null) return; // the fade sets both decks
        decks[active].setVolume(volume * sleepFactor);
    }

    void setSleepFactor(float factor) {
        sleepFactor = Math.max(0f, Math.min(1f, factor));
        applyVolume();
    }

    void applySpeed() {
        for (ExoPlayer p : decks) p.setPlaybackSpeed(speed);
    }

    // ── Crossfade ──────────────────────────────────────────────────
    private final Runnable ticker = new Runnable() {
        private int count;

        @Override
        public void run() {
            ExoPlayer p = decks[active];
            if (fadeTo != null) stepFade();
            else if (!maybeSkipSilentEnding(p)) maybeStartFade(p);
            if (++count % 2 == 0) notifyState(); // the page's progress bar, twice a second
            if (p.isPlaying() || fadeTo != null) main.postDelayed(this, 250);
        }
    };

    private void startTicker() {
        main.removeCallbacks(ticker);
        main.postDelayed(ticker, 250);
    }

    private void maybeStartFade(ExoPlayer p) {
        if (!nextOnOtherDeck || nextItem == null || crossfadeMs <= 0 || !p.isPlaying()) return;
        long duration = p.getDuration();
        if (duration == C.TIME_UNSET || duration <= 0) return;
        long remaining = (long) ((duration - p.getCurrentPosition()) / Math.max(0.25f, speed));
        if (remaining > crossfadeMs || remaining <= 0) return;

        startFade(p, remaining);
    }

    private boolean startFade(ExoPlayer p, long durationMs) {
        ExoPlayer to = decks[1 - active];
        if (to.getPlaybackState() == Player.STATE_IDLE) return false; // the next stream failed to load
        fadeFrom = p;
        fadeTo = to;
        fadeStart = SystemClock.elapsedRealtime();
        fadeDuration = Math.max(250, durationMs);
        String id = nextId;
        nextItem = null;
        nextId = null;
        nextOnOtherDeck = false;
        to.setVolume(0f);
        to.play();
        setActiveDeck(1 - active);
        loadId++;
        advanced(id);
        return true;
    }

    /**
     * Many songs end with seconds of silence. In the last 20 s, once the audio has been
     * silent for 1.5 s, the song is treated as finished: the next one starts (or fades
     * in), or the end is reported to the page when nothing is prepared.
     */
    private boolean maybeSkipSilentEnding(ExoPlayer p) {
        if (!p.isPlaying() || silenceHandledFor == loadId) return false;
        long duration = p.getDuration();
        long position = p.getCurrentPosition();
        if (duration == C.TIME_UNSET || duration <= 0 || position < 30000) return false;
        if (duration - position > 20000) return false;
        if (levels[active].silentMillis() < 1500) return false;

        silenceHandledFor = loadId;
        if (nextOnOtherDeck && nextItem != null) {
            // Nothing left to hear from this song: the next one fades in on its own
            return startFade(p, crossfadeMs > 0 ? Math.min(crossfadeMs, 2000) : 250);
        }
        if (p.getCurrentMediaItemIndex() + 1 < p.getMediaItemCount()) {
            p.seekToNextMediaItem(); // reported as an automatic advance by the deck listener
            return true;
        }
        p.seekTo(duration); // nothing prepared: let the page pick the next song now
        return true;
    }

    private void stepFade() {
        float t = Math.min(1f, (SystemClock.elapsedRealtime() - fadeStart) / (float) fadeDuration);
        float v = volume * sleepFactor;
        fadeFrom.setVolume(v * (1f - t));
        fadeTo.setVolume(v * t);
        if (t >= 1f) finishFade();
    }

    private void finishFade() {
        if (fadeTo == null) return;
        fadeFrom.stop();
        fadeFrom.clearMediaItems();
        fadeTo.setVolume(volume * sleepFactor);
        fadeFrom = null;
        fadeTo = null;
    }

    // ── Events to the page ─────────────────────────────────────────
    private void notifyState() {
        Events e = events;
        if (e != null) e.onState();
    }

    private void advanced(String id) {
        Events e = events;
        if (e != null) e.onAdvanced(id, loadId);
        notifyState();
    }

    private void command(String c) {
        Events e = events;
        if (e != null) main.post(() -> e.onCommand(c));
    }

    @Nullable
    @Override
    public MediaSession onGetSession(@NonNull MediaSession.ControllerInfo controllerInfo) {
        return session;
    }

    /** Swiping the app away from the recent apps stops the music and the service. */
    @Override
    public void onTaskRemoved(@Nullable Intent rootIntent) {
        stopEverything();
    }

    void stopEverything() {
        main.removeCallbacks(ticker);
        fadeFrom = null;
        fadeTo = null;
        nextItem = null;
        nextId = null;
        for (ExoPlayer p : decks) {
            if (p == null) continue;
            p.pause();
            p.stop();
            p.clearMediaItems();
        }
        stopSelf();
    }

    @Override
    public void onDestroy() {
        instance = null;
        main.removeCallbacks(ticker);
        if (session != null) {
            session.release();
            session = null;
        }
        for (int i = 0; i < decks.length; i++) {
            if (decks[i] != null) decks[i].release();
            decks[i] = null;
        }
        super.onDestroy();
    }
}
