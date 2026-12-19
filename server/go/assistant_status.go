package main

// The Assistant's flight status (travel plan, phase 6): gate, terminal,
// delays and cancellations of ONE flight, by its number and day. Not the
// flight search (assistant_flights.go): that one finds flights to buy.
//
// As the search, it knows no service: each one is an asstStatusService in its
// own file (assistant_status_aerodatabox.go, assistant_status_aeroapi.go) that
// adds itself to asstStatusServices. Each user picks their own service and
// key in ⚙ Settings › Flights; no key = the tool is not offered.
//
// Used two ways:
//   - the tool flight_status, when the user asks (at most asstMaxStatus per
//     answer; never in a scheduled task's run, each call may cost);
//   - the notices (assistant_schedule.go): the departure-day and before-a-stage
//     notices of a flight stage look its flight up by themselves, the flight
//     number taken from the stage's notes (asstStageFlight).
// A status is kept asstStatusTTL: the same flight asked again costs nothing.

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	asstMaxStatus     = 3                // flight_status calls in one answer
	asstStatusTTL     = 10 * time.Minute // one flight's status, same user, kept
	asstStatusTimeout = 25 * time.Second
	asstStatusNotice  = 2 // flights one notice looks up at most
)

// asstFlightStatus is one flight's status, the same for every service.
type asstFlightStatus struct {
	Flight    string        `json:"flight"` // e.g. "KL 1395"
	Airline   string        `json:"airline,omitempty"`
	Status    string        `json:"status"` // the service's word: "Delayed", "Boarding", "Canceled", "En route"...
	Cancelled bool          `json:"cancelled,omitempty"`
	Diverted  bool          `json:"diverted,omitempty"`
	Departure asstStatusEnd `json:"departure"`
	Arrival   asstStatusEnd `json:"arrival"`
	Aircraft  string        `json:"aircraft,omitempty"`
}

// asstStatusEnd is one end of a flight. Times are local there, "YYYY-MM-DD
// HH:MM"; DelayMin is estimated (or actual) minus scheduled, when both known.
type asstStatusEnd struct {
	Airport   string `json:"airport"` // IATA
	Name      string `json:"name,omitempty"`
	Scheduled string `json:"scheduled,omitempty"`
	Estimated string `json:"estimated,omitempty"`
	Actual    string `json:"actual,omitempty"`
	DelayMin  *int   `json:"delay_minutes,omitempty"`
	Terminal  string `json:"terminal,omitempty"`
	Gate      string `json:"gate,omitempty"`
	CheckIn   string `json:"check_in_desk,omitempty"`
	Belt      string `json:"baggage_belt,omitempty"`
}

// asstStatusService is one flight-status service; key is the user's, never logged.
type asstStatusService interface {
	Title() string
	// Status is every flight with that number on that local day (one
	// mostly; a number flown twice a day gives two). None: not found.
	Status(ctx context.Context, key, flight, day string) ([]asstFlightStatus, error)
	// Test checks the key as cheaply as the service allows: a line for ⚙.
	Test(ctx context.Context, key string) (string, error)
}

var asstStatusServices = map[string]asstStatusService{}

var (
	errAsstStatusKey   = errors.New("the flight-status service refused the key: the user should check it in ⚙ Settings › Flights")
	errAsstStatusLimit = errors.New("the flight-status service refuses more questions now (too many at once, or the plan's quota is used up)")
	// a flight number: airline code (2 letters, or a letter and a digit) and 1-4 digits
	asstFlightNoRe     = regexp.MustCompile(`\b([A-Z]{2}|[A-Z][0-9]|[0-9][A-Z])[ -]?([0-9]{1,4})[A-Z]?\b`)
	asstFlightNoOnlyRe = regexp.MustCompile(`^([A-Z]{2}|[A-Z][0-9]|[0-9][A-Z])([0-9]{1,4})[A-Z]?$`)
)

func init() {
	asstTools = append(asstTools, asstTool{Name: "flight_status", Group: asstGrpTrips,
		Desc: "The live status of ONE flight by its number and day: scheduled and expected times, delay, terminal, gate, " +
			"check-in desk, baggage belt, cancelled or diverted. For the user's own flights (the number is often in the trip " +
			"stage's notes). Not for finding flights to buy (that is flights_search). Each call may cost the user: at most 3 per answer.",
		Params: asstObj(map[string]any{
			"flight": asstStr("the flight number, airline code and number, e.g. TP1015 or IB 3170"),
			"date":   asstStr("the day it departs, local there, YYYY-MM-DD (default today)"),
		}, "flight"), Run: toolFlightStatus})
}

// ownStatus is the user's flight-status service and key ("" and "" when none).
func (a *Assistant) ownStatus(user string) (service, key string) {
	o, _ := a.readOwn(user)
	if _, ok := asstStatusServices[o.FlightStatus]; !ok {
		return "", ""
	}
	return o.FlightStatus, a.ownStatusKey(user)
}

// ownStatusKey is the user's stored flight-status key, picked service or not.
func (a *Assistant) ownStatusKey(user string) string {
	file := a.ownStatusKeyFile(user)
	if file == "" {
		return ""
	}
	k, _ := os.ReadFile(file)
	return strings.TrimSpace(string(k))
}

func (a *Assistant) hasStatus(user string) bool {
	service, key := a.ownStatus(user)
	return service != "" && key != ""
}

// asstFlightNo is s as a flight number "TP1015", or "" when it is not one.
func asstFlightNo(s string) string {
	s = strings.NewReplacer(" ", "", "-", "").Replace(strings.ToUpper(strings.TrimSpace(s)))
	m := asstFlightNoOnlyRe.FindStringSubmatch(s)
	if m == nil {
		return ""
	}
	return m[1] + m[2]
}

func toolFlightStatus(ctx context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var args struct{ Flight, Date string }
	if err := asstArgs(raw, &args); err != nil {
		return nil, err
	}
	flight := asstFlightNo(args.Flight)
	if flight == "" {
		return nil, errors.New("flight must be a flight number: airline code and number, e.g. TP1015")
	}
	a := s.assistant
	day := strings.TrimSpace(args.Date)
	if day == "" {
		day = time.Now().In(a.userLoc(user)).Format("2006-01-02")
	}
	if _, err := time.Parse("2006-01-02", day); err != nil {
		return nil, errors.New("date must be YYYY-MM-DD")
	}
	service, key := a.ownStatus(user)
	if service == "" || key == "" {
		return nil, errors.New("flight status is not set up: the user can pick a flight-status service and add its key in ⚙ Settings › Flights")
	}
	if run := asstRunOf(ctx); run != nil {
		run.mu.Lock()
		over := run.statuses >= asstMaxStatus
		if !over {
			run.statuses++
		}
		run.mu.Unlock()
		if over {
			return nil, errors.New("no more flight-status questions in this answer (each may cost money): answer with what you have")
		}
	}
	list, err := asstCachedStatus(ctx, user, service, key, flight, day)
	a.noteStatus(user, err)
	if err != nil {
		return nil, err
	}
	out := map[string]any{"service": asstStatusServices[service].Title(), "flight": flight, "date": day,
		"asked_at": time.Now().In(a.userLoc(user)).Format("2006-01-02 15:04"), "flights": list}
	if len(list) == 0 {
		out["flights"] = []asstFlightStatus{}
		out["note"] = "the service knows no flight with that number on that day"
	} else {
		out["note"] = "times are local at each airport; gates and times change: say when this was asked (asked_at)"
	}
	return out, nil
}

// asstCachedStatus is one flight's status, kept asstStatusTTL.
var (
	asstStatusMu    sync.Mutex
	asstStatusCache = map[string]asstStatusHit{}
)

type asstStatusHit struct {
	at   time.Time
	list []asstFlightStatus
}

func asstCachedStatus(ctx context.Context, user, service, key, flight, day string) ([]asstFlightStatus, error) {
	ck := user + "\x00" + service + "\x00" + flight + "\x00" + day
	asstStatusMu.Lock()
	hit, ok := asstStatusCache[ck]
	if len(asstStatusCache) > 300 {
		for k, v := range asstStatusCache {
			if time.Since(v.at) > asstStatusTTL {
				delete(asstStatusCache, k)
			}
		}
	}
	asstStatusMu.Unlock()
	if ok && time.Since(hit.at) < asstStatusTTL {
		return hit.list, nil
	}
	ctx, cancel := context.WithTimeout(ctx, asstStatusTimeout)
	defer cancel()
	list, err := asstStatusServices[service].Status(ctx, key, flight, day)
	if err != nil {
		if ctx.Err() != nil && !errors.Is(err, errAsstStatusKey) && !errors.Is(err, errAsstStatusLimit) {
			return nil, errors.New("the flight-status service did not answer in time")
		}
		return nil, err
	}
	if list == nil {
		list = []asstFlightStatus{}
	}
	asstStatusMu.Lock()
	asstStatusCache[ck] = asstStatusHit{at: time.Now(), list: list}
	asstStatusMu.Unlock()
	return list, nil
}

// testStatus is ⚙'s Test on the user's stored service and key.
func (a *Assistant) testStatus(ctx context.Context, user string) (map[string]any, error) {
	o, _ := a.readOwn(user)
	svc, ok := asstStatusServices[o.FlightStatus]
	if !ok {
		return nil, errors.New("pick a flight-status service first")
	}
	key := a.ownStatusKey(user)
	if key == "" {
		return nil, errors.New("set the key first")
	}
	ctx, cancel := context.WithTimeout(ctx, asstStatusTimeout)
	defer cancel()
	t0 := time.Now()
	line, err := svc.Test(ctx, key)
	a.noteStatus(user, err)
	if err != nil {
		return nil, err
	}
	return map[string]any{"text": line, "ms": time.Since(t0).Milliseconds()}, nil
}

// noteStatus remembers, in memory, the user's last failed status question;
// the app's (i) shows it until one works again.
func (a *Assistant) noteStatus(user string, err error) {
	a.hmu.Lock()
	defer a.hmu.Unlock()
	if a.statusFail == nil {
		a.statusFail = map[string]asstFail{}
	}
	if err == nil {
		delete(a.statusFail, user)
		return
	}
	a.statusFail[user] = asstFail{At: time.Now().UnixMilli(), Kind: asstProbError, Text: ellipsisAt(err.Error(), 300)}
}

func (a *Assistant) statusProblem(user string) *asstFail {
	a.hmu.Lock()
	defer a.hmu.Unlock()
	if f, ok := a.statusFail[user]; ok {
		return &f
	}
	return nil
}

// asstStageFlight is the flight number in a flight stage's notes (or its
// place), "" when the stage is not a flight or holds none. Only capital
// letters count ("TP 1015", "IB3170"), so ordinary words never match.
func asstStageFlight(st asstTripStage) string {
	if st.Transport != "flight" {
		return ""
	}
	for _, s := range []string{st.Notes, st.Location} {
		if m := asstFlightNoRe.FindStringSubmatch(s); m != nil {
			return m[1] + m[2]
		}
	}
	return ""
}

// noticeFlights is the status of the flights a notice is about: the flight
// stages of `day` in trip (all of them for the departure point, only stage
// `only` when it is >= 0), at most asstStatusNotice. Nothing when the user
// has no status service; a failed question is left out (the notice goes on).
func (a *Assistant) noticeFlights(ctx context.Context, user string, t asstTrip, day string, only int) []map[string]any {
	service, key := a.ownStatus(user)
	if service == "" || key == "" {
		return nil
	}
	var out []map[string]any
	for i, st := range t.Stages {
		if len(out) >= asstStatusNotice {
			break
		}
		if (only >= 0 && i != only) || (only < 0 && st.StartDate != day) || (st.Enabled != nil && !*st.Enabled) {
			continue
		}
		flight := asstStageFlight(st)
		if flight == "" || !validDate(st.StartDate) {
			continue
		}
		list, err := asstCachedStatus(ctx, user, service, key, flight, st.StartDate)
		a.noteStatus(user, err)
		if err != nil || len(list) == 0 { // not found (or not a flight number after all): nothing to say
			continue
		}
		out = append(out, map[string]any{"stage": st.Location, "flight": flight, "date": st.StartDate, "status": list})
	}
	return out
}
