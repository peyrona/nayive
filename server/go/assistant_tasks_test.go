package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"
)

// TestAssistantTaskDue: the days, a one-off date, late and already-run slots,
// yesterday's slot seen after midnight.
func TestAssistantTaskDue(t *testing.T) {
	loc, _ := time.LoadLocation("Europe/Madrid")
	at := func(s string) time.Time { v, _ := time.ParseInLocation("2006-01-02 15:04", s, loc); return v }
	every := []int{1, 2, 3, 4, 5, 6, 7}
	cases := []struct {
		name string
		task asstTask
		now  string
		want string
	}{
		{"on time", asstTask{On: true, Time: "08:00", Days: every}, "2026-12-21 08:00", "2026-12-21 08:00"},
		{"a bit late", asstTask{On: true, Time: "08:00", Days: every}, "2026-12-21 09:30", "2026-12-21 08:00"},
		{"too late", asstTask{On: true, Time: "08:00", Days: every}, "2026-12-21 10:01", ""},
		{"not yet", asstTask{On: true, Time: "08:00", Days: every}, "2026-12-21 07:59", ""},
		{"off", asstTask{On: false, Time: "08:00", Days: every}, "2026-12-21 08:05", ""},
		{"already run", asstTask{On: true, Time: "08:00", Days: every, Last: "2026-12-21 08:00"}, "2026-12-21 08:05", ""},
		{"Monday only, on Monday", asstTask{On: true, Time: "08:00", Days: []int{1}}, "2026-12-21 08:05", "2026-12-21 08:00"},
		{"Monday only, on Sunday", asstTask{On: true, Time: "08:00", Days: []int{1}}, "2026-12-20 08:05", ""},
		{"Sunday is 7", asstTask{On: true, Time: "08:00", Days: []int{7}}, "2026-12-20 08:05", "2026-12-20 08:00"},
		{"once, its day", asstTask{On: true, Time: "08:00", Date: "2026-12-24"}, "2026-12-24 08:01", "2026-12-24 08:00"},
		{"once, another day", asstTask{On: true, Time: "08:00", Date: "2026-12-24"}, "2026-12-25 08:01", ""},
		{"yesterday's 23:30", asstTask{On: true, Time: "23:30", Days: []int{1}}, "2026-12-22 00:10", "2026-12-21 23:30"},
	}
	for _, c := range cases {
		got, _ := asstTaskDue(c.task, at(c.now), loc)
		if got != c.want {
			t.Errorf("%s: slot %q, want %q", c.name, got, c.want)
		}
	}
}

// TestAssistantTaskSave: the checks, the limit, `last` kept by the server.
func TestAssistantTaskSave(t *testing.T) {
	srv, _, _ := newTestServer(t)
	a := srv.assistant
	ok := asstTask{Name: "My day", Text: "How is my day?", Time: "08:00", Days: []int{3, 1, 1}, Groups: []string{"mail", "mail"}}
	for _, bad := range []func(*asstTask){
		func(x *asstTask) { x.Name = " " },
		func(x *asstTask) { x.Text = "" },
		func(x *asstTask) { x.Time = "24:00" },
		func(x *asstTask) { x.Days = []int{8} },
		func(x *asstTask) { x.Days = nil },
		func(x *asstTask) { x.Date = "2026-13-01" },
		func(x *asstTask) { x.Groups = []string{"base"} },
	} {
		x := ok
		bad(&x)
		if _, err := a.saveTask("ana", x); err == nil {
			t.Errorf("a bad task was saved: %+v", x)
		}
	}
	saved, err := a.saveTask("ana", ok)
	if err != nil || saved.ID == "" || !slices.Equal(saved.Days, []int{1, 3}) || !slices.Equal(saved.Groups, []string{"mail"}) {
		t.Fatalf("saved %+v, %v", saved, err)
	}
	for range asstTasksMax - 1 {
		if _, err := a.saveTask("ana", ok); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := a.saveTask("ana", ok); err == nil {
		t.Fatalf("a task past the limit of %d was saved", asstTasksMax)
	}
	// `last` is the server's: the app cannot set it, an edit keeps it, a new
	// time clears it
	saved.On, saved.Last = true, "x"
	if again, err := a.saveTask("ana", saved); err != nil || again.Last != "" {
		t.Fatalf("the app set `last`: %+v %v", again, err)
	}
	if err := a.markTask("ana", saved.ID, "2026-12-21 08:00"); err != nil {
		t.Fatal(err)
	}
	saved.Name = "Renamed"
	if again, _ := a.saveTask("ana", saved); again.Last != "2026-12-21 08:00" {
		t.Errorf("an edit lost `last`: %+v", again)
	}
	saved.Time = "09:00"
	if again, _ := a.saveTask("ana", saved); again.Last != "" {
		t.Errorf("a new time kept `last`: %+v", again)
	}
	if err := a.deleteTask("ana", saved.ID); err != nil {
		t.Fatal(err)
	}
	if all, _, _ := a.readTasks("ana"); len(all.Tasks) != asstTasksMax-1 {
		t.Errorf("%d tasks after a delete, want %d", len(all.Tasks), asstTasksMax-1)
	}
}

// TestAssistantTaskRun: a due task asks, with its own tools, marks its slot
// and never runs twice for it.
func TestAssistantTaskRun(t *testing.T) {
	oldLocal, oldPort := bmAllowLocal, bmAllowPort
	bmAllowLocal, bmAllowPort = true, func(string) bool { return true }
	t.Cleanup(func() { bmAllowLocal, bmAllowPort = oldLocal, oldPort })
	fake := &fakeLLM{}
	llm := httptest.NewServer(http.HandlerFunc(fake.serve))
	t.Cleanup(llm.Close)

	srv, ts, _ := newTestServer(t)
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
	a := srv.assistant
	now := time.Now()
	hhmm := now.Add(-time.Minute).In(a.userLoc("ana")).Format("15:04")
	task, err := a.saveTask("ana", asstTask{Name: "Trip check", Text: "Anything for my trip?", On: true, Time: hhmm,
		Days: []int{1, 2, 3, 4, 5, 6, 7}, Groups: []string{"trips"}})
	if err != nil {
		t.Fatal(err)
	}
	a.runDueTasks(context.Background(), now)
	all, _, _ := a.readTasks("ana")
	if len(all.Tasks) != 1 || all.Tasks[0].Last == "" {
		t.Fatalf("the slot was not marked before the run: %+v", all)
	}
	month := now.Format("2006-01")
	deadline := time.Now().Add(10 * time.Second)
	for len(a.readConv("ana", month)) < 2 || a.busy("ana") {
		if time.Now().After(deadline) {
			t.Fatalf("no answer: %+v", a.readConv("ana", month))
		}
		time.Sleep(50 * time.Millisecond)
	}
	msgs := a.readConv("ana", month)
	if msgs[0].Task != task.ID || msgs[0].Text != task.Text || msgs[1].Role != "assistant" || msgs[1].Error != "" {
		t.Fatalf("conversation = %+v", msgs)
	}
	fake.mu.Lock()
	tools := fake.tools
	fake.mu.Unlock()
	if !slices.Contains(tools, "trips_list") || slices.ContainsFunc(tools, func(n string) bool { return strings.HasPrefix(n, "mail_") }) {
		t.Errorf("tools offered = %v: want base + trips, no mail", tools)
	}
	// the same slot again: nothing
	a.runDueTasks(context.Background(), now.Add(30*time.Second))
	time.Sleep(200 * time.Millisecond)
	if n := len(a.readConv("ana", month)); n != 2 {
		t.Fatalf("the task ran twice: %d messages", n)
	}

	// the API: list, Run now
	ana := asstClient(t, ts.URL, "ana", "abc")
	if code, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/tasks", ""); code != 200 || !strings.Contains(got, task.ID) || !strings.Contains(got, `"none":false`) {
		t.Fatalf("GET tasks = %d %s", code, got)
	}
	if code, got := asstCall(t, ana, "POST", ts.URL+"/api/assistant/tasks", `{"task":{"name":"x","text":"y","time":"25:00","days":[1]}}`); code != 400 {
		t.Fatalf("a bad task = %d %s", code, got)
	}
	if code, got := asstCall(t, ana, "POST", ts.URL+"/api/assistant/ask", `{"task":"`+task.ID+`"}`); code != 202 {
		t.Fatalf("Run now = %d %s", code, got)
	}
	for len(a.readConv("ana", month)) < 4 || a.busy("ana") {
		if time.Now().After(deadline) {
			t.Fatal("Run now: no answer")
		}
		time.Sleep(50 * time.Millisecond)
	}
	if q := a.readConv("ana", month)[2]; q.Task != task.ID || q.Text != task.Text {
		t.Fatalf("Run now question = %+v", q)
	}
	if code, _ := asstCall(t, ana, "DELETE", ts.URL+"/api/assistant/tasks/"+task.ID, ""); code != 200 {
		t.Fatalf("DELETE = %d", code)
	}
}
