package main

// The Assistant (assistant*.go, api_assistant.go) against a fake model: the
// permission on every route, one question that uses a tool, and mail_read
// leaving a message unread.

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func asstClient(t *testing.T, base, user, pass string) *http.Client {
	t.Helper()
	jar, _ := cookiejar.New(nil)
	c := &http.Client{Jar: jar, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	if user != "" {
		signIn(t, c, base, user, pass)
	}
	return c
}

func asstCall(t *testing.T, c *http.Client, method, url, body string) (int, string) {
	t.Helper()
	var rd io.Reader
	if body != "" {
		rd = strings.NewReader(body)
	}
	resp := do(t, c, method, url, rd, map[string]string{"Content-Type": "application/json"})
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(raw)
}

// TestAssistantGates: every route checks who asks, on the server.
func TestAssistantGates(t *testing.T) {
	_, ts, _ := newTestServer(t)
	nobody := asstClient(t, ts.URL, "", "")
	ana := asstClient(t, ts.URL, "ana", "abc") // a user nobody switched on
	admin := asstClient(t, ts.URL, "jefe", "secreto")

	userRoutes := []struct{ method, path, body string }{
		{"GET", "/api/assistant/own", ""},
		{"POST", "/api/assistant/own", `{"action":"save","on":true}`},
		{"GET", "/api/assistant/conv", ""},
		{"POST", "/api/assistant/ask", `{"text":"hola"}`},
		{"GET", "/api/assistant/trace?id=0123456789abcdef", ""},
		{"GET", "/api/assistant/status", ""},
	}
	for _, r := range userRoutes {
		if code, _ := asstCall(t, nobody, r.method, ts.URL+r.path, r.body); code != 401 {
			t.Errorf("%s %s with no session = %d, want 401", r.method, r.path, code)
		}
		if code, _ := asstCall(t, ana, r.method, ts.URL+r.path, r.body); code != 403 {
			t.Errorf("%s %s by a user switched off = %d, want 403", r.method, r.path, code)
		}
		if code, _ := asstCall(t, admin, r.method, ts.URL+r.path, r.body); code != 403 {
			t.Errorf("%s %s by the admin = %d, want 403", r.method, r.path, code)
		}
	}
	for _, m := range []string{"GET", "POST"} {
		if code, _ := asstCall(t, nobody, m, ts.URL+"/api/assistant/admin", `{"action":"test"}`); code != 401 {
			t.Errorf("%s admin with no session = %d, want 401", m, code)
		}
		if code, _ := asstCall(t, ana, m, ts.URL+"/api/assistant/admin", `{"action":"user","name":"ana","enabled":true}`); code != 403 {
			t.Errorf("%s admin by a user = %d, want 403", m, code)
		}
	}
	if code, body := asstCall(t, ana, "GET", ts.URL+"/api/assistant/me", ""); code != 200 || !strings.Contains(body, `"enabled":false`) {
		t.Errorf("me for a user switched off = %d %s", code, body)
	}

	// switched on by the admin: in; switched off again: out at once
	if code, body := asstCall(t, admin, "POST", ts.URL+"/api/assistant/admin", `{"action":"user","name":"ana","enabled":true}`); code != 200 {
		t.Fatalf("switch on = %d %s", code, body)
	}
	if code, _ := asstCall(t, ana, "GET", ts.URL+"/api/assistant/conv", ""); code != 200 {
		t.Errorf("conv once switched on = %d, want 200", code)
	}
	asstCall(t, admin, "POST", ts.URL+"/api/assistant/admin", `{"action":"user","name":"ana","enabled":false}`)
	if code, _ := asstCall(t, ana, "GET", ts.URL+"/api/assistant/conv", ""); code != 403 {
		t.Errorf("conv once switched off = %d, want 403", code)
	}
}

// fakeLLM answers like an "OpenAI compatible" server: the first call asks
// for trips_list, the next answers with what the tool said.
type fakeLLM struct {
	loop  bool // ask for a tool every time, until told the limit is reached
	mu    sync.Mutex
	calls int
	auth  string
	tool  string   // the tool result it was sent back
	tools []string // the names of the tools it was offered, last call
}

func (f *fakeLLM) serve(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Messages []map[string]any `json:"messages"`
		Tools    []struct {
			Function struct {
				Name string `json:"name"`
			} `json:"function"`
		} `json:"tools"`
	}
	json.NewDecoder(r.Body).Decode(&req)
	f.mu.Lock()
	f.calls++
	n := f.calls
	f.auth = r.Header.Get("Authorization")
	f.tools = nil
	for _, t := range req.Tools {
		f.tools = append(f.tools, t.Function.Name)
	}
	wrapUp := false
	for _, m := range req.Messages {
		if m["role"] == "tool" {
			f.tool, _ = m["content"].(string)
		}
		if text, _ := m["content"].(string); m["role"] == "user" && strings.Contains(text, "limit of steps") {
			wrapUp = true
		}
	}
	loop := f.loop
	f.mu.Unlock()
	if r.URL.Path != "/v1/chat/completions" {
		http.NotFound(w, r)
		return
	}
	msg := map[string]any{"role": "assistant", "content": "You go to Lisboa.\nCONFIDENCE: 4\nMORE: no"}
	if loop && wrapUp {
		msg["content"] = "I found only part of it.\n**CONFIDENCE: 2/5**\nMORE: yes"
	} else if n == 1 || loop {
		msg = map[string]any{"role": "assistant", "content": nil, "tool_calls": []any{map[string]any{
			"id": "c1", "type": "function", "function": map[string]any{"name": "trips_list", "arguments": "{}"}}}}
	}
	json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": msg}},
		"usage": map[string]any{"prompt_tokens": 100, "completion_tokens": 10}})
}

// TestAssistantAsk: a question that needs a tool, end to end.
func TestAssistantAsk(t *testing.T) {
	oldLocal, oldPort := bmAllowLocal, bmAllowPort
	bmAllowLocal, bmAllowPort = true, func(string) bool { return true }
	t.Cleanup(func() { bmAllowLocal, bmAllowPort = oldLocal, oldPort })

	fake := &fakeLLM{}
	llm := httptest.NewServer(http.HandlerFunc(fake.serve))
	t.Cleanup(llm.Close)

	srv, ts, _ := newTestServer(t)
	trip := filepath.Join(srv.cfg.HomesDir, "ana", "data", "trips", "lisboa")
	os.MkdirAll(trip, 0o755)
	os.WriteFile(filepath.Join(trip, "trip.json"), []byte(`{"destination":"Lisboa","startDate":"2027-05-01","endDate":"2027-05-05"}`), 0o644)

	admin := asstClient(t, ts.URL, "jefe", "secreto")
	for _, body := range []string{
		`{"action":"save","base_url":"` + llm.URL + `/v1/","model":"m1","month_tokens":100000}`,
		`{"action":"key","key":"k-123"}`,
		`{"action":"user","name":"ana","enabled":true}`,
	} {
		if code, got := asstCall(t, admin, "POST", ts.URL+"/api/assistant/admin", body); code != 200 {
			t.Fatalf("admin %s = %d %s", body, code, got)
		}
	}
	if _, got := asstCall(t, admin, "GET", ts.URL+"/api/assistant/admin", ""); strings.Contains(got, "k-123") || !strings.Contains(got, `"has_key":true`) {
		t.Fatalf("the settings must say a key is there and never show it: %s", got)
	}
	if info, err := os.Stat(filepath.Join(srv.cfg.ConfigDir, asstKeyFile)); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("the key file must be 0600: %v %v", info, err)
	}

	ana := asstClient(t, ts.URL, "ana", "abc")
	if code, got := asstCall(t, ana, "POST", ts.URL+"/api/assistant/ask", `{"text":"Where do I go next?"}`); code != 202 {
		t.Fatalf("ask = %d %s", code, got)
	}

	var conv struct {
		Messages []asstMsg `json:"messages"`
		Busy     bool      `json:"busy"`
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		_, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/conv", "")
		json.Unmarshal([]byte(got), &conv)
		if len(conv.Messages) == 2 && !conv.Busy {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("no answer: %s", got)
		}
		time.Sleep(50 * time.Millisecond)
	}
	ans := conv.Messages[1]
	if ans.Role != "assistant" || ans.Text != "You go to Lisboa." || ans.Error != "" || ans.Confidence == nil || *ans.Confidence != 4 || ans.More {
		t.Fatalf("answer = %+v", ans)
	}
	fake.mu.Lock()
	if fake.auth != "Bearer k-123" || !strings.Contains(fake.tool, "Lisboa") || fake.calls != 2 {
		t.Errorf("the model saw auth %q, tool result %q, %d calls", fake.auth, fake.tool, fake.calls)
	}
	fake.mu.Unlock()

	// the debug view: the tool, its result, the tokens
	code, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/trace?id="+ans.Trace, "")
	var tr asstTrace
	json.Unmarshal([]byte(got), &tr)
	if code != 200 || len(tr.Tools) != 1 || tr.Tools[0].Name != "trips_list" || !strings.Contains(tr.Tools[0].Result, "Lisboa") ||
		tr.In != 200 || tr.Out != 20 || len(tr.Calls) != 2 {
		t.Fatalf("trace = %d %s", code, got)
	}
	if use := srv.assistant.monthUse("ana"); use.In != 200 || use.Out != 20 {
		t.Errorf("tokens counted = %+v, want 200 in / 20 out", use)
	}
	// it only read: the trip is as it was
	if raw, _ := os.ReadFile(filepath.Join(trip, "trip.json")); !strings.Contains(string(raw), `"destination":"Lisboa"`) {
		t.Errorf("trip.json changed: %s", raw)
	}
}

// TestAssistantFrom: a question asked from Photos offers the model only the
// base and photos tools, and "from" is not saved in the conversation.
func TestAssistantFrom(t *testing.T) {
	oldLocal, oldPort := bmAllowLocal, bmAllowPort
	bmAllowLocal, bmAllowPort = true, func(string) bool { return true }
	t.Cleanup(func() { bmAllowLocal, bmAllowPort = oldLocal, oldPort })
	fake := &fakeLLM{}
	llm := httptest.NewServer(http.HandlerFunc(fake.serve))
	t.Cleanup(llm.Close)

	srv, ts, _ := newTestServer(t)
	srv.assistant.editConfig(func(c *asstConfig) { c.BaseURL, c.Model, c.Users = llm.URL+"/v1", "m1", []string{"ana"} })
	ana := asstClient(t, ts.URL, "ana", "abc")
	// the fake asks for trips_list first: refused where it is not offered
	for _, c := range []struct {
		from   string
		want   []string
		result string // what trips_list answered
	}{
		{"photos", []string{asstGrpBase, asstGrpPhotos}, "not available"},
		{"my_day", []string{asstGrpBase, asstGrpMail, asstGrpTrips}, `"trips":`}, // the My day button
	} {
		fake.mu.Lock()
		fake.calls = 0
		fake.mu.Unlock()
		if code, got := asstCall(t, ana, "POST", ts.URL+"/api/assistant/ask", `{"text":"How many photos?","from":"`+c.from+`"}`); code != 202 {
			t.Fatalf("ask = %d %s", code, got)
		}
		deadline := time.Now().Add(10 * time.Second)
		for srv.assistant.busy("ana") {
			if time.Now().After(deadline) {
				t.Fatal("no answer")
			}
			time.Sleep(50 * time.Millisecond)
		}

		fake.mu.Lock()
		names, result := fake.tools, fake.tool
		fake.mu.Unlock()
		if !strings.Contains(result, c.result) {
			t.Errorf("from=%s: trips_list answered %s, want %q in it", c.from, result, c.result)
		}
		groups := map[string]bool{}
		for _, n := range names {
			tool, ok := asstToolByName(n)
			if !ok {
				t.Fatalf("offered an unknown tool %q", n)
			}
			groups[tool.Group] = true
		}
		ok := len(groups) == len(c.want)
		for _, g := range c.want {
			ok = ok && groups[g]
		}
		if !ok {
			t.Errorf("from=%s offered the groups %v (tools %v), want %v", c.from, groups, names, c.want)
		}
	}
	raw, _ := os.ReadFile(filepath.Join(srv.cfg.HomesDir, "ana", "data", "assistant", "conv", time.Now().Format("2006-01")+".json"))
	if !strings.Contains(string(raw), "How many photos?") || strings.Contains(string(raw), `"from"`) {
		t.Errorf("conversation file: %s", raw)
	}
}

// TestAssistantMailRecent: mail_recent's list (asstMailRows with no words):
// the newest, or only the unread, and nothing is marked read.
func TestAssistantMailRecent(t *testing.T) {
	fj := newFakeJMAP(t)
	unread := fj.add("From: Hotel <h@x.test>\nTo: ana@fast.test\nSubject: Booking\n\nYour room is ready.\n", "mb-inbox", false)
	fj.add("From: Shop <s@x.test>\nTo: ana@fast.test\nSubject: Receipt\n\nThanks.\n", "mb-inbox", true)
	accts := []asstMailAcct{{ID: "a1", Email: "ana@fast.test", Prov: fakeJMAPProv(fj)}}

	all, _ := json.Marshal(asstMailRows(context.Background(), accts, "", false, 15))
	if !strings.Contains(string(all), "Booking") || !strings.Contains(string(all), "Receipt") {
		t.Errorf("recent = %s, want both", all)
	}
	only, _ := json.Marshal(asstMailRows(context.Background(), accts, "", true, 15))
	if !strings.Contains(string(only), "Booking") || strings.Contains(string(only), "Receipt") {
		t.Errorf("unread only = %s, want only Booking", only)
	}
	fj.mu.Lock()
	seen := fj.emails[unread].keywords["$seen"]
	fj.mu.Unlock()
	if seen {
		t.Fatal("mail_recent marked a message read")
	}
}

// TestAssistantMailPeek: mail_read's read leaves an unread message unread.
func TestAssistantMailPeek(t *testing.T) {
	fj := newFakeJMAP(t)
	id := fj.add("From: Hotel <h@x.test>\nTo: ana@fast.test\nSubject: Booking\n\nYour room is ready.\n", "mb-inbox", false)
	p := fakeJMAPProv(fj)
	var _ mailPeeker = p
	var _ mailPeeker = &imapProvider{}

	msg, err := p.MessagePeek(context.Background(), MailRef{Role: RoleInbox, ID: id})
	if err != nil || !strings.Contains(msg.Text, "room is ready") {
		t.Fatalf("peek: %v %q", err, msg.Text)
	}
	fj.mu.Lock()
	seen := fj.emails[id].keywords["$seen"]
	fj.mu.Unlock()
	if seen {
		t.Fatal("MessagePeek marked the message read")
	}
}

// TestAssistantTools: each read tool runs on a small home, and the Drive
// reader keeps to Drive's files.
func TestAssistantTools(t *testing.T) {
	oldGet := asstGetJSON
	asstGetJSON = func(_ context.Context, u string, dst any) error {
		if strings.Contains(u, "geocoding") {
			return json.Unmarshal([]byte(`{"results":[{"name":"Lisboa","country":"Portugal","latitude":38.72,"longitude":-9.14}]}`), dst)
		}
		return json.Unmarshal([]byte(`{"timezone":"Europe/Lisbon","current":{"temperature_2m":21}}`), dst)
	}
	t.Cleanup(func() { asstGetJSON = oldGet })

	srv, _, _ := newTestServer(t)
	data := filepath.Join(srv.cfg.HomesDir, "ana", "data")
	os.MkdirAll(filepath.Join(data, "trips", "lisboa"), 0o755)
	os.WriteFile(filepath.Join(data, "trips", "lisboa", "trip.json"), []byte(`{"destination":"Lisboa","startDate":"2027-05-01","endDate":"2027-05-05",
		"stages":[{"location":"Hotel Avenida","startDate":"2027-05-01","accommodation":"Avenida, room 12","notes":"check-in 15:00",
		"documents":[{"id":1,"name":"Booking.pdf","type":"application/pdf","kind":"booking","path":"files/Trips/booking.pdf"}]}]}`), 0o644)
	day := time.Now().Format("20060102")
	os.WriteFile(filepath.Join(data, "calendar.ics"), []byte("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:e1\r\nSUMMARY:Dentist\r\nDTSTART;VALUE=DATE:"+
		day+"\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"), 0o644)
	os.WriteFile(filepath.Join(data, "tasks.json"), []byte(`[{"id":1,"text":"Passport","done":false},{"id":2,"text":"Old","done":true}]`), 0o644)

	cases := []struct{ tool, args, want string }{
		{"trips_list", `{}`, `"id":"lisboa"`},
		{"trip_get", `{"id":"lisboa"}`, "check-in 15:00"},
		{"trip_documents", `{"id":"lisboa"}`, "Booking.pdf"},
		{"where_am_i", `{}`, `"known":false`},
		{"calendar_events", `{}`, "Dentist"},
		{"tasks_list", `{}`, "Passport"},
		{"mail_search", `{"query":"hotel"}`, `"messages":[]`},
		{"mail_recent", `{}`, `"messages":[]`},
		{"contacts_find", `{"query":"ana"}`, `"contacts":[]`},
		{"notes_find", `{"query":"ana"}`, `"notes":[]`},
		{"drive_find", `{"query":"mio"}`, "files/mio.txt"},
		{"drive_read_text", `{"path":"files/mio.txt"}`, "mío"},
		{"weather", `{"place":"Lisboa"}`, "Europe/Lisbon"},
	}
	for _, c := range cases {
		tool, _ := asstToolByName(c.tool)
		out, err := tool.Run(context.Background(), srv, "ana", json.RawMessage(c.args))
		raw, _ := json.Marshal(out)
		if err != nil || !strings.Contains(string(raw), c.want) {
			t.Errorf("%s(%s) = %s, %v; want %q in it", c.tool, c.args, raw, err, c.want)
		}
	}
	if got, _ := json.Marshal(mustRun(t, srv, "trip_get", `{"id":"lisboa"}`)); strings.Contains(string(got), "Booking.pdf") {
		t.Errorf("trip_get sent the documents: %s", got)
	}
	if got, _ := json.Marshal(mustRun(t, srv, "tasks_list", `{}`)); strings.Contains(string(got), "Old") {
		t.Errorf("tasks_list showed a done task: %s", got)
	}
	for _, p := range []string{"data/config.json", "../beto/files/suyo.txt", "files/../../beto/files/suyo.txt", "shared/x.txt"} {
		tool, _ := asstToolByName("drive_read_text")
		if _, err := tool.Run(context.Background(), srv, "ana", json.RawMessage(`{"path":`+jsonString(p)+`}`)); err == nil {
			t.Errorf("drive_read_text read %s", p)
		}
	}
}

func mustRun(t *testing.T, srv *Server, name, args string) any {
	t.Helper()
	tool, _ := asstToolByName(name)
	out, err := tool.Run(context.Background(), srv, "ana", json.RawMessage(args))
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return out
}

// TestAssistantRenameUser: Admin's rename moves the switch and the tokens;
// a delete drops them, so a new person given the name starts switched off.
func TestAssistantRenameUser(t *testing.T) {
	srv, ts, _ := newTestServer(t)
	admin := asstClient(t, ts.URL, "jefe", "secreto")
	asstCall(t, admin, "POST", ts.URL+"/api/assistant/admin", `{"action":"user","name":"ana","enabled":true}`)
	asstCall(t, admin, "POST", ts.URL+"/api/assistant/admin", `{"action":"user","name":"ana","server":false}`)
	asstCall(t, admin, "POST", ts.URL+"/api/assistant/admin", `{"action":"save","sub_user":"ana"}`)
	srv.assistant.addUsage("ana", 10, 2, false)

	if code, got := asstCall(t, admin, "POST", ts.URL+"/api/admin", `{"action":"rename-user","name":"ana","new_name":"anita"}`); code != 200 {
		t.Fatalf("rename = %d %s", code, got)
	}
	if srv.assistant.enabled("ana") || !srv.assistant.enabled("anita") {
		t.Fatal("the switch did not follow the rename")
	}
	if c, _ := srv.assistant.config(); c.SubUser != "anita" {
		t.Errorf("the plan user after the rename = %q", c.SubUser)
	}
	if u := srv.assistant.monthUse("anita"); u.In != 10 || u.Out != 2 {
		t.Errorf("tokens after the rename = %+v", u)
	}

	if code, got := asstCall(t, admin, "POST", ts.URL+"/api/admin", `{"action":"delete-user","name":"anita"}`); code != 200 {
		t.Fatalf("delete = %d %s", code, got)
	}
	if srv.assistant.enabled("anita") || srv.assistant.monthUse("anita").In != 0 {
		t.Fatal("a deleted user's switch or tokens stayed: a new account with the name would inherit them")
	}
	if c, _ := srv.assistant.config(); c.SubUser != "" {
		t.Errorf("a deleted user kept the plan: %q", c.SubUser)
	}
}

// TestAssistantWrapUp: a model that keeps asking for tools is told, at the
// last round, to answer from what it has - and that answer asks leave to
// keep looking, with its confidence.
func TestAssistantWrapUp(t *testing.T) {
	oldLocal, oldPort := bmAllowLocal, bmAllowPort
	bmAllowLocal, bmAllowPort = true, func(string) bool { return true }
	t.Cleanup(func() { bmAllowLocal, bmAllowPort = oldLocal, oldPort })
	fake := &fakeLLM{loop: true}
	llm := httptest.NewServer(http.HandlerFunc(fake.serve))
	t.Cleanup(llm.Close)

	srv, _, _ := newTestServer(t)
	a := srv.assistant
	a.editConfig(func(c *asstConfig) { c.BaseURL, c.Model, c.Users = llm.URL+"/v1", "m1", []string{"ana"} })
	now := time.Now().UnixMilli()
	a.appendMsg("ana", asstMsg{ID: "q1", Role: "user", Text: "Find my hotel", At: now})
	a.begin("ana")
	a.ask(context.Background(), "ana", "q1", "")

	msgs := a.readConv("ana", time.UnixMilli(now).Format("2006-01"))
	ans := msgs[len(msgs)-1]
	if ans.Error != "" || ans.Text != "I found only part of it." || !ans.More || ans.Confidence == nil || *ans.Confidence != 2 {
		t.Fatalf("answer at the limit = %+v", ans)
	}
	fake.mu.Lock()
	calls := fake.calls
	fake.mu.Unlock()
	if calls != asstMaxRounds {
		t.Errorf("%d model calls, want %d", calls, asstMaxRounds)
	}
	if a.busy("ana") {
		t.Error("still busy after the answer")
	}
}

// TestAssistantSubscription: the ChatGPT-plan way (the local bridge) and the
// problem the launcher and the app's (i) show.
func TestAssistantSubscription(t *testing.T) {
	srv, ts, _ := newTestServer(t)
	a := srv.assistant
	up := false
	a.bridgeUp = func(context.Context) bool { return up }

	admin := asstClient(t, ts.URL, "jefe", "secreto")
	for _, body := range []string{
		`{"action":"save","mode":"sub","sub_model":"gpt-x"}`,
		`{"action":"key","key":"k-123"}`,
		`{"action":"user","name":"ana","enabled":true}`,
	} {
		if code, got := asstCall(t, admin, "POST", ts.URL+"/api/assistant/admin", body); code != 200 {
			t.Fatalf("admin %s = %d %s", body, code, got)
		}
	}
	// the plan is for ONE user: nobody until picked, then only her
	if !a.source("ana").own {
		t.Error("sub mode, nobody picked: ana must need her own model")
	}
	if code, _ := asstCall(t, admin, "POST", ts.URL+"/api/assistant/admin", `{"action":"save","sub_user":"nadie"}`); code != 404 {
		t.Errorf("an unknown plan user = %d, want 404", code)
	}
	asstCall(t, admin, "POST", ts.URL+"/api/assistant/admin", `{"action":"save","sub_user":"ana"}`)
	if a.source("ana").own || !a.source("beto").own {
		t.Error("sub mode, ana picked: ana on the plan, beto on her own model")
	}
	if c, _ := a.config(); asstOwnOnly(asstConfig{Mode: "key", SubUser: c.SubUser}, "beto") {
		t.Error("API key mode: the plan user does not matter")
	}
	if code, _ := asstCall(t, admin, "POST", ts.URL+"/api/assistant/admin", `{"action":"save","mode":"other"}`); code != 400 {
		t.Errorf("an unknown mode = %d, want 400", code)
	}

	// the bridge, never the key
	c, key := a.config()
	if m, ok := a.newLLM(c, key).(openAILLM); !ok || m.base != asstBridgeURL || m.key != "" || m.model != "gpt-x" || m.client != asstBridgeHTTP {
		t.Fatalf("sub mode makes %+v", a.newLLM(c, key))
	}
	// the bridge client dials the bridge and nothing else
	for addr, want := range map[string]bool{"127.0.0.1:18080": true, "127.0.0.1:80": false, "10.0.0.1:18080": false, "[::1]:18080": false} {
		if got := asstBridgeControl("tcp", addr, nil) == nil; got != want {
			t.Errorf("asstBridgeControl(%s) allowed = %v, want %v", addr, got, want)
		}
	}

	ana := asstClient(t, ts.URL, "ana", "abc")
	problem := func() string {
		a.hmu.Lock()
		a.probeAt = time.Time{} // ask the bridge again
		a.hmu.Unlock()
		_, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/me", "")
		var me struct{ Problem string }
		json.Unmarshal([]byte(got), &me)
		return me.Problem
	}
	if p := problem(); p != asstProbBridge {
		t.Errorf("bridge down: problem = %q", p)
	}
	up = true
	if p := problem(); p != "" {
		t.Errorf("bridge up, no call yet: problem = %q", p)
	}
	ctx := context.Background()
	srv1 := a.serverSource()
	a.noteCall(ctx, srv1, &asstLLMError{Status: 401, Text: "signed out"})
	if p := problem(); p != asstProbAuth {
		t.Errorf("after a 401: problem = %q", p)
	}
	a.noteCall(ctx, srv1, &asstLLMError{Status: 429, Text: "limit", Until: time.Now().Add(time.Hour)})
	if p := problem(); p != asstProbLimit {
		t.Errorf("after a 429: problem = %q", p)
	}
	a.noteCall(ctx, srv1, &asstLLMError{Status: 429, Text: "limit", Until: time.Now().Add(-time.Minute)})
	if p := problem(); p != "" {
		t.Errorf("a limit already over: problem = %q", p)
	}
	// a real call to a bridge that is not there: "bridge", said with no address
	_, err := openAILLM{base: "http://127.0.0.1:1/v1", model: "m"}.Chat(ctx, nil, nil)
	a.noteCall(ctx, srv1, err)
	if f := a.recentFails(srv1, false)[0]; f.Kind != asstProbBridge || strings.Contains(f.Text, "127.0.0.1") || f.Raw != "" {
		t.Errorf("a refused dial = %+v", f)
	}
	// up but failing otherwise: a problem until a good call
	a.noteCall(ctx, srv1, &asstLLMError{Status: 500, Code: "server_error", Text: "boom"})
	if p := problem(); p != asstProbError {
		t.Errorf("bridge up, last call failed: problem = %q", p)
	}
	a.noteCall(ctx, srv1, nil)
	if p := problem(); p != "" {
		t.Errorf("a good call after a failure: problem = %q", p)
	}

	// the app's (i): tokens, cap, failures - no URL, no key
	code, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/status", "")
	if code != 200 || !strings.Contains(got, `"mode":"sub"`) || !strings.Contains(got, `boom"`) ||
		strings.Contains(got, "k-123") || strings.Contains(got, "127.0.0.1") {
		t.Errorf("status = %d %s", code, got)
	}
}

// TestAssistantOwnModel: a user's own model (⚙) - their URL with their key
// only, never the admin's; the cap is the server model's only; the admin can
// take the server's model away from someone.
func TestAssistantOwnModel(t *testing.T) {
	oldLocal, oldPort := bmAllowLocal, bmAllowPort
	bmAllowLocal, bmAllowPort = true, func(string) bool { return true }
	t.Cleanup(func() { bmAllowLocal, bmAllowPort = oldLocal, oldPort })
	fake := &fakeLLM{}
	llm := httptest.NewServer(http.HandlerFunc(fake.serve))
	t.Cleanup(llm.Close)

	srv, ts, _ := newTestServer(t)
	a := srv.assistant
	admin := asstClient(t, ts.URL, "jefe", "secreto")
	for _, body := range []string{
		`{"action":"save","base_url":"https://server.example/v1","model":"srv-m","month_tokens":50}`,
		`{"action":"key","key":"admin-key"}`,
		`{"action":"user","name":"ana","enabled":true}`,
	} {
		if code, got := asstCall(t, admin, "POST", ts.URL+"/api/assistant/admin", body); code != 200 {
			t.Fatalf("admin %s = %d %s", body, code, got)
		}
	}
	ana := asstClient(t, ts.URL, "ana", "abc")
	if code, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/own", ""); code != 200 || !strings.Contains(got, `"server":true`) ||
		!strings.Contains(got, `"on":false`) || !strings.Contains(got, `"server_model":"srv-m"`) || !strings.Contains(got, `"own_only":false`) {
		t.Fatalf("own at first = %d %s", code, got)
	}
	// on, with no key of her own: her URL gets NO key at all
	if code, got := asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"save","on":true,"base_url":"`+llm.URL+`/v1","model":"mine"}`); code != 200 {
		t.Fatalf("save own = %d %s", code, got)
	}
	src := a.source("ana")
	if !src.own || src.key != "" || src.c.BaseURL != llm.URL+"/v1" || src.c.Mode != "key" {
		t.Fatalf("source = %+v", src)
	}
	if code, got := asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"test"}`); code != 200 || !strings.Contains(got, `"in":100`) { // it reached her URL
		t.Fatalf("own test = %d %s", code, got)
	}
	fake.mu.Lock()
	if fake.auth != "" {
		t.Errorf("her own URL was sent a key: %q", fake.auth)
	}
	fake.mu.Unlock()
	// her key: stored 0600, sent to her URL, never shown
	asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"key","key":"ana-key"}`)
	_, keyFile := a.ownFiles("ana")
	if info, err := os.Stat(keyFile); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("own key file: %v %v", info, err)
	}
	if _, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/own", ""); strings.Contains(got, "ana-key") || !strings.Contains(got, `"has_key":true`) {
		t.Fatalf("own settings must say a key is there and never show it: %s", got)
	}
	asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"test"}`)
	fake.mu.Lock()
	if fake.auth != "Bearer ana-key" {
		t.Errorf("her URL got auth %q, want her key", fake.auth)
	}
	fake.mu.Unlock()
	// her key removed ("" from ⚙): gone from disk, has_key false; set again for the rest
	asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"key","key":""}`)
	if _, err := os.Stat(keyFile); !os.IsNotExist(err) {
		t.Errorf("removed key still on disk: %v", err)
	}
	if _, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/own", ""); !strings.Contains(got, `"has_key":false`) {
		t.Errorf("after removing the key: %s", got)
	}
	asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"key","key":"ana-key"}`)
	// tokens on her own model: counted apart, no cap
	a.addUsage("ana", 100, 100, true)
	if code, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/status", ""); code != 200 || !strings.Contains(got, `"mode":"own"`) || !strings.Contains(got, `"cap":0`) || !strings.Contains(got, `"own_in":100`) {
		t.Errorf("status on her own model = %d %s", code, got)
	}
	// off again, and the admin takes the server's model from her: "own"
	asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"save","on":false}`)
	if src := a.source("ana"); src.own || src.key != "admin-key" {
		t.Errorf("switched off: source = %+v", src)
	}
	asstCall(t, admin, "POST", ts.URL+"/api/assistant/admin", `{"action":"user","name":"ana","server":false}`)
	if !a.enabled("ana") {
		t.Fatal("the server switch must not switch the Assistant off")
	}
	// own only: her own settings answer her even with her switch off, never the admin's key
	if src := a.source("ana"); !src.own || src.key != "ana-key" || src.c.BaseURL != llm.URL+"/v1" || src.unset != "" {
		t.Errorf("own only, switch off: source = %+v", src)
	}
	if _, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/own", ""); !strings.Contains(got, `"own_only":true`) ||
		!strings.Contains(got, `"server":false`) || !strings.Contains(got, `"server_model":""`) {
		t.Errorf("own settings, own only = %s", got)
	}
	// own only with nothing set: "own"
	asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"save","model":""}`)
	if src := a.source("ana"); src.unset != asstProbOwn || src.key == "admin-key" {
		t.Errorf("no server model for her: source = %+v", src)
	}
	_, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/me", "")
	if !strings.Contains(got, `"problem":"own"`) {
		t.Errorf("me without a model = %s", got)
	}
	// her failures are hers: the server's health does not show them
	a.noteCall(context.Background(), asstSource{own: true, id: "ana"}, &asstLLMError{Status: 401, Text: "bad key"})
	if len(a.recentFails(a.serverSource(), true)) != 0 {
		t.Error("a user's own failure shows in the server's health")
	}
}

// TestAssistantPhotos: the photo tools answer from Photos' cache, from the
// EXIF they read themselves and from the notes, and keep to Drive's folders.
func TestAssistantPhotos(t *testing.T) {
	oldGet := asstGetJSON
	asstGetJSON = func(_ context.Context, _ string, dst any) error {
		return json.Unmarshal([]byte(`{"results":[{"name":"Lisboa","country":"Portugal","latitude":38.72,"longitude":-9.14}]}`), dst)
	}
	t.Cleanup(func() { asstGetJSON = oldGet })

	srv, _, _ := newTestServer(t)
	home := filepath.Join(srv.cfg.HomesDir, "ana")
	os.MkdirAll(filepath.Join(home, "files", "Fotos", "copia"), 0o755)
	os.MkdirAll(filepath.Join(home, "data", "photos"), 0o755)

	// a: EXIF read here (date + Lisbon); a2: the same photo kept twice
	lisbon := exifJPEG(t, []ifdEntry{asciiEntry(0x9003, "2024:08:03 18:20:00")},
		gpsEntries(38.722, -9.139, time.Date(2024, 8, 3, 17, 20, 0, 0, time.UTC), 0))
	os.WriteFile(filepath.Join(home, "files", "Fotos", "a.jpg"), lisbon, 0o644)
	os.WriteFile(filepath.Join(home, "files", "Fotos", "copia", "a2.jpg"), lisbon, 0o644)
	// b: no EXIF in the file; Photos' cache knows its date
	b := filepath.Join(home, "files", "Fotos", "b.jpg")
	os.WriteFile(b, append(plainJPEG(t), 0), 0o644)
	info, _ := os.Stat(b)
	os.WriteFile(filepath.Join(home, "data", "photos", "scan-cache.json"), []byte(`{"files/Fotos/b.jpg":{"size":`+
		strconv.FormatInt(info.Size(), 10)+`,"mtime":`+strconv.FormatInt(info.ModTime().Unix(), 10)+
		`,"ts":0,"dt":"2023:05:01 10:00:00","lat":null,"lon":null}}`), 0o644)
	// c: no date anywhere
	os.WriteFile(filepath.Join(home, "files", "Fotos", "c.jpg"), plainJPEG(t), 0o644)
	os.WriteFile(filepath.Join(home, "data", "photos", "comments.json"), []byte(`{"files/Fotos/a.jpg":"boda de Ana"}`), 0o644)

	cases := []struct {
		tool, args string
		want       []string
	}{
		{"photos_find", `{}`, []string{`"total":4`, `"2024":2`, `"2023":1`}},
		{"photos_find", `{"place":"Lisboa"}`, []string{`"total":2`, "Lisboa, Portugal, within 25 km", `"lat":38.722`}},
		{"photos_find", `{"from":"2023-01-01","to":"2023-12-31"}`, []string{`"total":1`, "files/Fotos/b.jpg", `"taken":"2023-05-01 10:00"`}},
		{"photos_find", `{"missing":"date"}`, []string{`"total":1`, "files/Fotos/c.jpg", `"file_date":true`}},
		{"photos_find", `{"missing":"place"}`, []string{`"total":2`}},
		{"photos_find", `{"query":"BODA"}`, []string{`"total":1`, "boda de Ana"}},
		{"photos_find", `{"folder":"files/Fotos/copia"}`, []string{`"total":1`, "a2.jpg"}},
		{"photos_duplicates", `{}`, []string{`"total_groups":1`, "files/Fotos/a.jpg", "files/Fotos/copia/a2.jpg"}},
	}
	for _, c := range cases {
		raw, _ := json.Marshal(mustRun(t, srv, c.tool, c.args))
		for _, w := range c.want {
			if !strings.Contains(string(raw), w) {
				t.Errorf("%s(%s) = %s; want %q in it", c.tool, c.args, raw, w)
			}
		}
	}
	for _, f := range []string{"data", "../beto/files", "shared/x"} {
		tool, _ := asstToolByName("photos_find")
		if _, err := tool.Run(context.Background(), srv, "ana", json.RawMessage(`{"folder":`+jsonString(f)+`}`)); err == nil {
			t.Errorf("photos_find walked %s", f)
		}
	}
}
