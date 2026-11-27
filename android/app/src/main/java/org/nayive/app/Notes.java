package org.nayive.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;

import androidx.core.app.NotificationCompat;
import androidx.core.app.Person;

/** Every notification the app shows, in one place. */
final class Notes {

    private Notes() {}

    static final int LINK = 1, CALL = 2, FIND = 3, PENDING = 4, UPDATE = 5, MEDIA = 6, MEDIA_FIX = 7, NOTE = 8;

    /** What the permanent notification says. */
    enum Link { ON, TRACKING, ENROL, OFFLINE, FIX }

    private static final int IMMUTABLE = PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT;

    static Notification link(Context c, Link state) {
        int text;
        Intent open;
        switch (state) {
            case TRACKING: text = R.string.link_tracking; open = new Intent(c, MainActivity.class); break;
            case ENROL: text = R.string.link_enrol; open = new Intent(c, MainActivity.class); break;
            case OFFLINE: text = R.string.link_offline; open = new Intent(c, MainActivity.class); break;
            case FIX: text = R.string.link_fix; open = new Intent(MainActivity.ACTION_SETUP).setClass(c, MainActivity.class); break;
            default: text = R.string.link_on; open = new Intent(c, MainActivity.class);
        }
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        return new NotificationCompat.Builder(c, NayiveApp.CH_LINK)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(c.getString(text))
                .setOngoing(true)
                .setSilent(true)
                .setShowWhen(false)
                .setPriority(NotificationCompat.PRIORITY_MIN)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .setContentIntent(PendingIntent.getActivity(c, 10, open, IMMUTABLE))
                .build();
    }

    /** An incoming call: the call screen over the lock screen, and the two buttons. */
    static void call(Context c, String id, String from, boolean video, String url) {
        PendingIntent full = PendingIntent.getActivity(c, 20,
                RingActivity.intent(c, RingActivity.CALL, id, from, video, url), IMMUTABLE);
        PendingIntent answer = PendingIntent.getActivity(c, 21, Launcher.answer(c, id, url), IMMUTABLE);
        PendingIntent decline = PendingIntent.getBroadcast(c, 22,
                ActionReceiver.intent(c, ActionReceiver.DECLINE, id), IMMUTABLE);
        Person caller = new Person.Builder().setName(from).setImportant(true).build();
        Notification n = new NotificationCompat.Builder(c, NayiveApp.CH_CALLS)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(from)
                .setContentText(c.getString(video ? R.string.call_video : R.string.call_voice))
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setOngoing(true)
                // NOT setSilent(): NotificationCompat files a silent note in a
                // group that never alerts, and Android then drops the full
                // screen. The channel is the silent part; Ringer makes the sound.
                .setFullScreenIntent(full, true)
                .setContentIntent(full)
                .setStyle(NotificationCompat.CallStyle.forIncomingCall(caller, decline, answer))
                .build();
        c.getSystemService(NotificationManager.class).notify(CALL, n);
    }

    /** "Buscar mi móvil": over the lock screen, with Parar. */
    static void find(Context c, String id) {
        PendingIntent full = PendingIntent.getActivity(c, 30,
                RingActivity.intent(c, RingActivity.FIND, id, null, false, null), IMMUTABLE);
        PendingIntent stop = PendingIntent.getBroadcast(c, 31,
                ActionReceiver.intent(c, ActionReceiver.STOP_FIND, id), IMMUTABLE);
        Notification n = new NotificationCompat.Builder(c, NayiveApp.CH_FIND)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(c.getString(R.string.find_title))
                .setContentText(c.getString(R.string.find_text))
                .setCategory(NotificationCompat.CATEGORY_ALARM)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setOngoing(true)
                // Silent by its channel, not setSilent() - see call().
                .setFullScreenIntent(full, true)
                .setContentIntent(full)
                .addAction(0, c.getString(R.string.find_stop), stop)
                .build();
        c.getSystemService(NotificationManager.class).notify(FIND, n);
    }

    /**
     * The unread count. A launcher only puts a number (or a dot) on the icon
     * while a notification carries it, so this one stays while n > 0 - silent,
     * low, and gone at 0. Samsung and most launchers show the number; Pixel
     * shows a dot.
     */
    static void pending(Context c, int n) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (n <= 0) {
            nm.cancel(PENDING);
            return;
        }
        Intent open = new Intent(Intent.ACTION_VIEW, Uri.parse(BuildConfig.ORIGIN + "/nayive/chat/"))
                .setClass(c, Launcher.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        Notification note = new NotificationCompat.Builder(c, NayiveApp.CH_PENDING)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(c.getResources().getQuantityString(R.plurals.pending_chat, n, n))
                .setNumber(n)
                .setBadgeIconType(NotificationCompat.BADGE_ICON_SMALL)
                .setSilent(true)
                .setOnlyAlertOnce(true)
                .setContentIntent(PendingIntent.getActivity(c, 40, open, IMMUTABLE))
                .build();
        nm.notify(PENDING, note);
    }

    /**
     * A newer APK, already downloaded: the tap is Android's installer on it
     * (Updater). It stays after the tap - the first time Android sends the
     * person to "allow this source" and the installer may not come back - and
     * goes once the new version runs (updateDone).
     */
    static void update(Context c, Intent install) {
        Notification n = new NotificationCompat.Builder(c, NayiveApp.CH_UPDATES)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(c.getString(R.string.update_title))
                .setContentText(c.getString(R.string.update_text))
                .setOnlyAlertOnce(true)
                .setContentIntent(PendingIntent.getActivity(c, 50, install, IMMUTABLE))
                .build();
        c.getSystemService(NotificationManager.class).notify(UPDATE, n);
    }

    static void updateDone(Context c) {
        c.getSystemService(NotificationManager.class).cancel(UPDATE);
    }

    /** The end of a photo run: "12 fotos, 2 vídeos - lisboa". Nothing sent, nothing said. */
    static void mediaDone(Context c, int photos, int videos, java.util.Set<String> folders) {
        if (photos + videos == 0) return;
        android.content.res.Resources r = c.getResources();
        StringBuilder text = new StringBuilder();
        if (photos > 0) text.append(r.getQuantityString(R.plurals.media_photos, photos, photos));
        if (videos > 0) {
            if (text.length() > 0) text.append(", ");
            text.append(r.getQuantityString(R.plurals.media_videos, videos, videos));
        }
        if (folders.size() == 1) text.append(" \u2014 ").append(folders.iterator().next());
        Intent open = new Intent(Intent.ACTION_VIEW, Uri.parse(BuildConfig.ORIGIN + "/nayive/drive/"))
                .setClass(c, Launcher.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        Notification n = new NotificationCompat.Builder(c, NayiveApp.CH_MEDIA)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(c.getString(R.string.media_done))
                .setContentText(text)
                .setSilent(true)
                .setAutoCancel(true)
                .setContentIntent(PendingIntent.getActivity(c, 60, open, IMMUTABLE))
                .build();
        c.getSystemService(NotificationManager.class).notify(MEDIA, n);
    }

    /** The upload is on in Mi cuenta, but this phone has not let the app see the photos. */
    static void mediaFix(Context c) {
        Intent open = new Intent(MainActivity.ACTION_SETUP).setClass(c, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        Notification n = new NotificationCompat.Builder(c, NayiveApp.CH_MEDIA)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(c.getString(R.string.media_fix_title))
                .setContentText(c.getString(R.string.media_fix_text))
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setAutoCancel(true)
                .setContentIntent(PendingIntent.getActivity(c, 61, open, IMMUTABLE))
                .build();
        c.getSystemService(NotificationManager.class).notify(MEDIA_FIX, n);
    }

    /**
     * One server note: what web push shows on other phones (a chat message, a
     * reminder, new mail...). The tag is the Android tag too, so the same tag
     * replaces, as in the browser. Tapped: Nayive on that page.
     */
    static void note(Context c, long id, String title, String body, String tag, String url, boolean quiet, boolean sos) {
        if (tag.isEmpty()) tag = "n" + id;
        if (sos) {
            sosNote(c, id, title, body, tag, url);
            return;
        }
        Intent open = new Intent(Intent.ACTION_VIEW, Uri.parse(BuildConfig.ORIGIN + (url.isEmpty() ? "/nayive/" : url)))
                .setClass(c, Launcher.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        boolean chat = NayiveApp.CH_MESSAGES.equals(channelOf(tag, false));
        Notification n = new NotificationCompat.Builder(c, channelOf(tag, false))
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setCategory(chat ? NotificationCompat.CATEGORY_MESSAGE : NotificationCompat.CATEGORY_REMINDER)
                .setSilent(quiet)
                .setAutoCancel(true)
                .setContentIntent(PendingIntent.getActivity(c, (int) (id ^ (id >>> 32)), open, IMMUTABLE))
                .build();
        c.getSystemService(NotificationManager.class).notify(tag, NOTE, n);
    }

    /** The channel a server note goes to (note(), sosNote()). */
    static String channelOf(String tag, boolean sos) {
        if (sos) return NayiveApp.CH_FIND;
        return tag.startsWith("chat-") || tag.startsWith("call-") ? NayiveApp.CH_MESSAGES : NayiveApp.CH_ALERTS;
    }

    /**
     * Whether a note on `channel` would show: notify() does not fail when the
     * permission is off (Android 13+), notifications are off for the app or
     * the channel is blocked - it shows nothing (N1-04).
     */
    static boolean canShow(Context c, String channel) {
        if (Build.VERSION.SDK_INT >= 33
                && c.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return false;
        }
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        if (!nm.areNotificationsEnabled()) return false;
        NotificationChannel ch = nm.getNotificationChannel(channel);
        return ch == null || ch.getImportance() != NotificationManager.IMPORTANCE_NONE;
    }

    /** Every kind of server note would show here: if not, the wait says notif=0 and its Chrome gets them too. */
    static boolean allShow(Context c) {
        return canShow(c, NayiveApp.CH_MESSAGES) && canShow(c, NayiveApp.CH_ALERTS) && canShow(c, NayiveApp.CH_FIND);
    }

    /**
     * An SOS alert from a contact, or "Are you OK?" (server/go/sos.go): an
     * alarm that rings (Ringer.startSos) until Stop, the tap, or Ringer's cap.
     */
    static final String ASK = "sos-ask";   // server/go/sos.go's "Are you OK?"

    private static void sosNote(Context c, long id, String title, String body, String tag, String url) {
        // A tap only - never a full-screen intent: that opens Nayive by itself on a
        // locked phone, which would stop the alarm and answer "Are you OK?" alone.
        Intent open = new Intent(Intent.ACTION_VIEW, Uri.parse(BuildConfig.ORIGIN + (url.isEmpty() ? "/nayive/" : url)))
                .setClass(c, Launcher.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                .putExtra(Launcher.EXTRA_SOS, tag);
        PendingIntent stop = PendingIntent.getBroadcast(c, (int) (id ^ (id >>> 32)) + 1,
                ActionReceiver.intent(c, ActionReceiver.STOP_SOS, tag), IMMUTABLE);
        PendingIntent tap = PendingIntent.getActivity(c, (int) (id ^ (id >>> 32)), open, IMMUTABLE);
        Notification n = new NotificationCompat.Builder(c, NayiveApp.CH_FIND)
                .setSmallIcon(R.drawable.ic_stat)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setCategory(NotificationCompat.CATEGORY_ALARM)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setAutoCancel(true)
                .setContentIntent(tap)
                .addAction(0, c.getString(ASK.equals(tag) ? R.string.sos_ok : R.string.find_stop), stop)
                .build();
        c.getSystemService(NotificationManager.class).notify(tag, NOTE, n);
        Ringer.startSos(c, tag);
    }

    /** A chat note this young stays: its message was read elsewhere as it arrived (a computer showing that chat). */
    private static final long CHAT_FRESH_MS = 30_000;

    /** Nothing unread any more: the chat notes go too (read on another device) - but the ones just shown. */
    static void clearChat(Context c) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        long old = System.currentTimeMillis() - CHAT_FRESH_MS;
        for (android.service.notification.StatusBarNotification s : nm.getActiveNotifications()) {
            String tag = s.getTag();
            if (s.getId() == NOTE && tag != null && tag.startsWith("chat-") && s.getPostTime() < old) nm.cancel(tag, NOTE);
        }
    }

    static void cancel(Context c, int id) {
        c.getSystemService(NotificationManager.class).cancel(id);
    }
}
