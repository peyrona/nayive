package main

// =============================================================================
// assistant_propose.go - the Assistant's proposals (plan: travel phase 3,
// general phase F).
// =============================================================================
//
// The model never changes anything. To add a trip, stages, tasks or calendar
// events, or to prepare a message, it calls a propose_* tool; the server
// checks the arguments and keeps the proposal in the answer's run. When the
// answer is saved (ask, assistant.go), the proposals are saved with it, in
// data/assistant/proposals.json (assistant_store.go, SEALED), and the answer
// names them (asstMsg.Proposals): the app shows a card with "Show and apply"
// / "Discard".
//
// "Show and apply" opens the app that owns the data (trips/, tasks/,
// calendar/ ?proposal=<id>), which shows the change and applies it in the
// browser with its own, sealed code (NayiveUI.proposal / proposalPick, then
// GET /api/assistant/proposal/<id> and POST .../done). chat.text opens Chat
// with the text ready; the user sends it. NOTHING here writes trip.json,
// tasks.json or calendar.ics.
//
// Every element carries a fixed id made here (never by the model): the app
// uses it as the trip, stage, task, subtask id or the event's UID ("asst-"
// + id), so applying twice never adds twice.
//
// Groups: propose_trip is trips (it needs the trips' ids); propose_tasks,
// propose_events and propose_message are base, so a question asked from
// eMail, Tasks or Calendar can propose too.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	asstPropMax     = 4  // proposals one answer may make
	asstPropItems   = 40 // stages, tasks, subtasks or events in one proposal
	asstPropDays    = 30 // closed proposals are kept this long, unless the user picks otherwise (⚙)
	asstPropDaysMax = 3650
)

// The kinds of a proposal.
const (
	asstPropTripNew    = "trip.new"
	asstPropTripStages = "trip.stages"
	asstPropTasks      = "tasks.add"
	asstPropEvents     = "calendar.add"
	asstPropChat       = "chat.text"
)

// asstPropNote is what a propose_* tool answers the model.
const asstPropNote = "Proposal saved. The user sees a card under your answer with \"Show and apply\": nothing changes until " +
	"they apply it in the app. Do not propose the same thing again; say briefly in your answer what you proposed."

func asstArr(desc string, items map[string]any) map[string]any {
	return map[string]any{"type": "array", "description": desc, "items": items}
}

var asstProposeTools = []asstTool{
	{Name: "propose_trip", Group: asstGrpTrips, Desc: "Propose a NEW trip (kind \"new\", with its stages) or new stages for a trip that exists " +
		"(kind \"stages\", trip = its id from trips_list). Stages are only added: never changed or removed. The user applies it in Trips.",
		Params: asstObj(map[string]any{
			"kind":        asstStr(`"new" or "stages"`),
			"title":       asstStr("a short title for the card, in the user's language"),
			"trip":        asstStr(`kind "stages": the trip's id, from trips_list`),
			"destination": asstStr(`kind "new": where to`),
			"start_date":  asstStr(`kind "new": first day, YYYY-MM-DD`),
			"end_date":    asstStr(`kind "new": last day, YYYY-MM-DD`),
			"stages": asstArr("the stages, in order", asstObj(map[string]any{
				"location":   asstStr("the place: a town, an airport, a hotel's town"),
				"start_date": asstStr("YYYY-MM-DD"), "start_time": asstStr("HH:MM, 24 h (optional)"),
				"end_date": asstStr("YYYY-MM-DD (optional)"), "end_time": asstStr("HH:MM, 24 h (optional)"),
				"transport": asstStr("how the user gets there: bus, flight, ship, car, train or other"),
				"notes":     asstStr("hotel, booking code, anything to keep (optional)")}, "location", "start_date")),
		}, "kind"), Run: toolProposeTrip},
	{Name: "propose_tasks", Group: asstGrpBase, Desc: "Propose new tasks (Tasks app), each with its subtasks; and/or items (luggage, papers) " +
		"for a trip's \"Prepare the trip to…\" task: trip = its id from trips_list, subtasks = the items. The user applies it in Tasks.",
		Params: asstObj(map[string]any{
			"title": asstStr("a short title for the card, in the user's language"),
			"tasks": asstArr("new tasks", asstObj(map[string]any{
				"text":     asstStr("the task"),
				"subtasks": asstArr("its steps (optional)", asstStr("one step"))}, "text")),
			"trip":     asstStr("a trip's id, from trips_list (optional)"),
			"subtasks": asstArr("items for that trip's preparation task", asstStr("one item")),
		}), Run: toolProposeTasks},
	{Name: "propose_events", Group: asstGrpBase, Desc: "Propose new events for the user's calendar (an appointment, a due date, a booking). " +
		"No time = an all-day event. The user applies it in Calendar.",
		Params: asstObj(map[string]any{
			"title": asstStr("a short title for the card, in the user's language"),
			"events": asstArr("the events", asstObj(map[string]any{
				"title": asstStr("the event"), "date": asstStr("YYYY-MM-DD"), "time": asstStr("HH:MM, 24 h (none: all day)"),
				"end_date": asstStr("YYYY-MM-DD (optional)"), "end_time": asstStr("HH:MM, 24 h (optional)"),
				"location": asstStr("where (optional)"), "notes": asstStr("notes (optional)")}, "title", "date")),
		}, "events"), Run: toolProposeEvents},
	{Name: "propose_message", Group: asstGrpBase, Desc: "Prepare a chat message for the user to send (for example, to tell the family about a trip). " +
		"Chat opens with the text ready; the user picks the chat and sends it. You never send anything.",
		Params: asstObj(map[string]any{
			"title": asstStr("a short title for the card, in the user's language"),
			"text":  asstStr("the message, in the user's language")}, "text"), Run: toolProposeMessage},
}

// asstProposal is one proposal as proposals.json keeps it and the apps read it.
type asstProposal struct {
	ID     string          `json:"id"`
	Type   string          `json:"type"` // asstProp*
	Title  string          `json:"title"`
	Status string          `json:"status"` // "open", "applied" or "dismissed"
	At     int64           `json:"at"`     // unix ms
	DoneAt int64           `json:"done_at,omitempty"`
	Data   json.RawMessage `json:"data"` // by type: see the apps (NayiveUI.proposal)
}

type asstProposals struct {
	Proposals []asstProposal `json:"proposals"`
}

var asstPropIDRe = regexp.MustCompile(`^[0-9a-f]{16,32}$`)

// propose keeps one proposal in the answer's run; ask saves it with the answer.
func asstPropose(ctx context.Context, kind, title string, data any) (any, error) {
	run := asstRunOf(ctx)
	if run == nil {
		return nil, errors.New("proposals cannot be made here")
	}
	raw, err := json.Marshal(data)
	if err != nil {
		return nil, errors.New("cannot encode the proposal")
	}
	run.mu.Lock()
	defer run.mu.Unlock()
	if len(run.proposals) >= asstPropMax {
		return nil, fmt.Errorf("at most %d proposals in one answer", asstPropMax)
	}
	p := asstProposal{ID: newAsstID(), Type: kind, Title: asstPropText(title, 120), Status: "open", At: time.Now().UnixMilli(), Data: raw}
	run.proposals = append(run.proposals, p)
	return map[string]any{"proposal": p.ID, "note": asstPropNote}, nil
}

// asstPropText is s trimmed, one line or many, at most max runes.
func asstPropText(s string, max int) string {
	s = strings.TrimSpace(strings.ToValidUTF8(s, ""))
	if utf8.RuneCountInString(s) > max {
		s = strings.TrimSpace(string([]rune(s)[:max]))
	}
	return s
}

func asstPropLine(s string, max int) string {
	return asstPropText(strings.Join(strings.Fields(s), " "), max)
}

// asstPropDate is a real day as YYYY-MM-DD; "" when s is empty, an error
// when it is something else.
func asstPropDate(s, what string) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", nil
	}
	if _, err := time.Parse("2006-01-02", s); err != nil {
		return "", fmt.Errorf("%s must be a day, YYYY-MM-DD", what)
	}
	return s, nil
}

var asstPropTimeRe = regexp.MustCompile(`^([01]?\d|2[0-3]):([0-5]\d)$`)

// asstPropTime is HH:MM; "" when s is empty.
func asstPropTime(s, what string) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", nil
	}
	m := asstPropTimeRe.FindStringSubmatch(s)
	if m == nil {
		return "", fmt.Errorf("%s must be HH:MM, 24 h", what)
	}
	if len(m[1]) == 1 {
		m[1] = "0" + m[1]
	}
	return m[1] + ":" + m[2], nil
}

func init() { asstTools = append(asstTools, asstProposeTools...) }

var asstTransports = map[string]bool{"bus": true, "flight": true, "ship": true, "car": true, "train": true, "other": true}

// -----------------------------------------------------------------------------
// trips
// -----------------------------------------------------------------------------

type asstPropTrip struct {
	// Trips' own id, with its own JSON type: a number for a trip made by
	// hand (Date.now()), a string when trip.json holds one; a new trip's is
	// a hex string made here. Tasks matches tripReminder by it, strictly.
	ID          json.RawMessage `json:"id"`
	Destination string          `json:"destination"`
	StartDate   string          `json:"startDate"`
	EndDate     string          `json:"endDate,omitempty"`
}

type asstPropStage struct {
	ID        string `json:"id"`
	Location  string `json:"location"`
	StartDate string `json:"startDate"`
	StartTime string `json:"startTime"`
	EndDate   string `json:"endDate"`
	EndTime   string `json:"endTime"`
	Transport string `json:"transport"`
	Notes     string `json:"notes"`
}

// asstTripRef is a trip of the user's by the id trips_list gives (its
// folder): the id Trips knows it by (trip.json's own "id"), its destination
// and first day. False: no such trip.
func asstTripRef(s *Server, user, dir string) (asstPropTrip, bool) {
	dir = strings.TrimSpace(dir)
	if !asstNameRe.MatchString(dir) {
		return asstPropTrip{}, false
	}
	file := s.ownerFile(user, []string{"data", "trips", dir, "trip.json"})
	var t struct {
		ID          json.RawMessage `json:"id"`
		Destination string          `json:"destination"`
		StartDate   string          `json:"startDate"`
	}
	if file == "" || !loadJSONFile(file, &t) {
		return asstPropTrip{}, false
	}
	var id any
	if json.Unmarshal(t.ID, &id) != nil {
		return asstPropTrip{}, false
	}
	switch v := id.(type) {
	case string:
		if v == "" {
			return asstPropTrip{}, false
		}
	case float64:
	default: // no id, or not one Trips makes
		return asstPropTrip{}, false
	}
	return asstPropTrip{ID: t.ID, Destination: t.Destination, StartDate: t.StartDate}, true
}

func toolProposeTrip(ctx context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct {
		Kind, Title, Trip, Destination string
		StartDate                      string `json:"start_date"`
		EndDate                        string `json:"end_date"`
		Stages                         []struct {
			Location, Transport, Notes string
			StartDate                  string `json:"start_date"`
			StartTime                  string `json:"start_time"`
			EndDate                    string `json:"end_date"`
			EndTime                    string `json:"end_time"`
		}
	}
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	if len(a.Stages) > asstPropItems {
		return nil, fmt.Errorf("at most %d stages", asstPropItems)
	}
	stages := []asstPropStage{}
	for i, st := range a.Stages {
		n := fmt.Sprintf("stage %d: ", i+1)
		ps := asstPropStage{ID: newAsstID(), Location: asstPropLine(st.Location, 200), Notes: asstPropText(st.Notes, 2000), Transport: "other"}
		if ps.Location == "" {
			return nil, errors.New(n + "location is needed")
		}
		var err error
		if ps.StartDate, err = asstPropDate(st.StartDate, n+"start_date"); err != nil {
			return nil, err
		}
		if ps.StartDate == "" {
			return nil, errors.New(n + "start_date is needed")
		}
		if ps.EndDate, err = asstPropDate(st.EndDate, n+"end_date"); err != nil {
			return nil, err
		}
		if ps.StartTime, err = asstPropTime(st.StartTime, n+"start_time"); err != nil {
			return nil, err
		}
		if ps.EndTime, err = asstPropTime(st.EndTime, n+"end_time"); err != nil {
			return nil, err
		}
		if ps.EndDate != "" && ps.EndDate+ps.EndTime < ps.StartDate+ps.StartTime {
			return nil, errors.New(n + "it ends before it starts")
		}
		if t := strings.ToLower(strings.TrimSpace(st.Transport)); asstTransports[t] {
			ps.Transport = t
		}
		stages = append(stages, ps)
	}

	switch strings.TrimSpace(a.Kind) {
	case "new":
		trip := asstPropTrip{ID: json.RawMessage(jsonString(newAsstID())), Destination: asstPropLine(a.Destination, 200)}
		if trip.Destination == "" {
			return nil, errors.New("destination is needed")
		}
		var err error
		if trip.StartDate, err = asstPropDate(a.StartDate, "start_date"); err != nil {
			return nil, err
		}
		if trip.EndDate, err = asstPropDate(a.EndDate, "end_date"); err != nil {
			return nil, err
		}
		if trip.StartDate == "" || trip.EndDate == "" {
			return nil, errors.New("start_date and end_date are needed")
		}
		if trip.EndDate < trip.StartDate {
			return nil, errors.New("end_date is before start_date")
		}
		title := a.Title
		if strings.TrimSpace(title) == "" {
			title = trip.Destination
		}
		return asstPropose(ctx, asstPropTripNew, title, map[string]any{"trip": trip, "stages": stages})
	case "stages":
		trip, ok := asstTripRef(s, user, a.Trip)
		if !ok {
			return nil, errors.New("no such trip: give its id from trips_list")
		}
		if len(stages) == 0 {
			return nil, errors.New("no stages")
		}
		title := a.Title
		if strings.TrimSpace(title) == "" {
			title = trip.Destination
		}
		return asstPropose(ctx, asstPropTripStages, title, map[string]any{"trip": trip, "stages": stages})
	}
	return nil, errors.New(`kind must be "new" or "stages"`)
}

// -----------------------------------------------------------------------------
// tasks
// -----------------------------------------------------------------------------

type asstPropSub struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}

type asstPropTask struct {
	ID       string        `json:"id"`
	Text     string        `json:"text"`
	Subtasks []asstPropSub `json:"subtasks"`
}

// asstPropSubs are the non-empty lines of list, each with a fresh id.
func asstPropSubs(list []string) ([]asstPropSub, error) {
	if len(list) > asstPropItems {
		return nil, fmt.Errorf("at most %d subtasks", asstPropItems)
	}
	out := []asstPropSub{}
	for _, t := range list {
		if t = asstPropLine(t, 300); t != "" {
			out = append(out, asstPropSub{ID: newAsstID(), Text: t})
		}
	}
	return out, nil
}

func toolProposeTasks(ctx context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct {
		Title, Trip string
		Tasks       []struct {
			Text     string
			Subtasks []string
		}
		Subtasks []string
	}
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	if len(a.Tasks) > asstPropItems {
		return nil, fmt.Errorf("at most %d tasks", asstPropItems)
	}
	tasks := []asstPropTask{}
	for _, t := range a.Tasks {
		pt := asstPropTask{ID: newAsstID(), Text: asstPropLine(t.Text, 300)}
		if pt.Text == "" {
			continue
		}
		var err error
		if pt.Subtasks, err = asstPropSubs(t.Subtasks); err != nil {
			return nil, err
		}
		tasks = append(tasks, pt)
	}
	data := map[string]any{"tasks": tasks}
	title := a.Title
	if strings.TrimSpace(a.Trip) != "" {
		trip, ok := asstTripRef(s, user, a.Trip)
		if !ok {
			return nil, errors.New("no such trip: give its id from trips_list")
		}
		subs, err := asstPropSubs(a.Subtasks)
		if err != nil {
			return nil, err
		}
		if len(subs) > 0 {
			data["trip"], data["subtasks"] = trip, subs
			if strings.TrimSpace(title) == "" {
				title = trip.Destination
			}
		}
	} else if len(a.Subtasks) > 0 {
		return nil, errors.New("subtasks without a task go with a trip: give trip, or put them in a task")
	}
	if len(tasks) == 0 && data["subtasks"] == nil {
		return nil, errors.New("nothing to propose")
	}
	if strings.TrimSpace(title) == "" && len(tasks) > 0 {
		title = tasks[0].Text
	}
	return asstPropose(ctx, asstPropTasks, title, data)
}

// -----------------------------------------------------------------------------
// calendar and chat
// -----------------------------------------------------------------------------

type asstPropEvent struct {
	ID       string `json:"id"`
	Title    string `json:"title"`
	Date     string `json:"date"`
	Time     string `json:"time"`
	EndDate  string `json:"end_date"`
	EndTime  string `json:"end_time"`
	Location string `json:"location"`
	Notes    string `json:"notes"`
}

func toolProposeEvents(ctx context.Context, _ *Server, _ string, raw json.RawMessage) (any, error) {
	var a struct {
		Title  string
		Events []struct {
			Title, Date, Time, Location, Notes string
			EndDate                            string `json:"end_date"`
			EndTime                            string `json:"end_time"`
		}
	}
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	if len(a.Events) == 0 {
		return nil, errors.New("no events")
	}
	if len(a.Events) > asstPropItems {
		return nil, fmt.Errorf("at most %d events", asstPropItems)
	}
	events := []asstPropEvent{}
	for i, e := range a.Events {
		n := fmt.Sprintf("event %d: ", i+1)
		pe := asstPropEvent{ID: newAsstID(), Title: asstPropLine(e.Title, 200), Location: asstPropLine(e.Location, 200), Notes: asstPropText(e.Notes, 2000)}
		if pe.Title == "" {
			return nil, errors.New(n + "title is needed")
		}
		var err error
		if pe.Date, err = asstPropDate(e.Date, n+"date"); err != nil {
			return nil, err
		}
		if pe.Date == "" {
			return nil, errors.New(n + "date is needed")
		}
		if pe.EndDate, err = asstPropDate(e.EndDate, n+"end_date"); err != nil {
			return nil, err
		}
		if pe.Time, err = asstPropTime(e.Time, n+"time"); err != nil {
			return nil, err
		}
		if pe.EndTime, err = asstPropTime(e.EndTime, n+"end_time"); err != nil {
			return nil, err
		}
		if pe.Time == "" {
			pe.EndTime = "" // all day
		}
		end := pe.EndDate
		if end == "" {
			end = pe.Date
		}
		if end < pe.Date || (end == pe.Date && pe.EndTime != "" && pe.EndTime < pe.Time) {
			return nil, errors.New(n + "it ends before it starts")
		}
		events = append(events, pe)
	}
	title := a.Title
	if strings.TrimSpace(title) == "" {
		title = events[0].Title
	}
	return asstPropose(ctx, asstPropEvents, title, map[string]any{"events": events})
}

func toolProposeMessage(ctx context.Context, _ *Server, _ string, raw json.RawMessage) (any, error) {
	var a struct{ Title, Text string }
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	text := asstPropText(a.Text, asstTextMax)
	if text == "" {
		return nil, errors.New("text is needed")
	}
	title := a.Title
	if strings.TrimSpace(title) == "" {
		title = asstPropLine(text, 60)
	}
	return asstPropose(ctx, asstPropChat, title, map[string]any{"text": text})
}

// -----------------------------------------------------------------------------
// reading
// -----------------------------------------------------------------------------

// readProposals is the user's proposals, as stored; none when there is no file.
func (a *Assistant) readProposals(user string) []asstProposal {
	file := a.srv.ownerFile(user, []string{"data", "assistant", "proposals.json"})
	if file == "" {
		return nil
	}
	var all asstProposals
	loadJSONFile(file, &all)
	return all.Proposals
}

// propKeepDays is how long the user keeps closed proposals (⚙), in days.
func (a *Assistant) propKeepDays(user string) int {
	o, _ := a.readOwn(user)
	if o.ProposalDays <= 0 {
		return asstPropDays
	}
	return min(o.ProposalDays, asstPropDaysMax)
}
