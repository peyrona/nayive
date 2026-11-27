package main

// =============================================================================
// Notifications through the Android app (push_app.go): no Google in between.
// =============================================================================

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

const chromeInPhone = "https://fcm.googleapis.com/fcm/send/the-phones-chrome"

type notesState struct {
	V     string       `json:"v"`
	Notes []deviceNote `json:"notes"`
}

// appWait is the phone's wait as the app makes it: the token, its versionCode,
// its zone and language.
func appWait(t *testing.T, base string, code, v string) notesState {
	t.Helper()
	req, _ := http.NewRequest("GET", base+"/api/device/wait?v="+v+"&tz=Europe/Lisbon&lang=pt", nil)
	req.Header.Set(deviceHeader, phoneToken)
	req.Header.Set("X-Nayive-App", code)
	resp, err := anonymous().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	raw := readBody(t, resp)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("wait = %d %s", resp.StatusCode, raw)
	}
	var st notesState
	if err := json.Unmarshal(raw, &st); err != nil {
		t.Fatalf("wait JSON: %v %s", err, raw)
	}
	return st
}

func TestPushThroughTheApp(t *testing.T) {
	shortHold(t)
	srv, ts, client := newTestServer(t)
	base := ts.URL
	signIn(t, client, base, "ana", "abc")
	var enrolled struct{ ID string }
	jsonCall(t, client, "POST", base+"/api/device/enrol",
		`{"t":"`+phoneToken+`","name":"Pixel","endpoint":"`+chromeInPhone+`"}`, 200, &enrolled)
	id := enrolled.ID

	laptop := testSub(t, "https://updates.push.services.mozilla.com/wpush/v2/laptop")
	chrome := testSub(t, chromeInPhone)
	for _, s := range []PushSub{laptop, chrome} {
		if got := srv.users.AddPushSub("ana", s.Endpoint, s.Keys.P256dh, s.Keys.Auth, "fr", "", nil); got != "added" {
			t.Fatalf("AddPushSub = %s", got)
		}
	}

	// An older APK shows nothing itself: web push as before.
	appWait(t, base, "5", "")
	if subs := srv.users.PushTargets("ana"); len(subs) != 2 {
		t.Fatalf("with APK 5: %d targets, want push.json's 2", len(subs))
	}

	// From appNotesMin: the phone instead of its Chrome, in that Chrome's words
	// and the phone's own zone. The laptop is not touched.
	st := appWait(t, base, "6", "")
	if len(st.Notes) != 0 {
		t.Fatalf("notes before any push: %+v", st.Notes)
	}
	subs := srv.users.PushTargets("ana")
	var app PushSub
	for _, s := range subs {
		if s.Endpoint == chromeInPhone {
			t.Fatal("the Chrome inside the phone is still a target: two notifications")
		}
		if s.Endpoint == appEndpoint+id {
			app = s
		}
	}
	if len(subs) != 2 || app.Endpoint == "" || app.Lang != "fr" || app.TZ != "Europe/Lisbon" {
		t.Fatalf("targets = %+v", subs)
	}
	if !srv.devices.HasApp("ana", app.Endpoint) {
		t.Fatal("the app's target needs no 'turn location on' alert either")
	}
	if len(srv.users.UserPush("ana").Subs) != 2 {
		t.Fatal("push.json itself changed")
	}

	// A push to it lands in the phone's wait, through the one sender all use.
	send := func(payload map[string]any) int {
		status, _ := deliverPush(srv.push, srv.users, quietLog(), "ana", app, payload, 600)
		return status
	}
	if got := send(map[string]any{"title": "Cita", "body": "10:30", "url": "/nayive/calendar/", "tag": "ev1"}); got != 201 {
		t.Fatalf("send = %d", got)
	}
	send(map[string]any{"title": "Luis", "body": "hola", "url": "/nayive/chat/?c=x", "tag": "chat-x", "quiet": true})
	send(map[string]any{"title": "Cita", "body": "10:45", "url": "https://evil.example/", "tag": "ev1"}) // replaces ev1
	st = appWait(t, base, "6", st.V)
	if len(st.Notes) != 2 {
		t.Fatalf("notes = %+v, want 2 (the same tag replaces)", st.Notes)
	}
	chat, ev := st.Notes[0], st.Notes[1]
	if chat.Title != "Luis" || !chat.Quiet || chat.URL != "/nayive/chat/?c=x" {
		t.Fatalf("chat note = %+v", chat)
	}
	if ev.Body != "10:45" || ev.URL != "/nayive/" || ev.ID <= chat.ID {
		t.Fatalf("event note = %+v (a foreign URL must not reach the app)", ev)
	}

	// Acked: gone, and only up to what the phone showed.
	jsonCall(t, anonymousWith(phoneToken), "POST", base+"/api/device/ack",
		`{"notes":`+itoa(int(chat.ID))+`}`, 200, nil)
	if left := srv.devices.notesFor(id); len(left) != 1 || left[0].ID != ev.ID {
		t.Fatalf("after ack: %+v", left)
	}

	// Revoked: the sender is told the target is gone, as for a dead subscription.
	jsonCall(t, client, "DELETE", base+"/api/device/"+id, "", 204, nil)
	if got := send(map[string]any{"title": "x"}); got != http.StatusGone {
		t.Fatalf("send to a revoked phone = %d, want 410", got)
	}
	if subs := srv.users.PushTargets("ana"); len(subs) != 2 || strings.HasPrefix(subs[1].Endpoint, appEndpoint) {
		t.Fatalf("after revoke: %+v", subs)
	}
}

// TestPushAppNotSeenLately (S6-02, N1-04): a phone seen lately stands in for
// its Chrome. One not seen for a while (its app may be dead) keeps its notes
// AND its Chrome gets web push too; one not seen for appNotesStale, its Chrome
// alone. A wait with notif=0 (the app cannot show every note): both - and
// with no Chrome subscribed the app still gets them; a wait without it
// (older APKs) is as before.
func TestPushAppNotSeenLately(t *testing.T) {
	shortHold(t)
	srv, ts, client := newTestServer(t)
	base := ts.URL
	signIn(t, client, base, "ana", "abc")
	var enrolled struct{ ID string }
	jsonCall(t, client, "POST", base+"/api/device/enrol",
		`{"t":"`+phoneToken+`","name":"Pixel","endpoint":"`+chromeInPhone+`"}`, 200, &enrolled)
	id := enrolled.ID
	chrome := testSub(t, chromeInPhone)
	srv.users.AddPushSub("ana", chrome.Endpoint, chrome.Keys.P256dh, chrome.Keys.Auth, "fr", "", nil)

	targets := func() (app, web bool, lang string) {
		for _, s := range srv.users.PushTargets("ana") {
			switch s.Endpoint {
			case appEndpoint + id:
				app, lang = true, s.Lang
			case chromeInPhone:
				web = true
			}
		}
		return
	}
	seenAgo := func(d time.Duration) {
		at := time.Now().Add(-d).Unix()
		srv.devices.mu.Lock()
		defer srv.devices.mu.Unlock()
		for i := range srv.devices.rows {
			if srv.devices.rows[i].ID == id {
				srv.devices.rows[i].Seen = at
			}
		}
		srv.devices.seen[id] = at
	}
	wait := func(query string) {
		req, _ := http.NewRequest("GET", base+"/api/device/wait?v=x&tz=Europe/Lisbon&lang=pt"+query, nil)
		req.Header.Set(deviceHeader, phoneToken)
		req.Header.Set("X-Nayive-App", "6")
		resp, err := anonymous().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		readBody(t, resp)
	}

	wait("")
	if app, web, _ := targets(); !app || web {
		t.Fatalf("seen just now: app %v, its Chrome %v - want the app alone", app, web)
	}
	seenAgo(3 * 24 * time.Hour)
	if app, web, lang := targets(); !app || !web || lang != "fr" {
		t.Fatalf("seen 3 days ago: app %v (%s), its Chrome %v - want both, the note in the Chrome's words", app, lang, web)
	}
	seenAgo(15 * 24 * time.Hour)
	if app, web, _ := targets(); app || !web {
		t.Fatalf("seen 15 days ago: app %v, its Chrome %v - want its Chrome alone", app, web)
	}

	wait("&notif=0")
	if app, web, _ := targets(); !app || !web {
		t.Fatalf("notif=0: app %v, its Chrome %v - want both (the app keeps them until it can show them, its SOS rings)", app, web)
	}
	srv.users.RemovePushSub("ana", chromeInPhone)
	if app, web, _ := targets(); !app || web {
		t.Fatalf("notif=0, no Chrome subscribed: app %v, its Chrome %v - want the app still (never nothing)", app, web)
	}
	srv.users.AddPushSub("ana", chrome.Endpoint, chrome.Keys.P256dh, chrome.Keys.Auth, "fr", "", nil)
	wait("")
	if app, web, _ := targets(); !app || web {
		t.Fatalf("a wait without notif=: app %v, its Chrome %v - want the app alone again", app, web)
	}
}

// TestPushAppUnackedNoteHeld (N1-04): the app from 1.5 does not ack a note it
// could not show. Its next wait, with the version it was given, is held as
// usual - no answer at once, again and again, with the CPU awake - and the
// note is still in it when the hold ends.
func TestPushAppUnackedNoteHeld(t *testing.T) {
	shortHold(t) // deviceHold = 5 s
	srv, ts, client := newTestServer(t)
	base := ts.URL
	signIn(t, client, base, "ana", "abc")
	var enrolled struct{ ID string }
	jsonCall(t, client, "POST", base+"/api/device/enrol", `{"t":"`+phoneToken+`","name":"Pixel"}`, 200, &enrolled)
	appWait(t, base, "15", "")
	app := PushSub{Endpoint: appEndpoint + enrolled.ID}
	if got, _ := deliverPush(srv.push, srv.users, quietLog(), "ana", app, map[string]any{"title": "Hola", "tag": "chat-1"}, 600); got != 201 {
		t.Fatalf("send = %d", got)
	}
	st := appWait(t, base, "15", "")
	if len(st.Notes) != 1 {
		t.Fatalf("the note is not in the wait: %+v", st.Notes)
	}

	start := time.Now()
	again := appWait(t, base, "15", st.V) // no ack: it could not be shown
	if took := time.Since(start); took < 4*time.Second {
		t.Fatalf("a wait with an un-acked note answered after %v, want it held (~5 s)", took)
	}
	if again.V != st.V || len(again.Notes) != 1 || again.Notes[0].ID != st.Notes[0].ID {
		t.Fatalf("after the hold: %+v, want the same note, same version", again)
	}
}

// anonymousWith is a client that sends the app's token on every request.
func anonymousWith(token string) *http.Client {
	c := *anonymous()
	base := c.Transport
	if base == nil {
		base = http.DefaultTransport
	}
	c.Transport = tokenTransport{token: token, base: base}
	return &c
}

type tokenTransport struct {
	token string
	base  http.RoundTripper
}

func (t tokenTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set(deviceHeader, t.token)
	return t.base.RoundTrip(r)
}
