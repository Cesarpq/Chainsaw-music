package com.chainsawmusic.app;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

/**
 * Keeps the app working while downloads or a playlist import run with the app in the
 * background. Without a foreground service Android freezes the whole app shortly after
 * it leaves the screen (when no music is playing), and the work stops until it is opened
 * again. Shows a quiet notification with what is being done; started and stopped by the
 * page through ChainsawPlugin.backgroundTask.
 */
public class TaskService extends Service {
    private static final String CHANNEL = "tasks";
    private static final int NOTIFICATION_ID = 2;
    static final String EXTRA_TEXT = "text";

    static void update(Context context, @Nullable String text) {
        Context app = context.getApplicationContext();
        Intent intent = new Intent(app, TaskService.class);
        if (text == null || text.isEmpty()) {
            app.stopService(intent);
            return;
        }
        intent.putExtra(EXTRA_TEXT, text);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) app.startForegroundService(intent);
            else app.startService(intent);
        } catch (RuntimeException e) {
            // Not allowed from the background (Android 12+): the work goes on while it can
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String text = intent != null ? intent.getStringExtra(EXTRA_TEXT) : null;
        Notification notification = build(text != null ? text : "Trabajando…");
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
        return START_NOT_STICKY; // the page restarts it if needed; nothing to do after a kill
    }

    private Notification build(String text) {
        NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && manager.getNotificationChannel(CHANNEL) == null) {
            NotificationChannel channel = new NotificationChannel(CHANNEL, "Descargas e importaciones", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Avisa mientras Chainsaw Music descarga o importa en segundo plano");
            channel.setShowBadge(false);
            manager.createNotificationChannel(channel);
        }
        Intent open = new Intent(this, MainActivity.class)
            .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openApp = PendingIntent.getActivity(this, 1, open,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        return new NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.media3_notification_small_icon)
            .setContentTitle("Chainsaw Music")
            .setContentText(text)
            .setContentIntent(openApp)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setProgress(0, 0, true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .build();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
