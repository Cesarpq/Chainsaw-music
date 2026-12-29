package com.chainsawmusic.app;

import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.media.AudioManager;
import android.os.Handler;
import android.os.Looper;
import android.net.Uri;
import android.os.Bundle;
import android.os.SystemClock;
import android.util.Pair;
import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.annotation.OptIn;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.ForwardingPlayer;
import androidx.media3.common.MediaItem;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.audio.AudioFocusRequestCompat;
import androidx.media3.common.audio.AudioManagerCompat;
import androidx.media3.common.audio.AudioProcessor;
import androidx.media3.common.util.UnstableApi;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.DefaultRenderersFactory;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.audio.AudioSink;
import androidx.media3.exoplayer.audio.DefaultAudioSink;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.session.CommandButton;
import androidx.media3.session.LibraryResult;
import androidx.media3.session.MediaController;
import androidx.media3.session.MediaLibraryService;
import androidx.media3.session.MediaSession;
import androidx.media3.session.SessionCommand;
import androidx.media3.session.SessionCommands;
import androidx.media3.session.SessionError;
import androidx.media3.session.SessionResult;
import androidx.media3.session.SessionToken;
import com.google.common.collect.ImmutableList;
import com.google.common.util.concurrent.Futures;
import com.google.common.util.concurrent.ListenableFuture;
import com.google.common.util.concurrent.ListeningExecutorService;
import com.google.common.util.concurrent.MoreExecutors;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.Executors;
import org.json.JSONObject;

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
public class PlaybackService extends MediaLibraryService {

    /** Implemented by ChainsawPlugin. Called on the main thread. */
    interface Events {
        void onState();
        void onAdvanced(String nextId, int loadId);
        void onCommand(String command);
        /** A song of the car's queue started: the page shows it and counts it. */
        void onCarTrack(String songJson, int loadId, boolean takeover);
    }

    private static volatile PlaybackService instance;
    static volatile Events events;
    private static final List<Runnable> pending = new ArrayList<>();
    /** The app's own connection to the session: it keeps the service bound while in use. */
    private static ListenableFuture<MediaController> connection;

    // Settings the page may change before the service exists
    static volatile float speed = 1f;
    static volatile float volume = 0.85f;
    static volatile long crossfadeMs = 0;
    /** The app is on screen: the page's progress bar is updated twice a second, else every 5 s. */
    static volatile boolean pageVisible = true;

    // Shuffle and repeat buttons of the notification. The page owns the queue, so it owns
    // these modes too: the buttons ask it to change them and it reports them back
    // (setModes), which updates the icons.
    private static final SessionCommand CMD_SHUFFLE = new SessionCommand("chainsaw.SHUFFLE", Bundle.EMPTY);
    private static final SessionCommand CMD_REPEAT = new SessionCommand("chainsaw.REPEAT", Bundle.EMPTY);
    static volatile boolean shuffle = false;
    static volatile String repeat = "none"; // "none" | "all" | "one", as in app.js

    private final ExoPlayer[] decks = new ExoPlayer[2];
    private final EqualizerProcessor[] levels = new EqualizerProcessor[2]; // also measure silence
    private final NormalizerProcessor[] normalizers = new NormalizerProcessor[2];
    private int silenceHandledFor = -1; // loadId whose silent ending was already skipped
    private int active = 0;
    private MediaLibrarySession session;

    // ── Android Auto / media browsers ──────────────────────────────
    // A car opens the service without the page, so a song chosen there plays from a queue
    // kept here (see startCarQueue). While it is active the page's own "next song" is
    // ignored; the page takes over again as soon as it loads a song itself.
    private CarLibrary carLibrary;
    private final ListeningExecutorService carPool = MoreExecutors.listeningDecorator(Executors.newSingleThreadExecutor());
    private List<JSONObject> carSongs;     // null: the page drives playback
    private int carIndex;
    private int carToken;                  // a newer choice cancels slower stream lookups
    @Nullable private String currentId;    // song playing now, as the page names it
    private boolean carLoading;            // the first song's stream is being found
    private static final String CAR_NEXT_PREFIX = "car:";
    private final Handler main = new Handler(Looper.getMainLooper());

    // ── Going on without the page ──────────────────────────────────
    // Android may slow down or freeze the page in the background. The page therefore
    // sends the songs that follow the current one (setUpcoming); when it does not answer a
    // "next" from the notification, or a song ends with nothing prepared, the service
    // plays them by itself as its own queue (as for Android Auto) and the page shows them.
    private List<JSONObject> upcoming = Collections.emptyList();
    /** The service's own queue holds the page's upcoming songs (not a queue chosen in the car). */
    private boolean carTakeover;
    private boolean commandAnswered = true;
    private static final long PAGE_ANSWER_MS = 3000;
    // The page answers the end of a song at once when it is running, so a short wait is enough
    private static final long ENDED_TAKEOVER_MS = 2500;

    // ── Audio focus ────────────────────────────────────────────────
    // Handled here instead of by ExoPlayer so that the music also pauses (not only gets
    // quieter) when another app plays something short, like a video, and comes back after.
    private AudioManager audioManager;
    private AudioFocusRequestCompat focusRequest;
    private boolean hasFocus;
    private boolean resumeOnFocusGain;
    /** Lower while a notification or navigation prompt plays over the music. */
    private float duck = 1f;
    private static final float DUCK_LEVEL = 0.2f;

    /** The volume the playing deck should have now. */
    private float level() {
        return volume * sleepFactor * duck;
    }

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
    private long fadePausedAt; // a crossfade paused for a call (see pauseKeepingFade), else 0
    private float sleepFactor = 1f;

    /** Runs {@code task} on the main thread once the service and its decks exist. */
    static void whenReady(Context context, Runnable task) {
        new Handler(Looper.getMainLooper()).post(() -> {
            if (instance != null) {
                task.run();
                return;
            }
            pending.add(task);
            connect(context.getApplicationContext());
        });
    }

    /**
     * Creates the service. Binding to it through a MediaController is allowed from the
     * background (startService is not on Android 8+, e.g. when the page asks for the next
     * song with the screen off after the system stopped an idle service) and keeps it
     * alive while the app uses it. Main thread only.
     */
    private static void connect(Context context) {
        if (connection != null && connection.isDone() && !isConnected(connection)) {
            MediaController.releaseFuture(connection);
            connection = null;
        }
        if (connection == null) {
            SessionToken token = new SessionToken(context, new ComponentName(context, PlaybackService.class));
            connection = new MediaController.Builder(context, token).buildAsync();
        }
        try {
            context.startService(new Intent(context, PlaybackService.class));
        } catch (IllegalStateException | SecurityException e) {
            // Not allowed in the background: the binding above creates the service
        }
    }

    private static boolean isConnected(ListenableFuture<MediaController> future) {
        try {
            return future.get().isConnected();
        } catch (Exception e) {
            return false;
        }
    }

    private static void disconnect() {
        if (connection != null) {
            MediaController.releaseFuture(connection);
            connection = null;
        }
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
                    if (deck == active && ev.contains(Player.EVENT_PLAY_WHEN_READY_CHANGED)) syncFocus(player);
                }

                // A song ended with nothing prepared after it: the page picks the next one,
                // or the service does if the page doesn't (see continueWithoutPage)
                @Override
                public void onPlaybackStateChanged(int state) {
                    if (deck == active && state == Player.STATE_ENDED && carSongs == null && nextItem == null) {
                        watchForPage(ENDED_TAKEOVER_MS);
                    }
                }

                // A song of the car's queue that fails (e.g. an expired stream) is skipped here:
                // the page does not handle the car's songs
                @Override
                public void onPlayerError(@NonNull PlaybackException error) {
                    if (deck == active && carSongs != null) main.post(() -> loadCarSong(carIndex + 1, 0, 0));
                    else if (deck == active) watchForPage(ENDED_TAKEOVER_MS);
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
        carLibrary = new CarLibrary(this);
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        focusRequest = new AudioFocusRequestCompat.Builder(AudioManagerCompat.AUDIOFOCUS_GAIN)
            .setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                .build())
            // Notifications only lower the music for a moment; calls, voice notes and videos
            // (which ask for the sound to themselves) pause it until they finish
            .setWillPauseWhenDucked(false)
            .setOnAudioFocusChangeListener(this::onFocusChange, main)
            .build();
        session = new MediaLibrarySession.Builder(this, sessionPlayer(decks[active]), libraryCallback)
            .setSessionActivity(openApp)
            .build();
        addSession(session);
        session.setMediaButtonPreferences(modeButtons());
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
                .build(), false) // audio focus is handled by the service (see requestFocus)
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

            @Override public void seekToNext() { nextFromSession(); }
            @Override public void seekToNextMediaItem() { nextFromSession(); }
            @Override public void seekToPrevious() { previousFromSession(); }
            @Override public void seekToPreviousMediaItem() { previousFromSession(); }

            // Songs chosen in Android Auto (or another media browser) arrive here as
            // library items without a stream: they become the service's own queue
            @Override public void setMediaItems(@NonNull List<MediaItem> items) { startCarQueue(items, 0, 0); }
            @Override public void setMediaItems(@NonNull List<MediaItem> items, boolean resetPosition) { startCarQueue(items, 0, 0); }
            @Override public void setMediaItems(@NonNull List<MediaItem> items, int startIndex, long startPositionMs) {
                startCarQueue(items, startIndex, startPositionMs == C.TIME_UNSET ? 0 : startPositionMs);
            }
            @Override public void setMediaItem(@NonNull MediaItem item) { startCarQueue(Collections.singletonList(item), 0, 0); }
            @Override public void setMediaItem(@NonNull MediaItem item, long startPositionMs) { startCarQueue(Collections.singletonList(item), 0, startPositionMs); }
            @Override public void setMediaItem(@NonNull MediaItem item, boolean resetPosition) { startCarQueue(Collections.singletonList(item), 0, 0); }
            @Override public void addMediaItems(@NonNull List<MediaItem> items) { appendToCarQueue(items); }
            @Override public void addMediaItems(int index, @NonNull List<MediaItem> items) { appendToCarQueue(items); }
            @Override public void addMediaItem(@NonNull MediaItem item) { appendToCarQueue(Collections.singletonList(item)); }
            @Override public void addMediaItem(int index, @NonNull MediaItem item) { appendToCarQueue(Collections.singletonList(item)); }

            // After choosing a song the session asks to prepare and play at once; the old
            // song must not resume meanwhile (loadCarSong starts the new one by itself)
            @Override public void prepare() { if (!carLoading) super.prepare(); }
            @Override public void play() { if (!carLoading) super.play(); }
        };
    }

    // ── Shuffle / repeat buttons ───────────────────────────────────
    private static ImmutableList<CommandButton> modeButtons() {
        CommandButton shuffleButton = new CommandButton.Builder(shuffle ? CommandButton.ICON_SHUFFLE_ON : CommandButton.ICON_SHUFFLE_OFF)
            .setSessionCommand(CMD_SHUFFLE)
            .setDisplayName(shuffle ? "Aleatorio: activado" : "Aleatorio: desactivado")
            .setSlots(CommandButton.SLOT_OVERFLOW)
            .build();
        int repeatIcon = "one".equals(repeat) ? CommandButton.ICON_REPEAT_ONE
            : "all".equals(repeat) ? CommandButton.ICON_REPEAT_ALL : CommandButton.ICON_REPEAT_OFF;
        String repeatName = "one".equals(repeat) ? "Repetir: esta canción"
            : "all".equals(repeat) ? "Repetir: la lista" : "Repetir: desactivado";
        CommandButton repeatButton = new CommandButton.Builder(repeatIcon)
            .setSessionCommand(CMD_REPEAT)
            .setDisplayName(repeatName)
            .setSlots(CommandButton.SLOT_OVERFLOW)
            .build();
        return ImmutableList.of(shuffleButton, repeatButton);
    }

    /** The page's shuffle and repeat modes changed (or were pressed here). Main thread. */
    void setModes(boolean shuffleOn, String repeatMode) {
        shuffle = shuffleOn;
        repeat = "all".equals(repeatMode) || "one".equals(repeatMode) ? repeatMode : "none";
        if (session != null) session.setMediaButtonPreferences(modeButtons());
    }

    // ── Library for Android Auto ───────────────────────────────────
    private final MediaLibrarySession.Callback libraryCallback = new MediaLibrarySession.Callback() {
        // Every controller (notification, lock screen, Android Auto) gets the shuffle and
        // repeat buttons
        @NonNull
        @Override
        public MediaSession.ConnectionResult onConnect(@NonNull MediaSession session,
                @NonNull MediaSession.ControllerInfo controller) {
            SessionCommands commands = MediaSession.ConnectionResult.DEFAULT_SESSION_AND_LIBRARY_COMMANDS.buildUpon()
                .add(CMD_SHUFFLE)
                .add(CMD_REPEAT)
                .build();
            return new MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                .setAvailableSessionCommands(commands)
                .setMediaButtonPreferences(modeButtons())
                .build();
        }

        // The new mode shows at once; the page applies it (now, or as soon as Android lets
        // it run again if it was paused in the background) and confirms it with setModes
        @NonNull
        @Override
        public ListenableFuture<SessionResult> onCustomCommand(@NonNull MediaSession session,
                @NonNull MediaSession.ControllerInfo controller, @NonNull SessionCommand customCommand,
                @NonNull Bundle args) {
            if (CMD_SHUFFLE.customAction.equals(customCommand.customAction)) {
                setModes(!shuffle, repeat);
                command(shuffle ? "shuffle:on" : "shuffle:off");
            } else if (CMD_REPEAT.customAction.equals(customCommand.customAction)) {
                String next = "none".equals(repeat) ? "all" : "all".equals(repeat) ? "one" : "none";
                setModes(shuffle, next);
                command("repeat:" + next);
            } else {
                return Futures.immediateFuture(new SessionResult(SessionError.ERROR_NOT_SUPPORTED));
            }
            return Futures.immediateFuture(new SessionResult(SessionResult.RESULT_SUCCESS));
        }

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<MediaItem>> onGetLibraryRoot(@NonNull MediaLibrarySession session,
                @NonNull MediaSession.ControllerInfo browser, @Nullable LibraryParams params) {
            return Futures.immediateFuture(LibraryResult.ofItem(carLibrary.root(), params));
        }

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> onGetChildren(@NonNull MediaLibrarySession session,
                @NonNull MediaSession.ControllerInfo browser, @NonNull String parentId, int page, int pageSize,
                @Nullable LibraryParams params) {
            return carPool.submit(() -> {
                List<MediaItem> all = carLibrary.children(parentId);
                int from = Math.max(0, page) * Math.max(1, pageSize);
                int to = Math.min(all.size(), from + Math.max(1, pageSize));
                List<MediaItem> slice = from >= all.size() ? Collections.emptyList() : all.subList(from, to);
                return LibraryResult.ofItemList(ImmutableList.copyOf(slice), params);
            });
        }

        @NonNull
        @Override
        public ListenableFuture<LibraryResult<MediaItem>> onGetItem(@NonNull MediaLibrarySession session,
                @NonNull MediaSession.ControllerInfo browser, @NonNull String mediaId) {
            return carPool.submit(() -> {
                MediaItem item = carLibrary.item(mediaId);
                return item != null ? LibraryResult.ofItem(item, null) : LibraryResult.ofError(SessionError.ERROR_BAD_VALUE);
            });
        }

        // Items keep their library id; startCarQueue finds their streams
        @NonNull
        @Override
        public ListenableFuture<List<MediaItem>> onAddMediaItems(@NonNull MediaSession mediaSession,
                @NonNull MediaSession.ControllerInfo controller, @NonNull List<MediaItem> mediaItems) {
            return Futures.immediateFuture(mediaItems);
        }

        // One song chosen in the car: the rest of its list follows it
        @NonNull
        @Override
        public ListenableFuture<MediaSession.MediaItemsWithStartPosition> onSetMediaItems(@NonNull MediaSession mediaSession,
                @NonNull MediaSession.ControllerInfo controller, @NonNull List<MediaItem> mediaItems, int startIndex,
                long startPositionMs) {
            return carPool.submit(() -> {
                if (mediaItems.size() == 1) {
                    Pair<List<MediaItem>, Integer> list = carLibrary.listOf(mediaItems.get(0).mediaId);
                    if (list != null) return new MediaSession.MediaItemsWithStartPosition(list.first, list.second, startPositionMs);
                }
                return new MediaSession.MediaItemsWithStartPosition(mediaItems, startIndex, startPositionMs);
            });
        }

        // "Play" from the car or a headset with nothing loaded: the last session's queue
        @NonNull
        @Override
        public ListenableFuture<MediaSession.MediaItemsWithStartPosition> onPlaybackResumption(@NonNull MediaSession mediaSession,
                @NonNull MediaSession.ControllerInfo controller) {
            return carPool.submit(() -> {
                Object[] last = carLibrary.lastPlayback();
                if (last == null) throw new IllegalStateException("Nothing to resume");
                @SuppressWarnings("unchecked") List<MediaItem> items = (List<MediaItem>) last[0];
                return new MediaSession.MediaItemsWithStartPosition(items, (Integer) last[1], (Long) last[2]);
            });
        }
    };

    // ── The service's own queue (songs chosen in the car) ──────────
    boolean inCarQueue() {
        return carSongs != null;
    }

    /** The page loaded a song itself: it drives playback again. */
    void leaveCarQueue() {
        carLoading = false;
        if (carSongs == null) return;
        carSongs = null;
        carToken++;
    }

    private void startCarQueue(List<MediaItem> items, int startIndex, long startMs) {
        List<JSONObject> songs = new ArrayList<>();
        int index = 0;
        for (int i = 0; i < items.size(); i++) {
            JSONObject song = songOf(items.get(i));
            if (song == null) continue;
            if (i == startIndex) index = songs.size();
            songs.add(song);
        }
        if (songs.isEmpty()) return;
        finishFade();
        clearNext();
        decks[active].stop();
        decks[active].clearMediaItems();
        carSongs = songs;
        carTakeover = false;
        carLoading = true;
        loadCarSong(index, Math.max(0, startMs), 0);
    }

    private void appendToCarQueue(List<MediaItem> items) {
        if (carSongs == null) {
            startCarQueue(items, 0, 0);
            return;
        }
        for (MediaItem item : items) {
            JSONObject song = songOf(item);
            if (song != null) carSongs.add(song);
        }
        if (nextItem == null) prepareCarNext();
    }

    @Nullable
    private JSONObject songOf(MediaItem item) {
        try {
            String json = item.mediaMetadata.extras != null ? item.mediaMetadata.extras.getString("songJson") : null;
            if (json != null) return new JSONObject(json);
        } catch (Exception ignored) {}
        return item.mediaId.isEmpty() ? null : carLibrary.song(item.mediaId);
    }

    /** Finds the song's stream (off the main thread) and plays it; unplayable songs are skipped. */
    private void loadCarSong(int index, long startMs, int skipped) {
        List<JSONObject> songs = carSongs;
        if (songs == null || index < 0 || index >= songs.size() || skipped > 5) {
            carLoading = false; // nothing playable
            return;
        }
        final int token = ++carToken;
        JSONObject song = songs.get(index);
        carPool.execute(() -> {
            Uri uri = carLibrary.playableUri(song);
            main.post(() -> {
                if (token != carToken || carSongs != songs) return;
                if (uri == null) {
                    loadCarSong(index + 1, 0, skipped + 1);
                    return;
                }
                carIndex = index;
                carLoading = false;
                load(carItem(song, uri), startMs, true);
                notifyCarTrack();
                prepareCarNext();
            });
        });
    }

    /** The song after the current one is loaded ahead, as the page does (gapless / crossfade). */
    private void prepareCarNext() {
        List<JSONObject> songs = carSongs;
        int next = carIndex + 1;
        if (songs == null || next >= songs.size()) return;
        final int token = carToken;
        JSONObject song = songs.get(next);
        carPool.execute(() -> {
            Uri uri = carLibrary.playableUri(song);
            main.post(() -> {
                if (token != carToken || carSongs != songs || uri == null || carIndex + 1 != next) return;
                prepareNext(carItem(song, uri), CAR_NEXT_PREFIX + next);
            });
        });
    }

    private static MediaItem carItem(JSONObject song, Uri uri) {
        return new MediaItem.Builder().setUri(uri).setMediaMetadata(CarLibrary.metadata(song)).build();
    }

    // ── Next / previous from the notification, lock screen or headset ──
    // While the music is paused the service is no longer in the foreground and Android
    // may freeze the page, so a command sent to it would wait until playback resumed.
    // The service therefore moves on by itself when it can, and otherwise plays silently
    // for a moment so the page runs and can answer.

    private static final long WAKE_PAGE_MS = 4000;

    private void nextFromSession() {
        String id = nextId;
        if (nextItem != null && skipToPrepared(id) >= 0) {
            ExoPlayer p = decks[active];
            p.setVolume(level());
            p.play();
            advanced(id); // the page follows as after a song that ended
            return;
        }
        if (carSongs != null) { // the car's queue: the next stream is still being found
            if (carIndex + 1 < carSongs.size()) loadCarSong(carIndex + 1, 0, 0);
            return;
        }
        wakePageFor("next");
    }

    private void previousFromSession() {
        ExoPlayer p = decks[active];
        if (p.getCurrentPosition() > 3000) { // same rule as the page: restart the song
            p.seekTo(0);
            return;
        }
        if (carSongs != null) {
            if (carIndex > 0) loadCarSong(carIndex - 1, 0, 0);
            else p.seekTo(0);
            return;
        }
        wakePageFor("prev");
    }

    private void wakePageFor(String c) {
        ExoPlayer p = decks[active];
        if ("next".equals(c)) watchForPage(PAGE_ANSWER_MS);
        if (p.isPlaying() || p.getMediaItemCount() == 0) {
            command(c);
            return;
        }
        final int before = loadId;
        finishFade();
        p.setVolume(0f);
        play(); // playing brings the service, and the page with it, back to the foreground
        command(c);
        main.postDelayed(() -> {
            if (loadId != before) return; // the page loaded another song
            decks[active].pause();
            applyVolume();
        }, WAKE_PAGE_MS);
    }

    /** The songs after the current one, in the order the page would play them. */
    void setUpcoming(List<JSONObject> songs) {
        upcoming = songs == null ? Collections.emptyList() : songs;
    }

    /** The page received a command: it is running and handles it. */
    void commandAnswered() {
        commandAnswered = true;
    }

    /**
     * Is what the page is about to react to (the end of song {@code id}, a "next" pressed
     * during it) already over? A page that was frozen handles its events late: the player
     * may have gone on to other songs, which must not be replaced by the old next one.
     */
    boolean isStale(int id) {
        return id != loadId || (carSongs != null && carTakeover);
    }

    /**
     * Gives the page {@code ms} to react (answer a command or load a song); if it doesn't,
     * the service goes on with the upcoming songs by itself.
     */
    private void watchForPage(long ms) {
        commandAnswered = false;
        final int before = loadId;
        main.postDelayed(() -> {
            if (commandAnswered || loadId != before || carSongs != null) return;
            continueWithoutPage();
        }, ms);
    }

    /**
     * A song of the upcoming list began: it and the ones before it are no longer
     * "upcoming". Without this, a frozen page made the service play that song again when
     * it ended, because it was still the first of the list.
     */
    private void consumeUpcoming(@Nullable String id) {
        if (id == null) return;
        for (int i = 0; i < upcoming.size(); i++) {
            JSONObject song = upcoming.get(i);
            // Same key as AudioEngine._key in native-audio.js
            String key = song.optString("id", "");
            if (key.isEmpty()) key = song.optString("videoId", "");
            if (key.isEmpty()) key = song.optString("path", "");
            if (!id.equals(key)) continue;
            upcoming = new ArrayList<>(upcoming.subList(i + 1, upcoming.size()));
            return;
        }
    }

    private void continueWithoutPage() {
        if (upcoming.isEmpty()) return; // the end of the queue, or the sleep timer
        List<JSONObject> songs = new ArrayList<>(upcoming);
        upcoming = Collections.emptyList();
        finishFade();
        clearNext();
        carSongs = songs;
        carTakeover = true;
        carLoading = true;
        loadCarSong(0, 0, 0);
    }

    void setCurrentId(@Nullable String id) {
        currentId = id;
    }

    /** Id of the song playing now (AudioEngine._key in native-audio.js), or null. */
    @Nullable
    String currentSongId() {
        if (carSongs == null) return currentId;
        if (carIndex < 0 || carIndex >= carSongs.size()) return null;
        JSONObject song = carSongs.get(carIndex);
        String id = song.optString("id", "");
        return id.isEmpty() ? song.optString("videoId", "") : id;
    }

    /**
     * The page is running again and found the song in its own queue: it takes playback
     * back (its queue goes on after this song) instead of the service's short list.
     * Only for the song playing now; older reports are ignored.
     */
    boolean adoptTakeover(int id) {
        if (carSongs == null || !carTakeover || id != loadId) return false;
        String playing = currentSongId();
        leaveCarQueue();
        currentId = playing;
        clearNext();
        return true;
    }

    // ── Audio focus ────────────────────────────────────────────────
    private void syncFocus(Player player) {
        if (player.getPlayWhenReady()) {
            resumeOnFocusGain = false;
            if (!requestFocus()) player.pause(); // e.g. during a phone call
        } else if (!resumeOnFocusGain) {
            abandonFocus(); // paused by the user
        }
    }

    private boolean requestFocus() {
        if (hasFocus) return true;
        hasFocus = AudioManagerCompat.requestAudioFocus(audioManager, focusRequest) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED;
        return hasFocus;
    }

    private void abandonFocus() {
        if (!hasFocus) return;
        AudioManagerCompat.abandonAudioFocusRequest(audioManager, focusRequest);
        hasFocus = false;
    }

    private void onFocusChange(int change) {
        ExoPlayer p = decks[active];
        switch (change) {
            case AudioManager.AUDIOFOCUS_LOSS: // another music app: stop for good
                resumeOnFocusGain = false;
                hasFocus = false;
                pause();
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT: // a call, a voice note, a video…
                if (p.getPlayWhenReady()) {
                    resumeOnFocusGain = true;
                    pauseKeepingFade();
                }
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK: // a notification sound
                duck = DUCK_LEVEL;
                applyVolume();
                break;
            case AudioManager.AUDIOFOCUS_GAIN:
                if (duck != 1f) {
                    duck = 1f;
                    applyVolume();
                }
                if (resumeOnFocusGain) {
                    resumeOnFocusGain = false;
                    play();
                }
                break;
            default:
                break;
        }
    }

    /** The session follows the deck that plays. */
    private void setActiveDeck(int index) {
        active = index;
        AudioAttributes attrs = new AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build();
        decks[active].setAudioAttributes(attrs, false);
        decks[1 - active].setAudioAttributes(attrs, false);
        session.setPlayer(sessionPlayer(decks[active]));
    }

    // ── Playback ───────────────────────────────────────────────────
    /** Plays a song now, replacing whatever was playing or prepared. Returns its loadId. */
    int load(MediaItem item, long startMs, boolean autoplay) {
        currentId = null; // see setCurrentId
        finishFade();
        clearNext();
        ExoPlayer p = decks[active];
        normalizers[active].newSong();
        p.setMediaItem(item, Math.max(0, startMs));
        p.prepare();
        p.setVolume(level());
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
        currentId = id;
        consumeUpcoming(id);
        finishFade();
        if (nextOnOtherDeck) {
            ExoPlayer from = decks[active];
            ExoPlayer to = decks[1 - active];
            from.stop();
            from.clearMediaItems();
            setActiveDeck(1 - active);
            to.setVolume(level());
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
            decks[active].setVolume(level()); // it may have been silenced to wake the page
            decks[active].play();
        }
        notifyState();
        return loadId;
    }

    void play() {
        if (fadeTo != null && fadePausedAt > 0) { // a crossfade paused for a call goes on
            fadeStart += SystemClock.elapsedRealtime() - fadePausedAt;
            fadePausedAt = 0;
            fadeFrom.play();
            fadeTo.play();
            startTicker();
            return;
        }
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
        decks[active].setVolume(level());
    }

    /**
     * Paused for a call or a voice note. A crossfade in progress is not cut short (that
     * would skip the end of the song): both decks pause and carry on together after.
     */
    private void pauseKeepingFade() {
        if (fadeTo != null) {
            fadeFrom.pause();
            fadeTo.pause();
            fadePausedAt = SystemClock.elapsedRealtime();
            return;
        }
        decks[active].pause();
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
            if (++count % (pageVisible ? 2 : 20) == 0) notifyState(); // the page's progress bar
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

    /** Silence this long near the end counts as the end. Shorter gaps are often a dramatic
     *  pause before a last chord or line, which must not be cut. */
    private static final long SILENT_ENDING_MS = 3000;

    /**
     * Many songs end with seconds of silence. In the last 20 s, once the audio has been
     * silent for 3 s, the song is treated as finished: the next one starts (or fades
     * in), or the end is reported to the page when nothing is prepared.
     */
    private boolean maybeSkipSilentEnding(ExoPlayer p) {
        if (!p.isPlaying() || silenceHandledFor == loadId) return false;
        long duration = p.getDuration();
        long position = p.getCurrentPosition();
        if (duration == C.TIME_UNSET || duration <= 0 || position < 30000) return false;
        if (duration - position > 20000) return false;
        if (levels[active].silentMillis() < SILENT_ENDING_MS) return false;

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
        if (fadePausedAt > 0) return;
        float t = Math.min(1f, (SystemClock.elapsedRealtime() - fadeStart) / (float) fadeDuration);
        float v = level();
        fadeFrom.setVolume(v * (1f - t));
        fadeTo.setVolume(v * t);
        if (t >= 1f) finishFade();
    }

    private void finishFade() {
        fadePausedAt = 0;
        if (fadeTo == null) return;
        fadeFrom.stop();
        fadeFrom.clearMediaItems();
        fadeTo.setVolume(level());
        fadeFrom = null;
        fadeTo = null;
    }

    // ── Events to the page ─────────────────────────────────────────
    private void notifyState() {
        Events e = events;
        if (e != null) e.onState();
    }

    private void advanced(String id) {
        currentId = id;
        consumeUpcoming(id);
        // A song of the car's queue began by itself: load the one after it
        if (carSongs != null && id != null && id.startsWith(CAR_NEXT_PREFIX)) {
            try {
                carIndex = Integer.parseInt(id.substring(CAR_NEXT_PREFIX.length()));
                prepareCarNext();
                notifyCarTrack();
            } catch (NumberFormatException ignored) {}
        }
        Events e = events;
        if (e != null) e.onAdvanced(id, loadId);
        notifyState();
    }

    private void notifyCarTrack() {
        Events e = events;
        List<JSONObject> songs = carSongs;
        if (e == null || songs == null || carIndex < 0 || carIndex >= songs.size()) return;
        e.onCarTrack(songs.get(carIndex).toString(), loadId, carTakeover);
    }

    /** Next / previous pressed in the app while the car's queue plays. */
    void carNext() {
        nextFromSession();
    }

    void carPrevious() {
        previousFromSession();
    }

    private void command(String c) {
        Events e = events;
        if (e != null) main.post(() -> e.onCommand(c));
    }

    @Nullable
    @Override
    public MediaLibrarySession onGetSession(@NonNull MediaSession.ControllerInfo controllerInfo) {
        return session;
    }

    /** Swiping the app away from the recent apps stops the music and the service. */
    @Override
    public void onTaskRemoved(@Nullable Intent rootIntent) {
        stopEverything();
    }

    void stopEverything() {
        main.removeCallbacks(ticker);
        resumeOnFocusGain = false;
        abandonFocus();
        fadeFrom = null;
        fadeTo = null;
        nextItem = null;
        nextId = null;
        leaveCarQueue();
        for (ExoPlayer p : decks) {
            if (p == null) continue;
            p.pause();
            p.stop();
            p.clearMediaItems();
        }
        disconnect(); // a bound service would not stop
        stopSelf();
    }

    @Override
    public void onDestroy() {
        instance = null;
        disconnect();
        main.removeCallbacks(ticker);
        carPool.shutdownNow();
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
