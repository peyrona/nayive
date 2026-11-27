package org.nayive.app;

import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.util.Log;

import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

/**
 * The one connection to the server - what a web page cannot be: awake with the
 * screen off.
 *
 * It is a long poll, the shape chatWait already uses (server/go/api_chat.go):
 * GET /api/device/wait is held open by the server until something about this
 * phone changes, or for `hold` seconds, and answers the phone's whole state:
 *
 *   {"v", "hold", "track", "badge", "call": {...}|null, "find": {...}|null, "media", "ear", "notes": [...]}
 *
 * No Google, no FCM, no second app. What the answer says is applied as it is:
 * track -> positions on/off, badge -> the unread notification, call -> ring,
 * find -> the alarm + one fresh position, media -> the daily photo upload (MediaJob),
 * sos -> an SOS danger watch is open: one position every that many seconds,
 * GPS-accurate, with the usual notification (it must not show it to a thief),
 * ear -> a voice call is on in this phone's browser: the screen goes off near
 * the ear, as in a phone call (server/go/devices_ear.go). The wait says ear=1
 * when the phone has the sensor; without it the page puts up its own padlock.
 * notes -> what web push brings on other phones - chat, reminders, mail -
 * shown here and acked (server/go/push_app.go), so no Google is needed. The
 * wait says the phone's zone and language: a reminder rings on its clock.
 */
public class LinkService extends Service {

    private static final String TAG = "Nayive";

    /** Asks the service to run (it is harmless to ask twice). */
    static void start(Context c) {
        if (!Prefs.setupDone(c)) return;
        try {
            ContextCompat.startForegroundService(c, new Intent(c, LinkService.class));
        } catch (RuntimeException e) {   // background start refused (Android 12+)
            Log.w(TAG, "cannot start the service now", e);
        }
    }

    /** Ids the user already acted on here: a late answer must not ring them again. */
    static final Set<String> handled = Collections.synchronizedSet(new LinkedHashSet<>());

    static void markHandled(String id) {
        if (id == null || id.isEmpty()) return;
        synchronized (handled) {
            handled.add(id);
            while (handled.size() > 50) handled.remove(handled.iterator().next());
        }
    }

    private static volatile LinkService running;

    /** Wakes the poll loop now (network back, the app opened, an ack sent). */
    static void kick() {
        LinkService s = running;
        if (s != null) {
            s.refused = 0;
            s.wakeUp();
        }
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService sender = Executors.newSingleThreadExecutor();
    private final Object gate = new Object();
    private Thread loop;
    private volatile boolean alive;
    private boolean kicked;

    /** 401s in a row (not enrolled, or revoked): the wait between them grows. */
    private volatile int refused;

    private Tracker tracker;
    private PowerManager.WakeLock wake;
    private PowerManager.WakeLock ear;   // null: no proximity sensor

    /** The server ends "ear" when the page stops asking; this is only a backstop. */
    private static final long EAR_MAX = 4 * 3600_000L;
    private ConnectivityManager.NetworkCallback netCallback;

    private String version = "";
    /** The last unlock (unix s), told in every wait: a sign of life for SOS (server/go/sos.go). */
    static volatile long lastUnlock;
    private android.content.BroadcastReceiver unlockReceiver;
    private int holdSeconds = 180;
    private Notes.Link shown;
    private boolean trackWanted;
    /** Seconds between positions while an SOS danger watch is open; 0 = none. */
    private int sosEvery;

    @Override
    public void onCreate() {
        super.onCreate();
        running = this;
        tracker = new Tracker(this, this::onPosition);
        wake = getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "nayive:link");
        wake.setReferenceCounted(false);
        PowerManager pm = getSystemService(PowerManager.class);
        if (pm.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) {
            ear = pm.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "nayive:ear");
            ear.setReferenceCounted(false);
        }
        foreground(Prefs.enrolled(this) ? Notes.Link.ON : Notes.Link.ENROL);

        netCallback = new ConnectivityManager.NetworkCallback() {
            @Override
            public void onAvailable(Network n) { wakeUp(); }
        };
        try {
            getSystemService(ConnectivityManager.class).registerDefaultNetworkCallback(netCallback);
        } catch (RuntimeException e) {
            netCallback = null;
        }

        unlockReceiver = new android.content.BroadcastReceiver() {
            @Override
            public void onReceive(Context c, Intent i) { lastUnlock = System.currentTimeMillis() / 1000; }
        };
        try {
            ContextCompat.registerReceiver(this, unlockReceiver,
                    new android.content.IntentFilter(Intent.ACTION_USER_PRESENT), ContextCompat.RECEIVER_NOT_EXPORTED);
        } catch (RuntimeException e) {
            unlockReceiver = null;
        }

        alive = true;
        loop = new Thread(this::pollLoop, "nayive-link");
        loop.start();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        refused = 0;   // the app opened (Launcher): ask often again, it may be enrolling now
        wakeUp();
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        alive = false;
        running = null;
        wakeUp();
        if (loop != null) loop.interrupt();
        tracker.stop();
        if (netCallback != null) {
            try {
                getSystemService(ConnectivityManager.class).unregisterNetworkCallback(netCallback);
            } catch (RuntimeException ignored) {
            }
        }
        if (unlockReceiver != null) {
            try {
                unregisterReceiver(unlockReceiver);
            } catch (RuntimeException ignored) {
            }
        }
        sender.shutdown();
        if (wake.isHeld()) wake.release();
        ear(false);
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }

    // ------------------------------------------------------------------
    // the permanent notification, and the service's type
    // ------------------------------------------------------------------

    /**
     * specialUse while it only waits; location added while a trip is on (and
     * only with "Permitir siempre" - Android 14 refuses the type otherwise).
     */
    private void foreground(Notes.Link state) {
        shown = state;
        int type = 0;
        if (Build.VERSION.SDK_INT >= 34) {
            type = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE;
            if (tracker.running() && Tracker.allowedAlways(this)) type |= ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION;
        } else if (Build.VERSION.SDK_INT >= 29 && tracker.running() && Tracker.allowedAlways(this)) {
            type = ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION;
        }
        try {
            ServiceCompat.startForeground(this, Notes.LINK, Notes.link(this, state), type);
        } catch (RuntimeException e) {
            Log.w(TAG, "startForeground with type " + type + " refused", e);
            int plain = Build.VERSION.SDK_INT >= 34 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE : 0;
            ServiceCompat.startForeground(this, Notes.LINK, Notes.link(this, Notes.Link.FIX), plain);
            shown = Notes.Link.FIX;
        }
    }

    private void show(Notes.Link state) {
        if (state != shown) foreground(state);
    }

    // ------------------------------------------------------------------
    // the poll loop (its own thread)
    // ------------------------------------------------------------------

    private void wakeUp() {
        synchronized (gate) {
            kicked = true;
            gate.notifyAll();
        }
    }

    /** Sleeps `ms`, or until kicked. */
    private void pause(long ms) {
        synchronized (gate) {
            long end = System.currentTimeMillis() + ms;
            while (alive && !kicked) {
                long left = end - System.currentTimeMillis();
                if (left <= 0) break;
                try {
                    gate.wait(left);
                } catch (InterruptedException e) {
                    return;
                }
            }
            kicked = false;
        }
    }

    private boolean online() {
        ConnectivityManager cm = getSystemService(ConnectivityManager.class);
        NetworkCapabilities caps = cm.getNetworkCapabilities(cm.getActiveNetwork());
        return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
    }

    private void pollLoop() {
        int failures = 0;
        while (alive) {
            if (!online()) {
                onMain(() -> show(Notes.Link.OFFLINE));
                pause(5 * 60_000L);
                continue;
            }
            Updater.maybeCheck(this);
            Api.Reply r;
            try {
                r = Api.get(this, "/api/device/wait?v=" + Uri.encode(version) + (ear != null ? "&ear=1" : "")
                                + "&tz=" + Uri.encode(java.util.TimeZone.getDefault().getID())
                                + "&lang=" + Uri.encode(java.util.Locale.getDefault().getLanguage())
                                + (lastUnlock > 0 ? "&unlock=" + lastUnlock : "")
                                // Some note would not show here: its Chrome gets them too (N1-04).
                                + (Notes.allShow(this) ? "" : "&notif=0"),
                        (holdSeconds + 30) * 1000);
            } catch (IOException e) {
                failures++;
                Log.i(TAG, "wait failed (" + failures + "): " + e);
                if (failures >= 3) onMain(() -> show(Notes.Link.OFFLINE));
                pauseAfterError(backoff(failures));
                continue;
            }
            if (!alive) break;   // stopped while the wait was out: act on nothing
            // The answer may have woken the CPU from deep sleep: keep it up long
            // enough to act on it and ask again.
            wake.acquire(15_000);
            if (r.status == 200) {
                failures = 0;
                refused = 0;
                if (!Prefs.enrolled(this)) {
                    // Refused before, and device.html was opened since: maybe another
                    // account now - the old one's positions must not go to it.
                    if (Prefs.revoked(this) && Prefs.enrolPage(this)) PositionQueue.clear(this);
                    Prefs.setEnrolled(this, true);
                }
                version = r.body.optString("v", "");
                holdSeconds = Math.max(20, Math.min(600, r.body.optInt("hold", 180)));
                JSONObject state = r.body;
                onMain(() -> apply(state));
                flushPositions();
            } else if (r.status == 401) {
                // Not enrolled yet - or revoked in "Mis dispositivos", or the server
                // lost its phone list for a while. The token stays (Prefs.refused).
                if (Prefs.enrolled(this)) Prefs.refused(this);
                version = "";
                onMain(() -> {
                    apply(new JSONObject());
                    show(Notes.Link.ENROL);
                });
                pause(refusedPause(++refused, Prefs.revoked(this)));
            } else {
                failures++;
                Log.i(TAG, "wait answered " + r.status);
                pauseAfterError(backoff(failures));
            }
        }
    }

    private static long backoff(int failures) {
        return Math.min(5 * 60_000L, 5_000L << Math.min(failures, 6));
    }

    /** The longest wait after an error that keeps the CPU up (N1-01). */
    private static final long AWAKE_RETRY_MS = 60_000L;

    /**
     * The wait after an error (a restart of the server - every deploy -, a 502).
     * A short one keeps the CPU up, with a time limit: asleep, wait() counts
     * only awake time and the phone would stay unlinked far longer. A long one
     * (after the third error) waits as before: it must not keep the CPU awake.
     */
    private void pauseAfterError(long ms) {
        if (ms <= AWAKE_RETRY_MS) wake.acquire(ms + 10_000);   // + the next wait's connect
        pause(ms);
    }

    /**
     * After a 401: every 15 s for the first 5 minutes (the user may be signing
     * in to enrol it), then doubling - up to 5 minutes for a phone never
     * enrolled (it links soon after the user enrols it), up to an hour for a
     * revoked one: it must not keep the CPU awake. Opening the app (start,
     * kick) asks often again.
     */
    private static long refusedPause(int refused, boolean revoked) {
        if (refused <= 20) return 15_000L;
        return Math.min(revoked ? 3600_000L : 5 * 60_000L, 15_000L << Math.min(refused - 20, 8));
    }

    // ------------------------------------------------------------------
    // what the server said (main thread)
    // ------------------------------------------------------------------

    private JSONObject lastState;   // main thread
    private int lastBadge = 1;      // main thread: the unread count of the answer before (1: a first 0 counts as a drop)

    private void apply(JSONObject s) {
        lastState = s;
        // Positions: on while a trip covers today, or an SOS danger watch is open.
        trackWanted = s.optBoolean("track", false);
        int sos = Math.max(0, s.optInt("sos", 0));
        if (sos > 0 && sosEvery == 0) Tracker.fresh(this, 45_000, l -> { if (l != null) onPosition(l); });   // one now
        sosEvery = sos;
        long every = sos > 0 ? Math.max(60, sos) * 1000L : Tracker.EVERY_MS;
        boolean want = trackWanted || sos > 0;
        // Without the permission start() fails: not again at every answer.
        if (want && Tracker.allowed(this) && (!tracker.running() || tracker.every() != every)) {
            tracker.stop();
            tracker.start(every, sos > 0);
            foreground(linkState());
        } else if (!want && tracker.running()) {
            tracker.stop();
            foreground(Notes.Link.ON);
        } else if (Prefs.enrolled(this)) {
            show(linkState());
        }

        int badge = s.optInt("badge", 0);
        Notes.pending(this, badge);
        // Only when the count DROPS to 0 (read on another device) - not at every
        // answer that says 0: a computer showing that chat reads a message as
        // it arrives, and the note for it must stay here, as on an iPhone.
        if (s.has("badge")) {
            if (badge == 0 && lastBadge > 0) Notes.clearChat(this);
            lastBadge = badge;
        }
        showNotes(s.optJSONArray("notes"));

        // "Upload new photos and videos": when it was switched on, 0 = off.
        // An answer with no "media" at all (401, an older server) changes nothing.
        if (s.has("media")) Media.onServer(this, s.optLong("media", 0));

        JSONObject call = s.optJSONObject("call");
        if (call != null && !handled.contains(call.optString("id"))
                && call.optLong("until", Long.MAX_VALUE) > System.currentTimeMillis()) {
            String id = call.optString("id");
            if (!(Ringer.kind() == Ringer.CALL && Ringer.id().equals(id))) {
                Ringer.startCall(this, id);
                String from = call.optString("from", "").trim();
                if (from.isEmpty()) from = "Nayive";   // CallStyle throws on a person with no name
                Notes.call(this, id, from, call.optBoolean("video"),
                        BuildConfig.ORIGIN + call.optString("url", "/nayive/chat/"));
            }
        } else if (Ringer.kind() == Ringer.CALL) {
            Ringer.stop(this);
            Notes.cancel(this, Notes.CALL);
        }

        ear(s.optBoolean("ear", false));

        JSONObject find = s.optJSONObject("find");
        if (find != null && !handled.contains(find.optString("id"))) {
            String id = find.optString("id");
            // A ringing SOS alarm goes first: the find rings once it stops (reapply).
            if (Ringer.kind() != Ringer.SOS && !(Ringer.kind() == Ringer.FIND && Ringer.id().equals(id))) {
                Ringer.startFind(this, id);
                Notes.find(this, id);
                Tracker.fresh(this, 45_000, l -> reportFound(id, l));
            }
        } else if (Ringer.kind() == Ringer.FIND) {
            Ringer.stop(this);
            Notes.cancel(this, Notes.FIND);
        }
    }

    /** The permanent notification while positions may go: an SOS looks like nothing. */
    private Notes.Link linkState() {
        if (sosEvery > 0 || !trackWanted) return Notes.Link.ON;
        return Tracker.allowedAlways(this) ? Notes.Link.TRACKING : Notes.Link.FIX;
    }

    /** Notes shown here, not acked yet: an older one that could not show holds the ack (main thread). */
    private final Set<Long> shownNotes = new java.util.HashSet<>();

    /**
     * The server's notes: each one newer than the last shown, then one ack up
     * to the newest - the server keeps them until then (and resends them after
     * a lost answer; lastNote stops them showing twice).
     *
     * A note that would not show here (notifications off, its channel blocked:
     * N1-04) is not acked: it stays on the server and shows once it can - the
     * wait said notif=0 meanwhile, so its Chrome got it too. The ack is "up to
     * an id", so it stops below the oldest such note; the newer ones shown
     * meanwhile are remembered in shownNotes, not shown twice. An SOS rings
     * even where its note cannot show: the alarm is the point.
     */
    private void showNotes(JSONArray notes) {
        if (notes == null || notes.length() == 0) return;
        long last = Prefs.lastNote(this);
        java.util.TreeMap<Long, Boolean> done = new java.util.TreeMap<>();   // id -> shown (now or before)
        for (int i = 0; i < notes.length(); i++) {
            JSONObject n = notes.optJSONObject(i);
            if (n == null) continue;
            long id = n.optLong("id", 0);
            boolean sos = n.optBoolean("sos", false);
            // An SOS rung before is never rung again - after a restart either.
            if (id <= last || shownNotes.contains(id) || (sos && id <= Prefs.lastSosNote(this))) {
                done.put(id, true);
                continue;
            }
            String tag = n.optString("tag", "");
            if (!sos && !Notes.canShow(this, Notes.channelOf(tag, false))) {
                done.put(id, false);
                continue;
            }
            Notes.note(this, id, n.optString("title", "Nayive"), n.optString("body", ""),
                    tag, n.optString("url", ""), n.optBoolean("quiet", false), sos);
            shownNotes.add(id);
            if (sos) Prefs.setLastSosNote(this, id);
            done.put(id, true);
        }
        long newest = 0;   // the newest id with every note up to it shown
        for (java.util.Map.Entry<Long, Boolean> e : done.entrySet()) {
            if (!e.getValue()) break;
            newest = e.getKey();
        }
        long acked = newest;
        shownNotes.removeIf(id -> id <= acked);
        if (newest > last) Prefs.setLastNote(this, newest);
        if (newest > 0) {
            long upTo = newest;
            send(() -> {
                try {
                    ack(this, new JSONObject().put("notes", upTo));
                } catch (JSONException ignored) {
                }
            });
        }
    }

    /**
     * A voice call at the ear: while held, Android turns the screen off when
     * something is near the sensor - no ear or cheek presses the page. Let go,
     * the screen stays off until the phone leaves the ear.
     */
    private void ear(boolean on) {
        if (ear == null) return;
        if (on && !ear.isHeld()) {
            ear.acquire(EAR_MAX);
        } else if (!on && ear.isHeld()) {
            ear.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY);
        }
    }

    // ------------------------------------------------------------------
    // what the phone sends
    // ------------------------------------------------------------------

    private void onPosition(Location l) {
        PositionQueue.add(this, l);
        flushPositions();
    }

    /** Sends what is queued, a batch at a time, while the server takes it. */
    private void flushPositions() {
        send(() -> {
            for (int round = 0; round < 20 && !PositionQueue.isEmpty(this); round++) {
                JSONArray batch = PositionQueue.peek(this);
                try {
                    Api.Reply r = Api.post(this, "/api/device/report", new JSONObject().put("positions", batch));
                    if (!r.ok()) return;
                    PositionQueue.drop(this, batch);
                } catch (IOException | JSONException e) {
                    return;   // the next position, or the next wait, tries again
                }
            }
        });
    }

    /**
     * "Buscar mi móvil": where the phone is right now. Without data at that
     * moment it tries again every 30 s, 10 times at most (never waiting on
     * `sender`: the positions and acks go through it too).
     */
    private void reportFound(String findId, Location l) {
        reportFound(findId, l, 0);
    }

    private void reportFound(String findId, Location l, int tries) {
        send(() -> {
            try {
                JSONObject body = new JSONObject().put("find", findId);
                if (l != null) body.put("positions", new JSONArray().put(PositionQueue.point(l)));
                Api.Reply r = Api.post(this, "/api/device/report", body);
                if (r.ok() || r.status == 401 || r.status == 400) return;
                Log.i(TAG, "find report answered " + r.status);
            } catch (IOException e) {
                Log.i(TAG, "find report failed: " + e);
            } catch (JSONException e) {
                return;
            }
            if (tries < 9) onMainLater(() -> reportFound(findId, l, tries + 1), 30_000);
        });
    }

    /** On the main thread, unless the service has stopped meanwhile. */
    private void onMain(Runnable r) {
        main.post(() -> { if (alive) r.run(); });
    }

    private void onMainLater(Runnable r, long ms) {
        main.postDelayed(() -> { if (alive) r.run(); }, ms);
    }

    /** On the sender thread; after onDestroy it is shut down, and this sends nothing. */
    private void send(Runnable r) {
        try {
            sender.execute(r);
        } catch (RejectedExecutionException e) {
            Log.i(TAG, "service stopped: not sent");
        }
    }

    /** The last answer applied again (an SOS alarm stopped: a find under it rings now). */
    static void reapply() {
        LinkService s = running;
        if (s != null && s.lastState != null) s.onMain(() -> s.apply(s.lastState));
    }

    /** Tells the server what the user did here (decline a call, stop the alarm). */
    static void ack(Context c, JSONObject body) {
        try {
            Api.post(c, "/api/device/ack", body);
        } catch (IOException e) {
            Log.i(TAG, "ack failed: " + e);
        }
        kick();
    }
}
