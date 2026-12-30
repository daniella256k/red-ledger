package com.redledger.app;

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
import android.os.PowerManager;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;
import java.io.IOException;
import org.json.JSONObject;

/**
 * Lets a reply finish with the app in the background or the screen off.
 * Started when a reply starts, it follows the backend's status and stops by
 * itself as soon as nothing is running.
 */
public class ReplyService extends Service {

    private static final String WORKING = "working";
    private static final String REPLIES = "replies";
    private static final int WORKING_ID = 1;
    private static final int FINISHED_ID = 2;
    private static final long WAKE_MS = 2 * 60_000;

    private volatile boolean following = false;
    private volatile boolean destroyed = false;
    /** Goes up each time a reply asks for the service. */
    private volatile int requests = 0;
    private PowerManager.WakeLock wakeLock;

    static void start(Context context) {
        ContextCompat.startForegroundService(context, new Intent(context, ReplyService.class));
    }

    static void clearFinished(Context context) {
        context.getSystemService(NotificationManager.class).cancel(FINISHED_ID);
    }

    @Override
    public void onCreate() {
        super.onCreate();
        NotificationManager manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(WORKING, getString(R.string.channel_working), NotificationManager.IMPORTANCE_LOW));
        manager.createNotificationChannel(new NotificationChannel(REPLIES, getString(R.string.channel_replies), NotificationManager.IMPORTANCE_DEFAULT));
        wakeLock = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "RedLedger:reply");
        wakeLock.setReferenceCounted(false);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q ? ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC : 0;
        ServiceCompat.startForeground(this, WORKING_ID, notification(WORKING, R.string.working, true), type);
        PageView.setReplying(true);
        requests = startId;
        if (!following) startFollowing();
        return START_NOT_STICKY;
    }

    private void startFollowing() {
        following = true;
        new Thread(this::follow, "reply-status").start();
    }

    private void follow() {
        int seen = requests;
        int since = 0;
        int finished = -1;
        boolean asked = false;
        int failures = 0;
        while (!destroyed) {
            wakeLock.acquire(WAKE_MS);
            seen = requests;
            try {
                JSONObject status = Backend.status(this, since);
                failures = 0;
                since = status.getInt("seq");
                int nowFinished = status.getInt("finished");
                boolean asks = status.getInt("questions") > 0;
                if (asks != asked) {
                    asked = asks;
                    // A question makes a sound only when it can't be seen.
                    boolean alert = asks && !MainActivity.onScreen;
                    notify(WORKING_ID, notification(alert ? REPLIES : WORKING, asks ? R.string.needs_answer : R.string.working, true));
                }
                if (finished >= 0 && nowFinished > finished && !MainActivity.onScreen) {
                    notify(FINISHED_ID, notification(REPLIES, R.string.finished, false));
                }
                finished = nowFinished;
                if (status.getInt("busy") == 0) break;
            } catch (IOException | org.json.JSONException err) {
                // The backend ended, or never came up: nothing left to keep alive.
                if (++failures >= 5) break;
                try {
                    Thread.sleep(1_000);
                } catch (InterruptedException stop) {
                    break;
                }
            }
        }
        int last = seen;
        ContextCompat.getMainExecutor(this).execute(() -> {
            // Another reply may have started since the backend said it was done.
            if (requests != last && !destroyed) startFollowing();
            else finish();
        });
    }

    private void finish() {
        following = false;
        PageView.setReplying(false);
        if (destroyed) return;
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
        stopSelf();
    }

    /** Android 15+ gives this kind of service six hours a day. */
    @Override
    public void onTimeout(int startId, int fgsType) {
        finish();
    }

    @Override
    public void onDestroy() {
        destroyed = true;
        PageView.setReplying(false);
        if (wakeLock.isHeld()) wakeLock.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void notify(int id, Notification notification) {
        // Without the permission Android drops it; the reply itself carries on.
        getSystemService(NotificationManager.class).notify(id, notification);
    }

    private Notification notification(String channel, int text, boolean ongoing) {
        PendingIntent open = PendingIntent.getActivity(
            this, 0, new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE
        );
        return new NotificationCompat.Builder(this, channel)
            .setSmallIcon(R.drawable.notification)
            .setColor(0xFFDB1E1E)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(getString(text))
            .setContentIntent(open)
            .setOngoing(ongoing)
            .setAutoCancel(!ongoing)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build();
    }
}
