package main

// =============================================================================
// assistant_more.go - more of the user's apps for the Assistant. READ ONLY.
// =============================================================================
//
// Offered through asstTools (assistant_tools.go): bookmarks_find, habits_list,
// and drive_read_text for a PDF. Each reads what its app keeps, the way the
// app reads it:
//
//   - toolBookmarksFind: data/bookmarks/bookmarks.json, as Bookmarks' model.js
//     (repair: which node is a folder, the tree from the root; makeMatcher:
//     title, URL, tags and notes). Group: base.
//   - toolHabitsList: data/habits/habits.json, as Habits' habits.js
//     (normalise, dueOn, streak, longestStreak, monthStats,
//     missedYesterday), on the user's own day. Group: base.
//   - asstPDFText: a Drive PDF's text, through pdftotext (poppler-utils),
//     for drive_read_text. Group: files.
//
// Nothing is written: not a bookmark, not a habit, not a file.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"os/exec"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// -----------------------------------------------------------------------------
// bookmarks
// -----------------------------------------------------------------------------

const asstBmRows = 20 // bookmarks listed in one answer

// asstBmNode is one node of bookmarks.json as it may be on disk (not yet
// repaired): tags may be a list or a "a, b" string.
type asstBmNode struct {
	Title     string          `json:"title"`
	Type      string          `json:"type"`
	URL       string          `json:"url"`
	Tags      json.RawMessage `json:"tags"`
	Notes     string          `json:"notes"`
	Favorite  bool            `json:"favorite"`
	CreatedAt string          `json:"createdAt"`
	Children  []string        `json:"children"`
}

// a folder, as model.js repair() decides it
func (n asstBmNode) folder() bool { return n.Type == "folder" || (n.Type != "bookmark" && n.URL == "") }

// asstBmTags is model.js cleanTags: a list or a comma string, trimmed, no blanks.
func asstBmTags(raw json.RawMessage) []string {
	var list []any
	if json.Unmarshal(raw, &list) != nil {
		var s string
		if json.Unmarshal(raw, &s) != nil {
			return nil
		}
		for _, t := range strings.Split(s, ",") {
			list = append(list, t)
		}
	}
	out := []string{}
	for _, t := range list {
		if s, ok := t.(string); ok && strings.TrimSpace(s) != "" {
			out = append(out, strings.TrimSpace(s))
		}
	}
	return out
}

func toolBookmarksFind(_ context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct{ Query string }
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	rules := asstRules(a.Query)
	if len(rules) == 0 {
		return nil, errors.New("say what to look for")
	}
	var file struct {
		RootID string                     `json:"rootId"`
		Nodes  map[string]json.RawMessage `json:"nodes"`
	}
	if p := s.ownerFile(user, []string{"data", "bookmarks", "bookmarks.json"}); p != "" {
		loadJSONFile(p, &file)
	}
	nodes := map[string]asstBmNode{}
	for id, r := range file.Nodes {
		var n asstBmNode
		if json.Unmarshal(r, &n) == nil {
			nodes[id] = n
		}
	}
	root := file.RootID
	if _, ok := nodes[root]; !ok {
		root = "root"
	}

	// Each node's folder path, walking from the root: a node is in the FIRST
	// folder that lists it (repair's step 2), so a cycle is never walked twice.
	// One the root never reaches sits at the top, as repair puts most orphans.
	where := map[string]string{root: ""}
	queue := []string{root}
	for len(queue) > 0 {
		id := queue[0]
		queue = queue[1:]
		n := nodes[id]
		if !n.folder() {
			continue
		}
		for _, c := range n.Children {
			if _, seen := where[c]; seen {
				continue
			}
			child, ok := nodes[c]
			if !ok {
				continue
			}
			here := where[id]
			if child.folder() {
				name := strings.TrimSpace(child.Title)
				if here != "" {
					name = here + " › " + name
				}
				where[c] = name
				queue = append(queue, c)
			} else {
				where[c] = here
			}
		}
	}

	type row struct {
		Title    string   `json:"title"`
		URL      string   `json:"url"`
		Folder   string   `json:"folder,omitempty"`
		Tags     []string `json:"tags,omitempty"`
		Notes    string   `json:"notes,omitempty"`
		Favorite bool     `json:"favorite,omitempty"`
		Created  string   `json:"created,omitempty"`
	}
	q := searchAll{rules: rules}
	found := []row{}
	for id, n := range nodes {
		if n.folder() || id == root {
			continue
		}
		tags := asstBmTags(n.Tags)
		// makeMatcher's text: title, URL, tags, notes
		if !q.text(n.Title, n.URL, strings.Join(tags, "\n"), n.Notes) {
			continue
		}
		found = append(found, row{Title: n.Title, URL: n.URL, Folder: where[id], Tags: tags,
			Notes: ellipsisAt(n.Notes, 200), Favorite: n.Favorite, Created: n.CreatedAt})
	}
	// favourites first, then the newest; an unknown date last
	sort.Slice(found, func(i, j int) bool {
		if found[i].Favorite != found[j].Favorite {
			return found[i].Favorite
		}
		if found[i].Created != found[j].Created {
			return found[i].Created > found[j].Created
		}
		return found[i].Title < found[j].Title
	})
	total := len(found)
	if total > asstBmRows {
		found = found[:asstBmRows]
	}
	return map[string]any{"total": total, "more": total > len(found), "bookmarks": found}, nil
}

// -----------------------------------------------------------------------------
// habits
// -----------------------------------------------------------------------------

var asstHabitDayRe = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

// asstHabit is one habit after habits.js normalise().
type asstHabit struct {
	Name     string
	Days     []int // ISO weekdays, 1 = Monday; empty = every day
	Target   int   // 0 = yes/no; n >= 2 = counted, done at n
	Created  string
	Archived string
	Paused   [][2]string // [from, to) ranges
	Done     map[string]bool
	Counts   map[string]int
}

// asstHabitInt is JS parseInt of a number or a string ("3", "3 veces"); 0 when none.
func asstHabitInt(v any) int {
	switch x := v.(type) {
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return 0
		}
		return int(x)
	case string:
		x = strings.TrimSpace(x)
		end := 0
		for end < len(x) && (x[end] >= '0' && x[end] <= '9' || end == 0 && (x[0] == '-' || x[0] == '+')) {
			end++
		}
		n, _ := strconv.Atoi(x[:end])
		return n
	}
	return 0
}

func asstHabitDay(v any) string {
	s, _ := v.(string)
	if asstHabitDayRe.MatchString(s) {
		return s
	}
	return ""
}

// asstHabitNormalise is habits.js normalise() over one record as it came;
// false when it is no habit (no name). today stands for a missing created.
func asstHabitNormalise(raw json.RawMessage, today string) (asstHabit, bool) {
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil {
		return asstHabit{}, false
	}
	name := ""
	if v, ok := m["name"]; ok && v != nil {
		switch x := v.(type) {
		case string:
			name = x
		case float64:
			name = strconv.FormatFloat(x, 'f', -1, 64)
		}
	}
	h := asstHabit{Name: strings.TrimSpace(name), Done: map[string]bool{}, Counts: map[string]int{}}
	if h.Name == "" {
		return asstHabit{}, false
	}

	seen := map[int]bool{}
	if list, ok := m["days"].([]any); ok {
		for _, v := range list {
			d := asstHabitInt(v)
			if d >= 1 && d <= 7 && !seen[d] {
				seen[d] = true
				h.Days = append(h.Days, d)
			}
		}
	}
	sort.Ints(h.Days)
	if len(h.Days) == 7 {
		h.Days = nil
	}

	if t := asstHabitInt(m["target"]); t >= 2 {
		h.Target = t
	}
	var first string
	if list, ok := m["done"].([]any); ok {
		for _, v := range list {
			if d := asstHabitDay(v); d != "" {
				h.Done[d] = true
				if first == "" || d < first {
					first = d
				}
			}
		}
	}
	if counts, ok := m["counts"].(map[string]any); ok && h.Target > 0 {
		for k, v := range counts {
			n := asstHabitInt(v)
			if !asstHabitDayRe.MatchString(k) || n <= 0 {
				continue
			}
			if n >= h.Target {
				h.Done[k] = true
				if first == "" || k < first {
					first = k
				}
			} else {
				h.Counts[k] = n
			}
		}
	}
	h.Created = asstHabitDay(m["created"])
	if h.Created == "" {
		h.Created = first
	}
	if h.Created == "" {
		h.Created = today
	}
	h.Archived = asstHabitDay(m["archived"])
	if list, ok := m["paused"].([]any); ok {
		for _, v := range list {
			r, ok := v.([]any)
			if !ok || len(r) < 2 {
				continue
			}
			a, b := asstHabitDay(r[0]), asstHabitDay(r[1])
			if a != "" && b != "" && a < b {
				h.Paused = append(h.Paused, [2]string{a, b})
			}
		}
	}
	return h, true
}

func asstHabitDate(iso string) time.Time {
	t, _ := time.Parse("2006-01-02", iso)
	return t
}

func asstHabitAdd(iso string, n int) string {
	return asstHabitDate(iso).AddDate(0, 0, n).Format("2006-01-02")
}

// habits.js dueOn
func (h asstHabit) dueOn(iso string) bool {
	if iso < h.Created || (h.Archived != "" && iso >= h.Archived) {
		return false
	}
	for _, p := range h.Paused {
		if iso >= p[0] && iso < p[1] {
			return false
		}
	}
	if len(h.Days) == 0 {
		return true
	}
	wd := int(asstHabitDate(iso).Weekday()+6)%7 + 1
	for _, d := range h.Days {
		if d == wd {
			return true
		}
	}
	return false
}

// habits.js streak: due days done, walking back from today; today counts if
// done and is skipped if not; the first missed due day ends it.
func (h asstHabit) streak(today string) int {
	n := 0
	if h.dueOn(today) && h.Done[today] {
		n++
	}
	for iso, guard := asstHabitAdd(today, -1), 0; iso >= h.Created && guard < 40000; iso, guard = asstHabitAdd(iso, -1), guard+1 {
		if h.dueOn(iso) {
			if !h.Done[iso] {
				break
			}
			n++
		}
	}
	return n
}

// habits.js longestStreak: the best run from created up to today (or the day
// before it was archived).
func (h asstHabit) longest(today string) int {
	end := today
	if h.Archived != "" && h.Archived <= today {
		end = asstHabitAdd(h.Archived, -1)
	}
	best, cur := 0, 0
	for iso, guard := h.Created, 0; iso <= end && guard < 40000; iso, guard = asstHabitAdd(iso, 1), guard+1 {
		if !h.dueOn(iso) {
			continue
		}
		if h.Done[iso] {
			cur++
			best = max(best, cur)
		} else {
			cur = 0
		}
	}
	return best
}

// habits.js monthStats: due days of today's month up to today, and how many were done.
func (h asstHabit) month(today string) (due, done int) {
	for iso := today[:8] + "01"; iso <= today && iso[:7] == today[:7]; iso = asstHabitAdd(iso, 1) {
		if h.dueOn(iso) {
			due++
			if h.Done[iso] {
				done++
			}
		}
	}
	return
}

var asstWeekdays = []string{"", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"}

// asstHabitRow is what the model gets of one habit: its state, never its
// history, id, icon or colour.
type asstHabitRow struct {
	Name            string   `json:"name"`
	Days            []string `json:"days"` // "every day", or the weekdays
	Target          int      `json:"target_per_day,omitempty"`
	DueToday        bool     `json:"due_today"`
	DoneToday       bool     `json:"done_today"`
	CountToday      *int     `json:"count_today,omitempty"`
	MissedYesterday bool     `json:"missed_yesterday,omitempty"`
	Streak          int      `json:"streak"`
	Longest         int      `json:"longest_streak"`
	MonthDue        int      `json:"month_due"`
	MonthDone       int      `json:"month_done"`
	Archived        string   `json:"archived,omitempty"`
}

// asstHabitRows is the habits of a habits.json body on the day `today`.
func asstHabitRows(body []byte, today string, withArchived bool) []asstHabitRow {
	var list []json.RawMessage
	out := []asstHabitRow{}
	if json.Unmarshal(body, &list) != nil {
		return out
	}
	for _, raw := range list {
		h, ok := asstHabitNormalise(raw, today)
		if !ok || (h.Archived != "" && !withArchived) {
			continue
		}
		r := asstHabitRow{Name: h.Name, Target: h.Target, DueToday: h.dueOn(today), DoneToday: h.Done[today],
			MissedYesterday: h.dueOn(asstHabitAdd(today, -1)) && !h.Done[asstHabitAdd(today, -1)],
			Streak:          h.streak(today), Longest: h.longest(today), Archived: h.Archived}
		r.MonthDue, r.MonthDone = h.month(today)
		if h.Target > 0 {
			c := h.Counts[today]
			if r.DoneToday {
				c = h.Target
			}
			r.CountToday = &c
		}
		if len(h.Days) == 0 {
			r.Days = []string{"every day"}
		}
		for _, d := range h.Days {
			r.Days = append(r.Days, asstWeekdays[d])
		}
		out = append(out, r)
	}
	return out
}

func toolHabitsList(_ context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct {
		IncludeArchived bool `json:"include_archived"`
	}
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	today := asstToday(s, user)
	var body []byte // no file, or one that cannot be read: no habits
	if p := s.ownerFile(user, []string{"data", "habits", "habits.json"}); p != "" {
		body, _ = os.ReadFile(p)
	}
	return map[string]any{"today": today, "habits": asstHabitRows(body, today, a.IncludeArchived)}, nil
}

// -----------------------------------------------------------------------------
// PDF text (pdftotext, from poppler-utils)
// -----------------------------------------------------------------------------

const (
	asstPDFMax  = 50 << 20         // a bigger PDF is not read
	asstPDFWait = 15 * time.Second // of asstToolMax: pdftotext gives up after this
)

// asstPDFTool is the program run; a variable so a test can take it away.
var asstPDFTool = "pdftotext"

// asstCapBuf keeps the first max bytes written to it and drops the rest.
type asstCapBuf struct {
	b   []byte
	max int
}

func (c *asstCapBuf) Write(p []byte) (int, error) {
	if room := c.max - len(c.b); room > 0 {
		c.b = append(c.b, p[:min(room, len(p))]...)
	}
	return len(p), nil
}

// asstPDFText is the text of a PDF in the user's Drive, as drive_read_text
// answers a text file: {"path", "text", "cut"}. The same gates: Drive's own
// files only, never data/, a share or a shortcut. The opened file goes to
// pdftotext on its stdin (no path on its command line); at most asstReadMax
// bytes of text are read, then it is stopped.
func asstPDFText(ctx context.Context, s *Server, user, file string) (map[string]any, error) {
	p := path.Clean("/" + strings.TrimSpace(file))[1:]
	if !strings.HasPrefix(p, "files/") {
		return nil, errors.New("only files of Drive (files/...)")
	}
	target, ok := s.users.Resolve("user", user, p)
	if !ok || s.inConfig(target.Abs) {
		return nil, errors.New("no such file")
	}
	f, info, err := target.OpenRegular()
	if err != nil {
		return nil, errors.New("no such file")
	}
	defer f.Close()
	if info.Size() > asstPDFMax {
		return nil, errors.New("the PDF is too big to read (more than 50 MB)")
	}
	text, cut, err := asstPDFRead(ctx, f)
	if err != nil {
		return nil, err
	}
	return map[string]any{"path": p, "text": text, "cut": cut}, nil
}

// asstPDFRead is the text of the PDF read from r, through pdftotext on its
// stdin, at most 10 000 characters (cut: there was more). Also for a mail's
// attachment (assistant_bookings.go).
func asstPDFRead(ctx context.Context, r io.Reader) (string, bool, error) {
	bin, err := exec.LookPath(asstPDFTool)
	if err != nil {
		return "", false, errors.New("PDFs cannot be read: pdftotext (poppler-utils) is not installed on the server")
	}

	ctx, cancel := context.WithTimeout(ctx, asstPDFWait)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "-enc", "UTF-8", "-nopgbrk", "-", "-")
	cmd.Stdin = r
	stderr := &asstCapBuf{max: 4 << 10}
	cmd.Stderr = stderr
	cmd.WaitDelay = 2 * time.Second
	out, err := cmd.StdoutPipe()
	if err != nil {
		return "", false, errors.New("the PDF cannot be read now")
	}
	if err := cmd.Start(); err != nil {
		return "", false, errors.New("the PDF cannot be read now")
	}
	data, _ := io.ReadAll(io.LimitReader(out, asstReadMax+1))
	cut := len(data) > asstReadMax
	if cut {
		data = data[:asstReadMax]
		cmd.Process.Kill() // enough text: the rest is not needed
	}
	err = cmd.Wait()
	switch {
	case ctx.Err() == context.DeadlineExceeded && !cut:
		return "", false, errors.New("the PDF took too long to read")
	case err != nil && !cut:
		if strings.Contains(strings.ToLower(string(stderr.b)), "password") {
			return "", false, errors.New("the PDF is locked with a password")
		}
		return "", false, errors.New("the PDF cannot be read (damaged?)")
	}

	// A read cut at asstReadMax may end inside a character.
	text := strings.ToValidUTF8(string(data), "")
	text = strings.TrimSpace(strings.ReplaceAll(text, "\f", "\n"))
	if text == "" {
		return "", false, errors.New("this PDF holds no text: probably a scan (pictures of pages)")
	}
	cut = cut || utf8.RuneCountInString(text) > 10000
	return ellipsisAt(text, 10000), cut, nil
}
