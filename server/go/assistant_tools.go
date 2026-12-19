package main

// =============================================================================
// assistant_tools.go - what the Assistant's model may look at. READ ONLY.
// =============================================================================
//
// Each tool: a name, a description and a JSON Schema for the model, and a
// function over ONE user's data. None writes anything: not trip.json, not
// calendar.ics, not tasks.json, and mail_read leaves a message unread
// (MessagePeek, mail_imap.go / mail_jmap.go). Every path goes through the
// same gates as the apps' own reads (ownerFile, Users.Resolve).
//
// What a tool answers goes to the model as DATA (assistant.go says so in the
// system text), cut to asstResultMax bytes.
//
// The propose_* tools (assistant_propose.go, added to asstTools there) write
// nothing either: they keep a proposal, saved with the answer; the app that
// owns the data applies it when the user says so.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// The groups of tools. A tool's Group says which subject it belongs to: a
// question asked from an app gets base plus that app's groups (asstFromGroups),
// one asked from the Assistant itself gets them all. Every new tool gets a Group.
const (
	asstGrpBase   = "base"   // of use everywhere: calendar, tasks, contacts, notes, weather
	asstGrpTrips  = "trips"  // the Trips app and the phone's position
	asstGrpMail   = "mail"   // the user's mail accounts
	asstGrpFiles  = "files"  // Drive
	asstGrpPhotos = "photos" // the Photos app's folder (assistant_photos.go)
)

type asstTool struct {
	Name   string
	Group  string // one of asstGrp*
	Desc   string
	Params map[string]any
	Run    func(ctx context.Context, s *Server, user string, args json.RawMessage) (any, error)
}

// schema helpers: an object of properties, some required.
func asstObj(props map[string]any, required ...string) map[string]any {
	o := map[string]any{"type": "object", "properties": props}
	if len(required) > 0 {
		o["required"] = required
	}
	return o
}

func asstStr(desc string) map[string]any {
	return map[string]any{"type": "string", "description": desc}
}
func asstNum(desc string) map[string]any {
	return map[string]any{"type": "number", "description": desc}
}
func asstBool(desc string) map[string]any {
	return map[string]any{"type": "boolean", "description": desc}
}

var asstTools = []asstTool{
	{Name: "trips_list", Group: asstGrpTrips, Desc: "The user's trips (Trips app): id, destination, dates, and whether each is past, now or coming.",
		Params: asstObj(map[string]any{}), Run: toolTripsList},
	{Name: "trip_get", Group: asstGrpTrips, Desc: "One trip in full: its stages with places, dates, times, time zones, transport, accommodation and notes. Its documents: trip_documents.",
		Params: asstObj(map[string]any{"id": asstStr("the trip's id, from trips_list")}, "id"), Run: toolTripGet},
	{Name: "trip_documents", Group: asstGrpTrips, Desc: "The documents kept with a trip and its stages (tickets, bookings, insurance, passport copies...): " +
		"name, type and where the file is. Call it only when the question needs them.",
		Params: asstObj(map[string]any{"id": asstStr("the trip's id, from trips_list")}, "id"), Run: toolTripDocuments},
	{Name: "where_am_i", Group: asstGrpTrips, Desc: "The user's last known position, saved by their phone during a trip, how precise it is, and when.",
		Params: asstObj(map[string]any{}), Run: toolWhereAmI},
	{Name: "calendar_events", Group: asstGrpBase, Desc: "Calendar events between two days (default: today and the next 14 days), optionally only those holding some words.",
		Params: asstObj(map[string]any{"from": asstStr("first day, YYYY-MM-DD"), "to": asstStr("last day, YYYY-MM-DD"),
			"query": asstStr("words the event must hold (optional)")}), Run: toolCalendarEvents},
	{Name: "tasks_list", Group: asstGrpBase, Desc: "The user's tasks (Tasks app) with their subtasks. Done ones only when asked.",
		Params: asstObj(map[string]any{"include_done": asstBool("also the tasks already done")}), Run: toolTasksList},
	{Name: "mail_search", Group: asstGrpMail, Desc: "Search the Inbox of every mail account of the user (sender, subject and text). Newest first.",
		Params: asstObj(map[string]any{"query": asstStr("words to look for")}, "query"), Run: toolMailSearch},
	{Name: "mail_recent", Group: asstGrpMail, Desc: "The newest messages in the Inbox of every mail account of the user, " +
		"newest first (up to 15 of each), or only the unread ones. flagged = the user starred it. For a summary of new or important mail.",
		Params: asstObj(map[string]any{"unread_only": asstBool("only the messages not read yet")}), Run: toolMailRecent},
	{Name: "mail_read", Group: asstGrpMail, Desc: "Read one message found by mail_search or mail_recent. It stays unread for the user.",
		Params: asstObj(map[string]any{"account": asstStr("the account, from mail_search or mail_recent"),
			"ref": asstStr("the message's ref, from mail_search or mail_recent")},
			"account", "ref"), Run: toolMailRead},
	{Name: "contacts_find", Group: asstGrpBase, Desc: "Find people in the user's contacts: name, e-mail, phone, organisation.",
		Params: asstObj(map[string]any{"query": asstStr("words to look for")}, "query"), Run: toolContactsFind},
	{Name: "notes_find", Group: asstGrpBase, Desc: "Find the user's quick notes holding some words.",
		Params: asstObj(map[string]any{"query": asstStr("words to look for")}, "query"), Run: toolNotesFind},
	{Name: "bookmarks_find", Group: asstGrpBase, Desc: "Find the user's saved links (Bookmarks app) by title, address, tags or notes: " +
		"each with its folder. Favourites first, then the newest; up to 20 (more = there are others).",
		Params: asstObj(map[string]any{"query": asstStr("words to look for")}, "query"), Run: toolBookmarksFind},
	{Name: "habits_list", Group: asstGrpBase, Desc: "The user's habits (Habits app) on their today: which are due and done today, " +
		"missed yesterday, the current and longest streak, and this month's due and done days.",
		Params: asstObj(map[string]any{"include_archived": asstBool("also the habits the user archived")}), Run: toolHabitsList},
	{Name: "drive_find", Group: asstGrpFiles, Desc: "Find files and folders in the user's Drive by name.",
		Params: asstObj(map[string]any{"query": asstStr("words of the name")}, "query"), Run: toolDriveFind},
	{Name: "drive_read_text", Group: asstGrpFiles, Desc: "Read a text file or a PDF of the user's Drive (txt, md, csv, json, ics, vcf, html, pdf...). " +
		"Not pictures, nor a scanned PDF (pictures of pages).",
		Params: asstObj(map[string]any{"path": asstStr("the file's path, from drive_find (files/...)")}, "path"), Run: toolDriveReadText},
	{Name: "weather", Group: asstGrpBase, Desc: "Current weather and the next 7 days for a place (a name) or a position. weather_code is a WMO code.",
		Params: asstObj(map[string]any{"place": asstStr("a town or place name"), "lat": asstNum("latitude"), "lon": asstNum("longitude")}),
		Run:    toolWeather},
	{Name: "photos_find", Group: asstGrpPhotos, Desc: "Find and count the user's photos and videos (Photos app) from what is known ABOUT them: " +
		"path, the day taken, where (GPS), size and the user's note. You never see a picture, so you cannot search by what it shows. " +
		"Answers total, total_bytes, counts by_year and by_folder, and the first 30 photos (more = there are others). " +
		"file_date = the camera wrote no date, the file's is given. unread = photos whose date and position could not be read in time: call again to go on.",
		Params: asstObj(map[string]any{"query": asstStr("words the file name, folder or note must hold (optional)"),
			"from": asstStr("taken on or after this day, YYYY-MM-DD"), "to": asstStr("taken on or before this day, YYYY-MM-DD"),
			"place": asstStr("a town or place name: only photos taken near it"), "km": asstNum("how near, in km (default 25)"),
			"folder":  asstStr("only this folder and those inside it (files/...)"),
			"missing": asstStr(`"date": only pictures with no camera date; "place": only pictures with no position`),
			"sort":    asstStr(`"newest" (default), "oldest" or "biggest"`)}), Run: toolPhotosFind},
	{Name: "photos_duplicates", Group: asstGrpPhotos, Desc: "Photos that are probably the same one kept twice: same size in bytes and same camera date. " +
		"Up to 20 groups, biggest first; spare_bytes = what keeping one of each would free. You cannot delete them: the user does it in Photos.",
		Params: asstObj(map[string]any{"folder": asstStr("only this folder and those inside it (files/...)")}), Run: toolPhotosDuplicates},
}

func asstToolByName(name string) (asstTool, bool) {
	for _, t := range asstTools {
		if t.Name == name {
			return t, true
		}
	}
	return asstTool{}, false
}

// asstFromGroups: the groups a question gets, besides base, by the app it was
// asked from (the "from" the apps' Assistant button sends, NayiveUI.assistantButton).
// An app not here gets base only; no "from" (the Assistant itself) gets all.
var asstFromGroups = map[string][]string{
	"trips":  {asstGrpTrips, asstGrpMail, asstGrpFiles, asstGrpPhotos},
	"email":  {asstGrpMail},
	"photos": {asstGrpPhotos},
	"drive":  {asstGrpFiles},
	"write":  {asstGrpFiles},
	"calc":   {asstGrpFiles},
	"text":   {asstGrpFiles},
	// the Assistant's "My day" button: mail, and the trip of today and where
	// the user is (for the weather)
	"my_day": {asstGrpMail, asstGrpTrips},
}

// asstToolDefs are the tools for a question asked from app `from` ("" = all).
// A scheduled task's run ("task:trips,mail", assistant_tasks.go) gets base +
// the groups it names.
func asstToolDefs(from string) []LLMTool {
	groups := asstFromGroups[from]
	if g, ok := asstTaskRun(from); ok {
		groups = g
	}
	out := make([]LLMTool, 0, len(asstTools))
	for _, t := range asstTools {
		if from != "" && t.Group != asstGrpBase && !slices.Contains(groups, t.Group) {
			continue
		}
		out = append(out, LLMTool{Name: t.Name, Desc: t.Desc, Params: t.Params})
	}
	return out
}

// asstArgs reads the model's arguments; missing ones stay zero.
func asstArgs(raw json.RawMessage, dst any) error {
	if len(raw) == 0 {
		return nil
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return errors.New("bad arguments: " + err.Error())
	}
	return nil
}

// asstRules turns the model's words into "has" rules (search.go): every word
// must be there.
func asstRules(query string) []nameRule {
	var vals []string
	for _, w := range strings.Fields(query) {
		vals = append(vals, "has:"+w)
	}
	rules, _ := parseNameRules(vals)
	return rules
}

// -----------------------------------------------------------------------------
// trips and position
// -----------------------------------------------------------------------------

func asstToday(s *Server, user string) string {
	return time.Now().In(s.assistant.userLoc(user)).Format("2006-01-02")
}

func toolTripsList(_ context.Context, s *Server, user string, _ json.RawMessage) (any, error) {
	today := asstToday(s, user)
	type row struct {
		ID          string `json:"id"`
		Destination string `json:"destination"`
		StartDate   string `json:"startDate"`
		EndDate     string `json:"endDate"`
		When        string `json:"when"` // past | now | coming
		Stages      int    `json:"stages"`
	}
	out := []row{}
	for _, lt := range s.ownTrips(user) {
		t := lt.trip
		when := "coming"
		switch {
		case t.EndDate != "" && t.EndDate < today:
			when = "past"
		case t.StartDate != "" && t.StartDate <= today:
			when = "now"
		}
		out = append(out, row{ID: filepath.Base(lt.root), Destination: t.Destination, StartDate: t.StartDate,
			EndDate: t.EndDate, When: when, Stages: len(t.Stages)})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].StartDate > out[j].StartDate })
	return map[string]any{"today": today, "trips": out}, nil
}

// asstTrip is what trip_get reads of trip.json: more than a public link may
// (publicTripFile), less than all - no ids, and the documents only through
// trip_documents, when the model needs them.
type asstTrip struct {
	Destination string          `json:"destination"`
	StartDate   string          `json:"startDate"`
	EndDate     string          `json:"endDate"`
	Stages      []asstTripStage `json:"stages"`
}

type asstTripStage struct {
	Location      string   `json:"location"`
	StartDate     string   `json:"startDate,omitempty"`
	StartTime     string   `json:"startTime,omitempty"`
	EndDate       string   `json:"endDate,omitempty"`
	EndTime       string   `json:"endTime,omitempty"`
	Tz            string   `json:"tz,omitempty"`
	Transport     string   `json:"transport,omitempty"`
	Accommodation string   `json:"accommodation,omitempty"`
	Notes         string   `json:"notes,omitempty"`
	Lat           *float64 `json:"lat,omitempty"`
	Lon           *float64 `json:"lon,omitempty"`
	Enabled       *bool    `json:"enabled,omitempty"`
}

var asstNameRe = regexp.MustCompile(`^[^/\\.][^/\\]*$`)

func toolTripGet(_ context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct{ ID string }
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	if !asstNameRe.MatchString(a.ID) {
		return nil, errors.New("no such trip")
	}
	file := s.ownerFile(user, []string{"data", "trips", a.ID, "trip.json"})
	var t asstTrip
	if file == "" || !loadJSONFile(file, &t) {
		return nil, errors.New("no such trip")
	}
	return t, nil
}

// asstDoc is one document of trip.json, as Trips keeps it.
type asstDoc struct {
	Name string `json:"name"`
	Type string `json:"type,omitempty"`
	Kind string `json:"kind,omitempty"`
	Path string `json:"path,omitempty"`
}

func toolTripDocuments(_ context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct{ ID string }
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	if !asstNameRe.MatchString(a.ID) {
		return nil, errors.New("no such trip")
	}
	file := s.ownerFile(user, []string{"data", "trips", a.ID, "trip.json"})
	var t struct {
		Documents []asstDoc `json:"documents"`
		Stages    []struct {
			Location  string    `json:"location"`
			Documents []asstDoc `json:"documents"`
		} `json:"stages"`
	}
	if file == "" || !loadJSONFile(file, &t) {
		return nil, errors.New("no such trip")
	}
	type stageDocs struct {
		Stage     string    `json:"stage"`
		Documents []asstDoc `json:"documents"`
	}
	stages := []stageDocs{}
	for _, st := range t.Stages {
		if len(st.Documents) > 0 {
			stages = append(stages, stageDocs{Stage: st.Location, Documents: st.Documents})
		}
	}
	trip := t.Documents
	if trip == nil {
		trip = []asstDoc{}
	}
	return map[string]any{"trip": trip, "stages": stages}, nil
}

func toolWhereAmI(_ context.Context, s *Server, user string, _ json.RawMessage) (any, error) {
	var best *tripPosition
	trip := ""
	for _, lt := range s.ownTrips(user) {
		doc := readPositionsDoc(lt.root)
		if l := doc.Latest; l != nil && (best == nil || l.At > best.At) {
			best, trip = l, lt.trip.Destination
		}
	}
	if best == nil {
		return map[string]any{"known": false}, nil
	}
	loc := s.assistant.userLoc(user)
	return map[string]any{"known": true, "lat": best.Lat, "lon": best.Lon, "accuracy_m": best.Acc,
		"at": time.Unix(best.At, 0).In(loc).Format(time.RFC3339), "trip": trip}, nil
}

// -----------------------------------------------------------------------------
// calendar and tasks
// -----------------------------------------------------------------------------

func toolCalendarEvents(_ context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct{ From, To, Query string }
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	loc := s.assistant.userLoc(user)
	today := time.Now().In(loc)
	from := time.Date(today.Year(), today.Month(), today.Day(), 0, 0, 0, 0, loc)
	if a.From != "" {
		d, err := time.ParseInLocation("2006-01-02", a.From, loc)
		if err != nil {
			return nil, errors.New("from: use YYYY-MM-DD")
		}
		from = d
	}
	to := from.AddDate(0, 0, 15)
	if a.To != "" {
		d, err := time.ParseInLocation("2006-01-02", a.To, loc)
		if err != nil {
			return nil, errors.New("to: use YYYY-MM-DD")
		}
		to = d.AddDate(0, 0, 1)
	}
	if !to.After(from) || to.Sub(from) > 400*24*time.Hour {
		return nil, errors.New("pick a range of at most a year")
	}
	file := s.ownerFile(user, []string{"data", "calendar.ics"})
	if file == "" {
		return map[string]any{"events": []any{}}, nil
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, errors.New("the calendar cannot be read")
	}
	q := searchAll{rules: asstRules(a.Query), loc: loc}
	type row struct {
		Title string `json:"title"`
		Start string `json:"start"` // RFC 3339, or a day for an all-day event
		Where string `json:"where,omitempty"`
		Desc  string `json:"description,omitempty"`
		when  int64
	}
	out := []row{}
	for _, ev := range ParseEvents(string(data), loc) {
		if !q.text(ev.Summary, ev.Location, ev.Desc) {
			continue
		}
		base := row{Title: ev.Summary, Where: ev.Location, Desc: ellipsisAt(ev.Desc, 300)}
		day, series := ev.dayEvent(loc)
		switch {
		case series:
			for _, t := range day.StartsBetween(from, to.Add(-time.Second)) {
				r := base
				r.Start, r.when = t.In(loc).Format("2006-01-02"), t.Unix()
				out = append(out, r)
			}
		case ev.StartEpoch != nil:
			for _, t := range ev.StartsBetween(from, to.Add(-time.Second)) {
				r := base
				r.Start, r.when = t.In(loc).Format(time.RFC3339), t.Unix()
				out = append(out, r)
			}
		case ev.Day != "":
			d, err := time.ParseInLocation("2006-01-02", ev.Day, loc)
			if err == nil && !d.Before(from) && d.Before(to) {
				r := base
				r.Start, r.when = ev.Day, d.Unix()
				out = append(out, r)
			}
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].when < out[j].when })
	more := len(out) > 100
	if more {
		out = out[:100]
	}
	return map[string]any{"from": from.Format("2006-01-02"), "to": to.AddDate(0, 0, -1).Format("2006-01-02"),
		"events": out, "more": more}, nil
}

func toolTasksList(_ context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct {
		IncludeDone bool `json:"include_done"`
	}
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	file := s.ownerFile(user, []string{"data", "tasks.json"})
	var tasks []map[string]any
	if file != "" {
		loadJSONFile(file, &tasks)
	}
	out := []map[string]any{}
	for _, t := range tasks {
		if done, _ := t["done"].(bool); done && !a.IncludeDone {
			continue
		}
		delete(t, "id")
		if subs, ok := t["subtasks"].([]any); ok {
			for _, sub := range subs {
				if m, ok := sub.(map[string]any); ok {
					delete(m, "id")
				}
			}
		}
		out = append(out, t)
	}
	return map[string]any{"tasks": out}, nil
}

// -----------------------------------------------------------------------------
// mail
// -----------------------------------------------------------------------------

// mailPeeker is a provider that can open a message without marking it read
// (both of today's: IMAP and JMAP). One that cannot is not read at all.
type mailPeeker interface {
	MessagePeek(ctx context.Context, ref MailRef) (MailMessage, error)
}

func asstAddrs(list []MailAddr) []string {
	out := []string{}
	for _, a := range list {
		if a.Name != "" {
			out = append(out, a.Name+" <"+a.Addr+">")
		} else {
			out = append(out, a.Addr)
		}
	}
	return out
}

// asstMailAcct is one of the user's mail accounts, with its provider.
type asstMailAcct struct {
	ID, Email string
	Prov      MailProvider
}

func asstMailAccts(s *Server, user string) []asstMailAcct {
	var out []asstMailAcct
	for _, acct := range s.mail.Accounts(user) {
		if prov := s.mail.provider(user, acct.ID); prov != nil {
			out = append(out, asstMailAcct{ID: acct.ID, Email: acct.Email, Prov: prov})
		}
	}
	return out
}

// asstMailRows is the first Inbox page of each account, newest first: those
// holding query ("" = all), only the unread ones when unreadOnly, at most per
// of each. A list never marks a message read.
func asstMailRows(ctx context.Context, accts []asstMailAcct, query string, unreadOnly bool, per int) map[string]any {
	type row struct {
		Account string   `json:"account"`
		Ref     string   `json:"ref"`
		From    []string `json:"from"`
		Subject string   `json:"subject"`
		Date    string   `json:"date"`
		Snippet string   `json:"snippet,omitempty"`
		Unread  bool     `json:"unread,omitempty"`
		Flagged bool     `json:"flagged,omitempty"`
		Attach  bool     `json:"attachments,omitempty"`
	}
	out := []row{}
	var errs []string
	for _, acct := range accts {
		page, err := acct.Prov.List(ctx, RoleInbox, query, "")
		if err != nil {
			errs = append(errs, acct.Email+": cannot be read now")
			continue
		}
		n := 0
		for _, m := range page.Items {
			if n == per {
				break
			}
			if unreadOnly && m.Seen {
				continue
			}
			n++
			out = append(out, row{Account: acct.ID, Ref: m.Ref, From: asstAddrs(m.From), Subject: m.Subject,
				Date: m.Date.Format(time.RFC3339), Snippet: ellipsisAt(m.Snippet, 200), Unread: !m.Seen, Flagged: m.Flagged,
				Attach: m.Attach})
		}
	}
	res := map[string]any{"messages": out}
	if len(errs) > 0 {
		res["problems"] = errs
	}
	return res
}

func toolMailSearch(ctx context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct{ Query string }
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	if strings.TrimSpace(a.Query) == "" {
		return nil, errors.New("say what to look for")
	}
	return asstMailRows(ctx, asstMailAccts(s, user), a.Query, false, 10), nil
}

func toolMailRecent(ctx context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct {
		UnreadOnly bool `json:"unread_only"`
	}
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	return asstMailRows(ctx, asstMailAccts(s, user), "", a.UnreadOnly, 15), nil
}

var (
	asstScriptRe = regexp.MustCompile(`(?is)<(script|style|head)[^>]*>.*?</(script|style|head)>`)
	asstBreakRe  = regexp.MustCompile(`(?i)<(br|/p|/div|/tr|/li|/h[1-6])[^>]*>`)
	asstTagRe    = regexp.MustCompile(`<[^>]*>`)
	asstBlankRe  = regexp.MustCompile(`\n[ \t]*\n[\s]*`)
)

// asstHTMLText is an HTML mail's text, roughly: enough for a model to read.
func asstHTMLText(h string) string {
	h = asstScriptRe.ReplaceAllString(h, " ")
	h = asstBreakRe.ReplaceAllString(h, "\n")
	h = html.UnescapeString(asstTagRe.ReplaceAllString(h, " "))
	return strings.TrimSpace(asstBlankRe.ReplaceAllString(h, "\n\n"))
}

func toolMailRead(ctx context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct{ Account, Ref string }
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	ref, ok := parseMailRef(a.Ref)
	if !ok {
		return nil, errors.New("bad ref")
	}
	prov := s.mail.provider(user, a.Account)
	if prov == nil {
		return nil, errors.New("no such account")
	}
	peek, ok := prov.(mailPeeker)
	if !ok {
		return nil, errors.New("this account's messages cannot be read without marking them read")
	}
	msg, err := peek.MessagePeek(ctx, ref)
	if err != nil {
		return nil, errors.New("the message cannot be read now")
	}
	text := msg.Text
	if strings.TrimSpace(text) == "" {
		text = asstHTMLText(msg.HTML)
	}
	// each file with its part id, for mail_attachment_text (assistant_bookings.go)
	files := []map[string]any{}
	for _, p := range msg.Parts {
		if !p.Inline {
			files = append(files, map[string]any{"part": p.ID, "name": p.Name, "type": p.Type, "size": p.Size})
		}
	}
	return map[string]any{"from": asstAddrs(msg.From), "to": asstAddrs(msg.To), "cc": asstAddrs(msg.Cc),
		"subject": msg.Subject, "date": msg.Date.Format(time.RFC3339), "text": ellipsisAt(text, 8000),
		"attachments": files}, nil
}

// -----------------------------------------------------------------------------
// contacts, notes, Drive
// -----------------------------------------------------------------------------

func toolContactsFind(_ context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct{ Query string }
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	rules := asstRules(a.Query)
	if len(rules) == 0 {
		return nil, errors.New("say what to look for")
	}
	hits := []ContactHit{}
	if file := s.ownerFile(user, []string{"data", "contacts.vcf"}); file != "" {
		hits = searchContacts(file, searchAll{rules: rules, limit: 20})
	}
	hits, more := cutHits(hits, 20)
	return map[string]any{"contacts": hits, "more": more}, nil
}

func toolNotesFind(_ context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct{ Query string }
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	rules := asstRules(a.Query)
	if len(rules) == 0 {
		return nil, errors.New("say what to look for")
	}
	hits := []NoteHit{}
	if file := s.ownerFile(user, []string{"data", "notes", "notes.json"}); file != "" {
		hits = searchNotes(file, searchAll{rules: rules, limit: 20})
	}
	hits, more := cutHits(hits, 20)
	return map[string]any{"notes": hits, "more": more}, nil
}

func toolDriveFind(_ context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct{ Query string }
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	rules := asstRules(a.Query)
	if len(rules) == 0 {
		return nil, errors.New("say what to look for")
	}
	spec := SearchSpec{rules: rules, exts: map[string]bool{}}
	nodes, more := SearchBy(s.searchRoots("user", user), 30, spec.keep)
	type row struct {
		Path   string `json:"path"`
		Folder bool   `json:"folder,omitempty"`
		Size   *int64 `json:"size,omitempty"`
		Date   string `json:"modified,omitempty"`
	}
	out := []row{}
	for _, n := range dropLinks(nodes) {
		r := row{Path: n.Path, Folder: n.Nodes != nil, Size: n.Size}
		if n.MTime != nil {
			r.Date = time.Unix(*n.MTime, 0).Format("2006-01-02")
		}
		out = append(out, r)
	}
	return map[string]any{"files": out, "more": more}, nil
}

const asstReadMax = 256 << 10 // bytes of a file read at most

func toolDriveReadText(ctx context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct{ Path string }
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	p := path.Clean("/" + strings.TrimSpace(a.Path))[1:]
	if strings.EqualFold(filepath.Ext(p), ".pdf") {
		return asstPDFText(ctx, s, user, p) // the same gates, through pdftotext (assistant_more.go)
	}
	// Drive's own files only (what drive_find finds): never data/ (the apps'
	// and the servers' own files), never a share or a shortcut through one.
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
	data, err := io.ReadAll(io.LimitReader(f, asstReadMax))
	if err != nil {
		return nil, errors.New("the file cannot be read")
	}
	// A read cut at asstReadMax may end inside a character: up to 3 bytes off.
	probe := data
	for i := 0; i < 3 && len(probe) > 0 && !utf8.Valid(probe); i++ {
		probe = probe[:len(probe)-1]
	}
	if !utf8.Valid(probe) || strings.ContainsRune(string(data), 0) {
		return nil, errors.New("not a text file")
	}
	text := strings.ToValidUTF8(string(data), "")
	ext := strings.ToLower(filepath.Ext(p))
	if ext == ".html" || ext == ".htm" {
		text = asstHTMLText(text)
	}
	cut := info.Size() > asstReadMax || utf8.RuneCountInString(text) > 10000
	return map[string]any{"path": p, "text": ellipsisAt(text, 10000), "cut": cut}, nil
}

// -----------------------------------------------------------------------------
// weather (Open-Meteo, from the server, cached: few requests)
// -----------------------------------------------------------------------------

const (
	asstWeatherTTL = 30 * time.Minute
	asstPlaceTTL   = 7 * 24 * time.Hour
)

type asstCached struct {
	at   time.Time
	data any
}

var (
	asstCacheMu sync.Mutex
	asstCache   = map[string]asstCached{}
	// asstGetJSON is the one outbound GET; a variable so a test can swap the internet.
	asstGetJSON = func(ctx context.Context, u string, dst any) error {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		if err != nil {
			return err
		}
		req.Header.Set("User-Agent", "Nayive/1.0 (Assistant; https://github.com/peyrona/nayive)")
		resp, err := asstHTTP.Do(req)
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			return fmt.Errorf("HTTP %d", resp.StatusCode)
		}
		return json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(dst)
	}
)

// asstCachedJSON answers u from the cache, or asks and keeps it for ttl.
func asstCachedJSON(ctx context.Context, u string, ttl time.Duration) (any, error) {
	asstCacheMu.Lock()
	hit, ok := asstCache[u]
	if len(asstCache) > 500 {
		for k, v := range asstCache {
			if time.Since(v.at) > asstPlaceTTL {
				delete(asstCache, k)
			}
		}
	}
	asstCacheMu.Unlock()
	if ok && time.Since(hit.at) < ttl {
		return hit.data, nil
	}
	var data any
	if err := asstGetJSON(ctx, u, &data); err != nil {
		return nil, err
	}
	asstCacheMu.Lock()
	asstCache[u] = asstCached{at: time.Now(), data: data}
	asstCacheMu.Unlock()
	return data, nil
}

// asstPlace is a place's name as a position, from Open-Meteo's geocoder (cached).
func asstPlace(ctx context.Context, name string) (lat, lon float64, label string, err error) {
	got, err := asstCachedJSON(ctx, "https://geocoding-api.open-meteo.com/v1/search?count=1&format=json&name="+
		url.QueryEscape(name), asstPlaceTTL)
	if err != nil {
		return 0, 0, "", errors.New("the place cannot be looked up now")
	}
	m, _ := got.(map[string]any)
	list, _ := m["results"].([]any)
	if len(list) == 0 {
		return 0, 0, "", errors.New("no such place")
	}
	first, _ := list[0].(map[string]any)
	lat, ok1 := first["latitude"].(float64)
	lon, ok2 := first["longitude"].(float64)
	if !ok1 || !ok2 {
		return 0, 0, "", errors.New("no such place")
	}
	return lat, lon, fmt.Sprint(first["name"], ", ", first["country"]), nil
}

func toolWeather(ctx context.Context, _ *Server, _ string, raw json.RawMessage) (any, error) {
	var a struct {
		Place    string
		Lat, Lon *float64
	}
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	place := ""
	if a.Lat == nil || a.Lon == nil {
		name := strings.TrimSpace(a.Place)
		if name == "" {
			return nil, errors.New("give a place or a position")
		}
		lat, lon, label, err := asstPlace(ctx, name)
		if err != nil {
			return nil, err
		}
		a.Lat, a.Lon, place = &lat, &lon, label
	}
	if !validLatLon(*a.Lat, *a.Lon) {
		return nil, errors.New("bad position")
	}
	// rounded to ~1 km: the cache serves a whole town, and no exact spot leaves
	u := "https://api.open-meteo.com/v1/forecast?latitude=" + strconv.FormatFloat(*a.Lat, 'f', 2, 64) +
		"&longitude=" + strconv.FormatFloat(*a.Lon, 'f', 2, 64) +
		"&current=temperature_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m" +
		"&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max,precipitation_sum,sunrise,sunset" +
		"&timezone=auto&forecast_days=7"
	got, err := asstCachedJSON(ctx, u, asstWeatherTTL)
	if err != nil {
		return nil, errors.New("the weather cannot be fetched now")
	}
	m, _ := got.(map[string]any)
	out := map[string]any{"timezone": m["timezone"], "current": m["current"], "current_units": m["current_units"],
		"daily": m["daily"], "daily_units": m["daily_units"]}
	if place != "" {
		out["place"] = place
	}
	return out, nil
}
