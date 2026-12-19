package main

// The Assistant's own notices (assistant_schedule.go) on a fake clock and a
// fake model: what is due when, on which clock, once only, and what a failed
// model call or a busy user does.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// noteLLM is a fake model for notices: it answers a fixed text, or fails.
type noteLLM struct {
	mu    sync.Mutex
	fail  bool
	calls int
	tools int    // tools offered, last call
	asked string // the last user message
}

func (f *noteLLM) serve(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Messages []map[string]any `json:"messages"`
		Tools    []any            `json:"tools"`
	}
	json.NewDecoder(r.Body).Decode(&req)
	f.mu.Lock()
	f.calls++
	f.tools = len(req.Tools)
	for _, m := range req.Messages {
		if m["role"] == "user" {
			f.asked, _ = m["content"].(string)
		}
	}
	fail := f.fail
	f.mu.Unlock()
	if fail {
		http.Error(w, "down", http.StatusInternalServerError)
		return
	}
	json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": map[string]any{
		"role": "assistant", "content": "Good morning: Lisboa soon.\nCONFIDENCE: 5\nMORE: no"}}},
		"usage": map[string]any{"prompt_tokens": 50, "completion_tokens": 5}})
}

func (f *noteLLM) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

// noteSetup: a server whose model is the fake one, with ana switched on, and
// a noticer whose weather is a stub (no Internet in tests).
func noteSetup(t *testing.T) (*Server, *noteLLM, *asstNoticer) {
	t.Helper()
	oldLocal, oldPort := bmAllowLocal, bmAllowPort
	bmAllowLocal, bmAllowPort = true, func(string) bool { return true }
	t.Cleanup(func() { bmAllowLocal, bmAllowPort = oldLocal, oldPort })
	fake := &noteLLM{}
	llm := httptest.NewServer(http.HandlerFunc(fake.serve))
	t.Cleanup(llm.Close)
	srv, _, _ := newTestServer(t)
	a := srv.assistant
	if !a.editConfig(func(c *asstConfig) { c.BaseURL, c.Model, c.Users = llm.URL+"/v1", "m", []string{"ana"} }) {
		t.Fatal("config not saved")
	}
	a.setKey("k")
	n := newAsstNoticer(a)
	real := n.tool
	n.tool = func(ctx context.Context, user, name string, args map[string]any) (any, error) {
		if name == "weather" {
			return map[string]any{"sunny": true}, nil
		}
		return real(ctx, user, name, args)
	}
	return srv, fake, n
}

func TestAssistantNotices(t *testing.T) {
	srv, fake, n := noteSetup(t)
	a := srv.assistant
	home := a.userLoc("ana")
	ctx := context.Background()
	at := func(day, hhmm string, loc *time.Location) time.Time {
		tm, err := time.ParseInLocation("2006-01-02 15:04", day+" "+hhmm, loc)
		if err != nil {
			t.Fatal(err)
		}
		return tm
	}
	notices := func(month string) []asstMsg {
		var out []asstMsg
		for _, m := range a.readConv("ana", month) {
			if len(m.Notice) > 0 {
				out = append(out, m)
			}
		}
		return out
	}

	// A morning with no trip near and nothing in the calendar: marked, no call.
	n.tick(ctx, at("2027-03-01", "08:00", home))
	if fake.count() != 0 {
		t.Fatalf("an empty morning called the model")
	}
	if _, ok := a.readNoticesDone("ana")["morning@2027-03-01"]; !ok {
		t.Fatalf("the empty morning was not marked")
	}

	// A trip to Lisboa on 2027-05-10; its first stage at 10:00 on the Azores' clock.
	trip := filepath.Join(srv.cfg.HomesDir, "ana", "data", "trips", "lisboa")
	os.MkdirAll(trip, 0o755)
	os.WriteFile(filepath.Join(trip, "trip.json"), []byte(`{"destination":"Lisboa","startDate":"2027-05-10","endDate":"2027-05-12",
		"stages":[{"location":"Lisboa","startDate":"2027-05-10","startTime":"10:00","tz":"Atlantic/Azores"}]}`), 0o644)

	// 30 days before, at the morning hour: one notice, morning + papers, no tools.
	n.tick(ctx, at("2027-04-10", "08:00", home))
	got := notices("2027-04")
	if fake.count() != 1 || len(got) != 1 || got[0].Text != "Good morning: Lisboa soon." ||
		!slices.Contains(got[0].Notice, asstNotePapers) || !slices.Contains(got[0].Notice, asstNoteMorning) {
		t.Fatalf("papers notice: %d calls, %+v", fake.count(), got)
	}
	if fake.tools != 0 || !strings.Contains(fake.asked, "Lisboa") {
		t.Errorf("the model was offered %d tools and told %q", fake.tools, fake.asked)
	}
	// once only: the next minute, and after a restart
	n.tick(ctx, at("2027-04-10", "08:01", home))
	newAsstNoticer(a).tick(ctx, at("2027-04-10", "08:05", home))
	if fake.count() != 1 {
		t.Fatalf("a notice was given again: %d calls", fake.count())
	}

	// Busy (a question under way): nothing, nothing marked; free again: given.
	a.begin("ana")
	n.tick(ctx, at("2027-05-03", "08:00", home))
	a.end("ana")
	if fake.count() != 1 {
		t.Fatalf("a notice ran while the user was busy")
	}
	n.tick(ctx, at("2027-05-03", "08:01", home))
	if fake.count() != 2 {
		t.Fatalf("the luggage notice did not come once the user was free")
	}

	// A failed model call: tried again, then a failed message after asstNoteRetry.
	fake.mu.Lock()
	fake.fail = true
	fake.mu.Unlock()
	n.tick(ctx, at("2027-05-09", "08:00", home))
	n.tick(ctx, at("2027-05-09", "08:10", home))
	if c := fake.count(); c != 4 || len(notices("2027-05")) != 1 {
		t.Fatalf("failing: %d calls, %d notices; want 4 and 1", c, len(notices("2027-05")))
	}
	n.tick(ctx, at("2027-05-09", "08:31", home))
	got = notices("2027-05")
	if len(got) != 2 || got[1].Error != asstErrLLM || !slices.Contains(got[1].Notice, asstNoteEve) {
		t.Fatalf("after the retries: %+v", got)
	}
	fake.mu.Lock()
	fake.fail = false
	fake.mu.Unlock()

	// The departure day is on the stage's clock: morning, departure and the
	// stage (10:00 - 120 min) all at 08:00 in the Azores, in one notice.
	azores, _ := time.LoadLocation("Atlantic/Azores")
	n.tick(ctx, at("2027-05-10", "07:59", azores))
	before := fake.count()
	n.tick(ctx, at("2027-05-10", "08:00", azores))
	got = notices("2027-05")
	last := got[len(got)-1]
	if fake.count() != before+1 || !slices.Contains(last.Notice, asstNoteStage) || !slices.Contains(last.Notice, asstNoteDeparture) ||
		!slices.Contains(last.Notice, asstNoteMorning) {
		t.Fatalf("departure day: %d calls, last %+v", fake.count()-before, last)
	}

	// Quiet hours: a morning set at 06:00 moves to their end, 07:00.
	set := asstNoticeDefault
	set.Morning = "06:00"
	if p := n.due("ana", set, at("2027-06-01", "06:00", home)); len(p) != 0 {
		t.Errorf("a point inside quiet hours is due: %+v", p)
	}
	if p := n.due("ana", set, at("2027-06-01", "07:00", home)); len(p) != 1 || p[0].kind != asstNoteMorning {
		t.Errorf("the morning did not move to 07:00: %+v", p)
	}

	// Switched off by the admin: nothing.
	a.editConfig(func(c *asstConfig) { c.Users = nil })
	before = fake.count()
	n.tick(ctx, at("2027-05-11", "08:00", azores))
	if fake.count() != before {
		t.Fatalf("a notice for a user switched off")
	}
}

// The ⚙ settings: checked, saved, read back with the defaults filled in.
func TestAssistantNoticeSettings(t *testing.T) {
	srv, ts, _ := newTestServer(t)
	srv.assistant.editConfig(func(c *asstConfig) { c.Users = []string{"ana"} })
	ana := asstClient(t, ts.URL, "ana", "abc")
	if code, _ := asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"save","notices":{"morning":"8:00"}}`); code != 400 {
		t.Errorf("a bad time = %d, want 400", code)
	}
	if code, _ := asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"save","notices":{"off":["nope"]}}`); code != 400 {
		t.Errorf("an unknown kind = %d, want 400", code)
	}
	if code, got := asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"save","notices":{"off":["evening"],"morning":"07:30","lead":90}}`); code != 200 {
		t.Fatalf("save = %d %s", code, got)
	}
	_, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/own", "")
	var own struct{ Notices asstNoticeSet }
	json.Unmarshal([]byte(got), &own)
	if want := (asstNoticeSet{Off: []string{"evening"}, Morning: "07:30", Evening: "21:00", Lead: 90, QuietFrom: "23:00", QuietTo: "07:00"}); !slices.Equal(own.Notices.Off, want.Off) ||
		own.Notices.Morning != want.Morning || own.Notices.Evening != want.Evening || own.Notices.Lead != 90 || own.Notices.QuietFrom != "23:00" {
		t.Fatalf("notices read back: %s", got)
	}
}
