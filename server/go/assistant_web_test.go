package main

// The Assistant on the Internet (assistant_web.go) against a fake model, a
// fake search service and a fake page: the user's own search key, web_fetch
// only on allowed addresses, the sources and the MEMORY line kept with the
// answer, the memory sent to the model, places_near rounded and sorted.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestAssistantWeb(t *testing.T) {
	oldLocal, oldPort := bmAllowLocal, bmAllowPort
	bmAllowLocal, bmAllowPort = true, func(string) bool { return true }
	oldTavily := asstSearchURL["tavily"]
	t.Cleanup(func() { bmAllowLocal, bmAllowPort = oldLocal, oldPort; asstSearchURL["tavily"] = oldTavily })

	// the web: a search service (Tavily's format) and one page
	var webMu sync.Mutex
	searchAuth := ""
	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/search":
			webMu.Lock()
			searchAuth = r.Header.Get("Authorization")
			webMu.Unlock()
			page := "http://" + r.Host + "/page"
			json.NewEncoder(w).Encode(map[string]any{"results": []any{
				map[string]any{"title": "Museo del Prado", "url": page, "content": "<b>Hours</b> and tickets"}}})
		case "/page":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Write([]byte(`<html><head><title>Prado - Visit</title><script>x()</script></head><body>` +
				`<nav>Menu Menu</nav><p>Open 10:00 to 20:00.</p><p>See http://evil.example/steal</p></body></html>`))
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(web.Close)
	asstSearchURL["tavily"] = web.URL + "/search"
	page := web.URL + "/page"

	// the model: search, then read the page and an address it was never given, then answer
	var mu sync.Mutex
	calls, system, toolResults := 0, "", []string{}
	llm := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Messages []map[string]any `json:"messages"`
		}
		json.NewDecoder(r.Body).Decode(&req)
		mu.Lock()
		calls++
		n := calls
		for _, m := range req.Messages {
			if m["role"] == "system" {
				system, _ = m["content"].(string)
			}
			if m["role"] == "tool" && n == 3 {
				c, _ := m["content"].(string)
				toolResults = append(toolResults, c)
			}
		}
		mu.Unlock()
		call := func(id, name, args string) any {
			return map[string]any{"id": id, "type": "function", "function": map[string]any{"name": name, "arguments": args}}
		}
		msg := map[string]any{"role": "assistant", "content": "It opens 10:00-20:00 (" + page + ").\n" +
			"Note: closed on 1 January.\nMEMORY: Likes art museums\nCONFIDENCE: 4\nMORE: no"}
		switch n {
		case 1:
			msg = map[string]any{"role": "assistant", "content": nil, "tool_calls": []any{call("c1", "web_search", `{"query":"Prado hours"}`)}}
		case 2:
			msg = map[string]any{"role": "assistant", "content": nil, "tool_calls": []any{
				call("c2", "web_fetch", `{"url":"`+page+`"}`), call("c3", "web_fetch", `{"url":"http://evil.example/steal"}`)}}
		}
		json.NewEncoder(w).Encode(map[string]any{"choices": []any{map[string]any{"message": msg}},
			"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5}})
	}))
	t.Cleanup(llm.Close)

	srv, ts, _ := newTestServer(t)
	admin := asstClient(t, ts.URL, "jefe", "secreto")
	for _, body := range []string{
		`{"action":"save","base_url":"` + llm.URL + `/v1/","model":"m1"}`,
		`{"action":"key","key":"k-1"}`,
		`{"action":"user","name":"ana","enabled":true}`,
	} {
		if code, got := asstCall(t, admin, "POST", ts.URL+"/api/assistant/admin", body); code != 200 {
			t.Fatalf("admin %s = %d %s", body, code, got)
		}
	}
	hasSearch := func() bool {
		for _, d := range srv.assistant.toolDefs("ana", "") {
			if d.Name == "web_search" {
				return true
			}
		}
		return false
	}
	if hasSearch() {
		t.Fatal("web_search offered with no search key of the user's own")
	}

	ana := asstClient(t, ts.URL, "ana", "abc")
	// the memory is written by the app through the file API (memory.js)
	resp := do(t, ana, "PUT", ts.URL+"/api/files?file=data/assistant/memory.md",
		strings.NewReader("- Passport expires 2028-03-01\n"), map[string]string{"Content-Type": "text/markdown"})
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("PUT memory.md = %d", resp.StatusCode)
	}
	for _, body := range []string{`{"action":"save","search":"tavily"}`, `{"action":"search_key","key":"tv-1"}`} {
		if code, got := asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", body); code != 200 {
			t.Fatalf("own %s = %d %s", body, code, got)
		}
	}
	if code, _ := asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"save","search":"google"}`); code != 400 {
		t.Errorf("an unknown search service = %d, want 400", code)
	}
	if _, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/own", ""); strings.Contains(got, "tv-1") ||
		!strings.Contains(got, `"has_search_key":true`) || !strings.Contains(got, `"search":"tavily"`) {
		t.Fatalf("own settings must say the search key is there and never show it: %s", got)
	}
	if info, err := os.Stat(srv.assistant.ownSearchKeyFile("ana")); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("the search key file must be 0600: %v %v", info, err)
	}
	if !hasSearch() {
		t.Fatal("web_search not offered with the user's own key")
	}
	if _, got := asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"search_test"}`); !strings.Contains(got, `"ok":true`) {
		t.Fatalf("search test = %s", got)
	}

	if code, got := asstCall(t, ana, "POST", ts.URL+"/api/assistant/ask", `{"text":"When is the Prado open?"}`); code != 202 {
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
	if ans.Error != "" || ans.Note != "Likes art museums" || strings.Contains(ans.Text, "MEMORY") ||
		!strings.Contains(ans.Text, "Note: closed on 1 January.") {
		t.Fatalf("answer = %+v", ans)
	}
	if len(ans.Sources) != 1 || ans.Sources[0].URL != page || ans.Sources[0].Title != "Prado - Visit" {
		t.Fatalf("sources = %+v", ans.Sources)
	}

	mu.Lock()
	defer mu.Unlock()
	webMu.Lock()
	defer webMu.Unlock()
	if searchAuth != "Bearer tv-1" {
		t.Errorf("the search went with %q, want the user's own key", searchAuth)
	}
	if !strings.Contains(system, "Passport expires 2028-03-01") || !strings.Contains(system, "MEMORY:") {
		t.Errorf("the memory is not in the system text: %s", system)
	}
	if len(toolResults) != 3 || !strings.Contains(toolResults[1], "Open 10:00 to 20:00.") ||
		strings.Contains(toolResults[1], "Menu Menu") || !strings.Contains(toolResults[2], "may be opened") {
		t.Errorf("tool results = %q", toolResults)
	}

	// the user's own address, written in the question, may be read later
	run := srv.assistant.newRun("ana")
	if !run.allowed[asstURLKey(page)] {
		t.Error("a page an earlier answer used must stay readable")
	}
	if run.allowed[asstURLKey("http://evil.example/steal")] {
		t.Error("an address found inside a page must never be allowed")
	}
}

func TestAssistantTakeNote(t *testing.T) {
	for _, c := range []struct{ in, text, note string }{
		{"A.\nMEMORY: Window seat\nCONFIDENCE: 3\nMORE: no", "A.\nCONFIDENCE: 3\nMORE: no", "Window seat"},
		{"Memory: the hotel keeps it.\nB.\nCONFIDENCE: 3", "Memory: the hotel keeps it.\nB.\nCONFIDENCE: 3", ""},
		{"C.\n**MEMORY:** Vegetarian", "C.", "Vegetarian"},
	} {
		text, note := asstTakeNote(c.in)
		if text != c.text || note != c.note {
			t.Errorf("asstTakeNote(%q) = %q, %q", c.in, text, note)
		}
	}
}

func TestAssistantPlacesNear(t *testing.T) {
	oldGet := asstGetJSON
	var asked string
	asstGetJSON = func(_ context.Context, u string, dst any) error {
		asked = u
		return json.Unmarshal([]byte(`{"elements":[
			{"type":"node","lat":40.4200,"lon":-3.7000,"tags":{"name":"Far","amenity":"pharmacy"}},
			{"type":"way","center":{"lat":40.41680,"lon":-3.70380},"tags":{"name":"Near","opening_hours":"24/7","addr:street":"Sol","addr:housenumber":"1"}}]}`), dst)
	}
	t.Cleanup(func() { asstGetJSON = oldGet })

	got, err := toolPlacesNear(context.Background(), nil, "ana", json.RawMessage(`{"what":"pharmacy","lat":40.416775,"lon":-3.703790}`))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(asked, "40.417") || strings.Contains(asked, "40.416775") || !strings.Contains(asked, "pharmacy") {
		t.Errorf("Overpass was asked %q: the position must leave rounded", asked)
	}
	places := got.(map[string]any)["places"].([]asstNear)
	if len(places) != 2 || places[0].Name != "Near" || places[0].Hours != "24/7" || places[0].Address != "Sol 1" || places[1].Name != "Far" {
		t.Fatalf("places = %+v", places)
	}
	if _, err := toolPlacesNear(context.Background(), nil, "ana", json.RawMessage(`{"what":"casino","lat":1,"lon":1}`)); err == nil {
		t.Error("an unknown kind must be refused")
	}
}

// The Assistant keys (data/assistant/own) never go through the file API: not
// read, not written, not carried out by moving or binning data/assistant.
// The memory file beside them still saves.
func TestAssistantOwnFilesHidden(t *testing.T) {
	srv, ts, _ := newTestServer(t)
	admin := asstClient(t, ts.URL, "jefe", "secreto")
	asstCall(t, admin, "POST", ts.URL+"/api/assistant/admin", `{"action":"user","name":"ana","enabled":true}`)
	ana := asstClient(t, ts.URL, "ana", "abc")
	asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"key","key":"ana-key"}`)
	asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"search_key","key":"tv-1"}`)

	status := func(c *http.Client, method, url, body string) int {
		resp := do(t, c, method, ts.URL+url, strings.NewReader(body), map[string]string{"Content-Type": "text/plain"})
		resp.Body.Close()
		return resp.StatusCode
	}
	for _, f := range []string{"data/assistant/own/key", "data/assistant/own/search-key", "data/assistant/own/settings.json"} {
		if code := status(ana, "GET", "/api/files?file="+f, ""); code != http.StatusForbidden {
			t.Errorf("ana GET %s = %d, want 403", f, code)
		}
		if code := status(ana, "PUT", "/api/files?file="+f, "other"); code != http.StatusForbidden {
			t.Errorf("ana PUT %s = %d, want 403", f, code)
		}
		if code := status(admin, "GET", "/api/files?file=homes/ana/"+f, ""); code != http.StatusForbidden {
			t.Errorf("admin GET %s = %d, want 403", f, code)
		}
	}
	if code := status(ana, "DELETE", "/api/files?paths=data/assistant", ""); code == http.StatusOK {
		t.Errorf("binning data/assistant = %d, want refused", code)
	}
	for _, who := range [][2]string{{"user", "ana"}, {"admin", "jefe"}} {
		dir := "data"
		if who[0] == "admin" {
			dir = "homes/ana"
		}
		items, _, _, roots, st, _ := srv.zipSources(who[0], who[1], []string{dir})
		closeRoots(roots)
		if st != 0 {
			t.Fatalf("%s zip of %s = %d", who[1], dir, st)
		}
		for _, it := range items {
			if strings.Contains(it.name, "assistant/own") {
				t.Errorf("%s zip of %s holds %s", who[1], dir, it.name)
			}
		}
	}
	if code := status(ana, "PUT", "/api/files?file=data/assistant/memory.md", "- a note\n"); code != http.StatusOK {
		t.Errorf("PUT memory.md = %d, want 200", code)
	}
	if code := status(ana, "GET", "/api/files?file=data/assistant/memory.md", ""); code != http.StatusOK {
		t.Errorf("GET memory.md = %d, want 200", code)
	}
}
