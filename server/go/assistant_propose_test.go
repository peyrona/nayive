package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// proposeLLM asks, on its first call, for the tools in `calls` (name ->
// arguments) all at once, then answers in plain text. It keeps what each
// tool answered and which tools it was offered.
type proposeLLM struct {
	calls   [][2]string
	mu      sync.Mutex
	n       int
	results []string
	offered []string
}

func (f *proposeLLM) serve(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Messages []map[string]any `json:"messages"`
		Tools    []struct {
			Function struct{ Name string } `json:"function"`
		} `json:"tools"`
	}
	json.NewDecoder(r.Body).Decode(&req)
	f.mu.Lock()
	f.n++
	n := f.n
	f.offered = nil
	for _, t := range req.Tools {
		f.offered = append(f.offered, t.Function.Name)
	}
	f.results = nil
	for _, m := range req.Messages {
		if m["role"] == "tool" {
			s, _ := m["content"].(string)
			f.results = append(f.results, s)
		}
	}
	f.mu.Unlock()
	msg := map[string]any{"role": "assistant", "content": "I proposed it.\nCONFIDENCE: 4\nMORE: no"}
	if n == 1 {
		var tcs []any
		for i, c := range f.calls {
			tcs = append(tcs, map[string]any{"id": "c" + itoa(i), "type": "function",
				"function": map[string]any{"name": c[0], "arguments": c[1]}})
		}
		msg = map[string]any{"role": "assistant", "content": nil, "tool_calls": tcs}
	}
	json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": msg}},
		"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5}})
}

func asstWaitIdle(t *testing.T, srv *Server, user string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for srv.assistant.busy(user) {
		if time.Now().After(deadline) {
			t.Fatal("no answer")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// TestAssistantPropose: the model proposes, the answer names the proposals,
// the app reads one and marks it applied or dismissed. Nothing of an app's
// data is written. A question from eMail is not offered propose_trip.
func TestAssistantPropose(t *testing.T) {
	oldLocal, oldPort := bmAllowLocal, bmAllowPort
	bmAllowLocal, bmAllowPort = true, func(string) bool { return true }
	t.Cleanup(func() { bmAllowLocal, bmAllowPort = oldLocal, oldPort })

	fake := &proposeLLM{calls: [][2]string{
		{"propose_events", `{"title":"Dentist","events":[{"title":"Dentist","date":"2027-01-10","time":"9:30"}]}`},
		{"propose_trip", `{"kind":"stages","trip":"lisboa","stages":[{"location":"Sintra","start_date":"2027-05-03","transport":"TRAIN"}]}`},
	}}
	llm := httptest.NewServer(http.HandlerFunc(fake.serve))
	t.Cleanup(llm.Close)

	srv, ts, _ := newTestServer(t)
	srv.assistant.editConfig(func(c *asstConfig) { c.BaseURL, c.Model, c.Users = llm.URL+"/v1", "m1", []string{"ana"} })
	trip := filepath.Join(srv.cfg.HomesDir, "ana", "data", "trips", "lisboa")
	os.MkdirAll(trip, 0o755)
	tripBody := []byte(`{"id":"t-77","destination":"Lisboa","startDate":"2027-05-01","endDate":"2027-05-05","stages":[]}`)
	os.WriteFile(filepath.Join(trip, "trip.json"), tripBody, 0o644)

	ana := asstClient(t, ts.URL, "ana", "abc")
	if code, got := asstCall(t, ana, "POST", ts.URL+"/api/assistant/ask", `{"text":"Add the dentist and Sintra"}`); code != 202 {
		t.Fatalf("ask = %d %s", code, got)
	}
	asstWaitIdle(t, srv, "ana")

	var conv struct {
		Messages  []asstMsg `json:"messages"`
		Proposals map[string]struct{ Type, Title, Status string }
	}
	_, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/conv", "")
	json.Unmarshal([]byte(got), &conv)
	if len(conv.Messages) != 2 || len(conv.Messages[1].Proposals) != 2 {
		t.Fatalf("conv = %s", got)
	}
	ev, st := conv.Messages[1].Proposals[0], conv.Messages[1].Proposals[1]
	if c := conv.Proposals[ev]; c.Type != asstPropEvents || c.Status != "open" || c.Title != "Dentist" {
		t.Errorf("card of the events = %+v", c)
	}
	if c := conv.Proposals[st]; c.Type != asstPropTripStages || c.Title != "Lisboa" {
		t.Errorf("card of the stages = %+v", c)
	}

	// the app reads one: fixed ids made here, the trip by Trips' own id
	code, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/proposal/"+st, "")
	var p struct {
		Data struct {
			Trip   asstPropTrip
			Stages []asstPropStage
		}
	}
	json.Unmarshal([]byte(got), &p)
	if code != 200 || string(p.Data.Trip.ID) != `"t-77"` || len(p.Data.Stages) != 1 || !asstPropIDRe.MatchString(p.Data.Stages[0].ID) ||
		p.Data.Stages[0].Transport != "train" {
		t.Fatalf("proposal = %d %s", code, got)
	}
	if _, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/proposal/"+ev, ""); !strings.Contains(got, `"time":"09:30"`) {
		t.Errorf("the event's time is not HH:MM: %s", got)
	}

	// applied, discarded; bad ones refused
	if code, got := asstCall(t, ana, "POST", ts.URL+"/api/assistant/proposal/"+st+"/done", `{"result":"applied"}`); code != 200 {
		t.Fatalf("done = %d %s", code, got)
	}
	if code, _ := asstCall(t, ana, "POST", ts.URL+"/api/assistant/proposal/"+ev+"/done", `{"result":"dismissed"}`); code != 200 {
		t.Fatalf("dismiss = %d", code)
	}
	for _, c := range []struct{ method, path, body string }{
		{"POST", "/api/assistant/proposal/" + ev + "/done", `{"result":"maybe"}`},
		{"POST", "/api/assistant/proposal/0123456789abcdef/done", `{"result":"applied"}`},
		{"GET", "/api/assistant/proposal/0123456789abcdef", ""},
		{"GET", "/api/assistant/proposal/../conv", ""},
	} {
		if code, _ := asstCall(t, ana, c.method, ts.URL+c.path, c.body); code == 200 {
			t.Errorf("%s %s %s = 200", c.method, c.path, c.body)
		}
	}
	_, got = asstCall(t, ana, "GET", ts.URL+"/api/assistant/conv", "")
	json.Unmarshal([]byte(got), &conv)
	if conv.Proposals[st].Status != "applied" || conv.Proposals[ev].Status != "dismissed" {
		t.Errorf("states = %+v", conv.Proposals)
	}
	// another user (switched off) cannot read it
	beto := asstClient(t, ts.URL, "beto", "xyz")
	if code, _ := asstCall(t, beto, "GET", ts.URL+"/api/assistant/proposal/"+st, ""); code != 403 {
		t.Errorf("another user read a proposal: %d", code)
	}
	// nothing of Trips was written
	if raw, _ := os.ReadFile(filepath.Join(trip, "trip.json")); string(raw) != string(tripBody) {
		t.Errorf("trip.json changed: %s", raw)
	}

	// from eMail: propose_trip is not offered, and refused when asked by name
	fake.mu.Lock()
	fake.n = 0
	fake.mu.Unlock()
	asstCall(t, ana, "POST", ts.URL+"/api/assistant/ask", `{"text":"again","from":"email"}`)
	asstWaitIdle(t, srv, "ana")
	fake.mu.Lock()
	offered, results := strings.Join(fake.offered, ","), strings.Join(fake.results, "|")
	fake.mu.Unlock()
	if strings.Contains(offered, "propose_trip") || !strings.Contains(offered, "propose_events") || !strings.Contains(offered, "propose_tasks") {
		t.Errorf("from=email offered %s", offered)
	}
	if !strings.Contains(results, "not available") {
		t.Errorf("propose_trip ran from eMail: %s", results)
	}
	_, got = asstCall(t, ana, "GET", ts.URL+"/api/assistant/conv", "")
	json.Unmarshal([]byte(got), &conv)
	if last := conv.Messages[len(conv.Messages)-1]; len(last.Proposals) != 1 {
		t.Errorf("from eMail: proposals of the answer = %v", last.Proposals)
	}
}

// TestAssistantProposeTools: what the propose_* tools accept and refuse.
func TestAssistantProposeTools(t *testing.T) {
	srv, _, _ := newTestServer(t)
	trip := filepath.Join(srv.cfg.HomesDir, "ana", "data", "trips", "lisboa")
	os.MkdirAll(trip, 0o755)
	os.WriteFile(filepath.Join(trip, "trip.json"), []byte(`{"id":"t-77","destination":"Lisboa","startDate":"2027-05-01"}`), 0o644)
	// a trip made by hand: Trips' id is a number (Date.now()), and stays one
	porto := filepath.Join(srv.cfg.HomesDir, "ana", "data", "trips", "porto")
	os.MkdirAll(porto, 0o755)
	os.WriteFile(filepath.Join(porto, "trip.json"), []byte(`{"id":1734000000000,"destination":"Porto","startDate":"2027-06-01"}`), 0o644)
	noID := filepath.Join(srv.cfg.HomesDir, "ana", "data", "trips", "noid")
	os.MkdirAll(noID, 0o755)
	os.WriteFile(filepath.Join(noID, "trip.json"), []byte(`{"id":{"x":1},"destination":"X"}`), 0o644)

	run := &asstRun{}
	ctx := context.WithValue(context.Background(), asstRunKey{}, run)
	try := func(name, args string) error {
		tool, _ := asstToolByName(name)
		_, err := tool.Run(ctx, srv, "ana", json.RawMessage(args))
		return err
	}
	bad := []struct{ tool, args string }{
		{"propose_trip", `{"kind":"new","destination":"Porto","start_date":"2027-05-01"}`},                           // no end
		{"propose_trip", `{"kind":"new","destination":"Porto","start_date":"2027-05-05","end_date":"2027-05-01"}`},   // backwards
		{"propose_trip", `{"kind":"stages","trip":"nowhere","stages":[{"location":"x","start_date":"2027-05-01"}]}`}, // no such trip
		{"propose_trip", `{"kind":"stages","trip":"../beto","stages":[{"location":"x","start_date":"2027-05-01"}]}`}, // out of the home
		{"propose_trip", `{"kind":"stages","trip":"lisboa","stages":[{"location":"x","start_date":"2027-02-30"}]}`},  // no such day
		{"propose_trip", `{"kind":"stages","trip":"lisboa","stages":[{"location":"x","start_date":"2027-05-01","start_time":"25:00"}]}`},
		{"propose_trip", `{"kind":"edit","trip":"lisboa"}`},
		{"propose_tasks", `{"subtasks":["Passport"]}`},               // items with no trip
		{"propose_tasks", `{"trip":"noid","subtasks":["Passport"]}`}, // a trip.json id Trips never makes
		{"propose_tasks", `{"tasks":[{"text":"  "}]}`},
		{"propose_events", `{"events":[{"title":"x","date":"2027-01-10","time":"10:00","end_time":"09:00"}]}`},
		{"propose_events", `{"events":[]}`},
		{"propose_message", `{"text":"   "}`},
	}
	for _, c := range bad {
		if err := try(c.tool, c.args); err == nil {
			t.Errorf("%s(%s) was accepted", c.tool, c.args)
		}
	}
	if len(run.proposals) != 0 {
		t.Fatalf("a refused proposal was kept: %+v", run.proposals)
	}

	good := []struct{ tool, args string }{
		{"propose_trip", `{"kind":"new","destination":"Porto","start_date":"2027-05-01","end_date":"2027-05-05",
			"stages":[{"location":"Porto","start_date":"2027-05-01","start_time":"10:30","transport":"plane"}]}`},
		{"propose_tasks", `{"trip":"lisboa","subtasks":["Passport"," ","Adapter"],"tasks":[{"text":"Pay insurance","subtasks":["Call"]}]}`},
		{"propose_events", `{"events":[{"title":"Flight","date":"2027-05-01","time":"","end_time":"12:00"}]}`},
	}
	for _, c := range good {
		if err := try(c.tool, c.args); err != nil {
			t.Errorf("%s(%s): %v", c.tool, c.args, err)
		}
	}
	if err := try("propose_tasks", `{"trip":"porto","subtasks":["Sunscreen"]}`); err != nil {
		t.Fatal(err)
	}
	if raw, _ := json.Marshal(run.proposals[len(run.proposals)-1]); !strings.Contains(string(raw), `"id":1734000000000`) {
		t.Errorf("a numeric trip id must stay a number: %s", raw)
	}
	if err := try("propose_message", `{"text":"one too many"}`); err == nil {
		t.Errorf("a fifth proposal in one answer was accepted")
	}
	if len(run.proposals) != 4 {
		t.Fatalf("%d proposals kept, want 4", len(run.proposals))
	}
	raw, _ := json.Marshal(run.proposals)
	for _, want := range []string{`"type":"trip.new"`, `"transport":"other"`, `"destination":"Porto"`, // unknown transport -> other
		`"tasks.add"`, `"id":"t-77"`, `"text":"Adapter"`, `"calendar.add"`, `"end_time":""`, `"status":"open"`} {
		if !strings.Contains(string(raw), want) {
			t.Errorf("proposals miss %s: %s", want, raw)
		}
	}
	if strings.Contains(string(raw), `"text":" "`) || strings.Contains(string(raw), `"text":""`) {
		t.Errorf("a blank subtask was kept: %s", raw)
	}
	// a message, in an answer of its own
	run2 := &asstRun{}
	msgTool, _ := asstToolByName("propose_message")
	if _, err := msgTool.Run(context.WithValue(context.Background(), asstRunKey{}, run2), srv, "ana",
		json.RawMessage(`{"text":"  We land at 10:30.  "}`)); err != nil || len(run2.proposals) != 1 ||
		run2.proposals[0].Type != asstPropChat || string(run2.proposals[0].Data) != `{"text":"We land at 10:30."}` {
		t.Errorf("propose_message: %v %+v", err, run2.proposals)
	}
	// every id is fresh and made here
	seen := map[string]bool{}
	for _, p := range run.proposals {
		if !asstPropIDRe.MatchString(p.ID) || seen[p.ID] {
			t.Errorf("proposal id %q", p.ID)
		}
		seen[p.ID] = true
	}
}
