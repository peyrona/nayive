package main

// Tests of assistant_more.go: the tools are called directly.

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestAssistantMoreBookmarks(t *testing.T) {
	srv, _, _ := newTestServer(t)
	dir := filepath.Join(srv.cfg.HomesDir, "ana", "data", "bookmarks")
	os.MkdirAll(dir, 0o755)
	// f_loop lists itself: a cycle must not hang; b_orphan is listed by no folder.
	os.WriteFile(filepath.Join(dir, "bookmarks.json"), []byte(`{"version":1,"rootId":"root","nodes":{
		"root":{"id":"root","type":"folder","children":["f_trips","f_loop"]},
		"f_trips":{"id":"f_trips","title":"Viajes","type":"folder","children":["b_ins"]},
		"f_loop":{"id":"f_loop","title":"Loop","type":"folder","children":["f_loop"]},
		"b_ins":{"id":"b_ins","title":"Seguro coche","type":"bookmark","url":"https://seguro.example/poliza","tags":"coche, papeles","notes":"vence en mayo"},
		"b_orphan":{"id":"b_orphan","title":"Recetas","url":"https://recetas.example","tags":["cocina"]}}}`), 0o644)

	cases := []struct{ args, want, not string }{
		{`{"query":"seguro"}`, `"folder":"Viajes"`, "Recetas"},
		{`{"query":"papeles"}`, "seguro.example", ""},   // a tag of a comma string
		{`{"query":"mayo"}`, "Seguro coche", ""},        // the notes
		{`{"query":"cocina"}`, `"total":1`, `"folder"`}, // the orphan, at the top
		{`{"query":"nada"}`, `"total":0`, ""},
	}
	for _, c := range cases {
		out, err := toolBookmarksFind(context.Background(), srv, "ana", json.RawMessage(c.args))
		raw, _ := json.Marshal(out)
		if err != nil || !strings.Contains(string(raw), c.want) || (c.not != "" && strings.Contains(string(raw), c.not)) {
			t.Errorf("bookmarks_find(%s) = %s, %v; want %q, not %q", c.args, raw, err, c.want, c.not)
		}
	}
	if _, err := toolBookmarksFind(context.Background(), srv, "ana", json.RawMessage(`{}`)); err == nil {
		t.Error("bookmarks_find with no words answered")
	}
	// beto has none, and never sees ana's
	out, err := toolBookmarksFind(context.Background(), srv, "beto", json.RawMessage(`{"query":"seguro"}`))
	if raw, _ := json.Marshal(out); err != nil || !strings.Contains(string(raw), `"total":0`) {
		t.Errorf("beto's bookmarks_find = %s, %v", raw, err)
	}
}

func TestAssistantMoreHabits(t *testing.T) {
	// Today: Thursday 2026-12-17. Water: every day; 14, 15 and 17 done, 16
	// missed => streak 1, best 2. Read: weekdays, counted to 3.
	body := []byte(`[
		{"id":"h1","name":"Water","days":[],"created":"2026-12-01","done":["2026-12-14","2026-12-15","2026-12-17"],"icon":"water","color":1},
		{"id":"h2","name":" Read ","days":["1","2","3","4","5"],"target":"3","created":"2026-12-01",
		 "done":["2026-12-15"],"counts":{"2026-12-16":3,"2026-12-17":2,"bad":1}},
		{"id":"h3","name":"Old","created":"2026-01-01","archived":"2026-06-01","done":[]},
		{"id":"h4","name":"","done":[]},
		"not a habit",
		{"id":"h5","name":"Paused","created":"2026-12-01","paused":[["2026-12-10","2026-12-20"]],"done":["2026-12-09"]}]`)
	rows := asstHabitRows(body, "2026-12-17", false)
	got := map[string]asstHabitRow{}
	for _, r := range rows {
		got[r.Name] = r
	}
	if len(rows) != 3 || got["Old"].Name != "" {
		t.Fatalf("rows = %+v; want Water, Read, Paused", rows)
	}
	w := got["Water"]
	if !w.DueToday || !w.DoneToday || w.Streak != 1 || w.Longest != 2 || w.MonthDue != 17 || w.MonthDone != 3 ||
		!w.MissedYesterday || w.Days[0] != "every day" || w.CountToday != nil {
		t.Errorf("Water = %+v", w)
	}
	r := got["Read"]
	// 16th: count 3 reached the target => done; 15th done; 14th (Mon) missed.
	if r.Target != 3 || r.DoneToday || r.CountToday == nil || *r.CountToday != 2 || r.Streak != 2 ||
		r.MissedYesterday || strings.Join(r.Days, ",") != "Mon,Tue,Wed,Thu,Fri" || r.MonthDue != 13 || r.MonthDone != 2 {
		t.Errorf("Read = %+v", r)
	}
	p := got["Paused"]
	if p.DueToday || p.Streak != 1 || p.MissedYesterday {
		t.Errorf("Paused = %+v", p)
	}
	if all := asstHabitRows(body, "2026-12-17", true); len(all) != 4 {
		t.Errorf("with archived: %d habits, want 4", len(all))
	}
	// what the model gets: no ids, icons, colours or history
	raw, _ := json.Marshal(rows)
	for _, bad := range []string{"h1", "water", "color", "2026-12-14"} {
		if strings.Contains(string(raw), bad) {
			t.Errorf("habits_list sent %q: %s", bad, raw)
		}
	}
	if rows := asstHabitRows([]byte(`{"no":"list"}`), "2026-12-17", false); len(rows) != 0 {
		t.Errorf("a damaged file gave %+v", rows)
	}

	// through the tool, from the user's home
	srv, _, _ := newTestServer(t)
	dir := filepath.Join(srv.cfg.HomesDir, "ana", "data", "habits")
	os.MkdirAll(dir, 0o755)
	os.WriteFile(filepath.Join(dir, "habits.json"), body, 0o644)
	out, err := toolHabitsList(context.Background(), srv, "ana", json.RawMessage(`{}`))
	if raw, _ := json.Marshal(out); err != nil || !strings.Contains(string(raw), `"name":"Water"`) || !strings.Contains(string(raw), `"today":`) {
		t.Errorf("habits_list = %s, %v", raw, err)
	}
	out, err = toolHabitsList(context.Background(), srv, "beto", json.RawMessage(`{}`))
	if raw, _ := json.Marshal(out); err != nil || !strings.Contains(string(raw), `"habits":[]`) {
		t.Errorf("beto's habits_list = %s, %v", raw, err)
	}
}

// asstTestPDF is a one-page PDF whose page says `text` (no xref: poppler rebuilds it).
func asstTestPDF(text string) []byte {
	stream := "BT /F1 12 Tf 10 50 Td (" + text + ") Tj ET"
	return []byte("%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n" +
		"2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
		"3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 100]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n" +
		"4 0 obj<</Length " + strconv.Itoa(len(stream)) + ">>stream\n" + stream + "\nendstream endobj\n" +
		"5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n")
}

func TestAssistantMorePDF(t *testing.T) {
	srv, _, _ := newTestServer(t)
	files := filepath.Join(srv.cfg.HomesDir, "ana", "files")
	os.WriteFile(filepath.Join(files, "seguro.pdf"), asstTestPDF("Seguro vence 2027-05-01"), 0o644)
	os.WriteFile(filepath.Join(files, "roto.pdf"), []byte("this is no PDF"), 0o644)
	os.WriteFile(filepath.Join(files, "vacio.pdf"), asstTestPDF(""), 0o644)
	ctx := context.Background()

	// the gates come before pdftotext is even looked for
	for _, p := range []string{"data/config.json", "../beto/files/x.pdf", "files/../../beto/files/x.pdf", "shared/x.pdf", "files/nada.pdf"} {
		if _, err := asstPDFText(ctx, srv, "ana", p); err == nil {
			t.Errorf("asstPDFText read %s", p)
		}
	}

	// not installed: a clear error
	old := asstPDFTool
	asstPDFTool = "pdftotext-not-here-" + t.Name()
	_, err := asstPDFText(ctx, srv, "ana", "files/seguro.pdf")
	asstPDFTool = old
	if err == nil || !strings.Contains(err.Error(), "not installed") {
		t.Errorf("no pdftotext: %v", err)
	}

	if _, err := exec.LookPath("pdftotext"); err != nil {
		t.Skip("pdftotext is not installed here")
	}
	// through drive_read_text, as the model asks for it
	tool, _ := asstToolByName("drive_read_text")
	out, err := tool.Run(ctx, srv, "ana", json.RawMessage(`{"path":"files/seguro.pdf"}`))
	got, _ := out.(map[string]any)
	if err != nil || !strings.Contains(got["text"].(string), "Seguro vence 2027-05-01") || got["cut"] != false || got["path"] != "files/seguro.pdf" {
		t.Errorf("seguro.pdf = %v, %v", got, err)
	}
	if _, err := asstPDFText(ctx, srv, "ana", "files/roto.pdf"); err == nil || !strings.Contains(err.Error(), "cannot be read") {
		t.Errorf("roto.pdf: %v", err)
	}
	if _, err := asstPDFText(ctx, srv, "ana", "files/vacio.pdf"); err == nil || !strings.Contains(err.Error(), "no text") {
		t.Errorf("vacio.pdf: %v", err)
	}
}
