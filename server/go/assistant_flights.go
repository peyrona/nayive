package main

// The Assistant's flight search (docs/assistant-flights-plan.md): the tool
// flights_search asks the flight service the user picked in ⚙, with their
// own key, and gives the model the best offers: price, times, flights.
//
// Any service, free or paid: the tool knows none of them. Each one is an
// asstFlightService in its own file (assistant_flights_serpapi.go,
// assistant_flights_duffel.go, assistant_flights_own.go) that adds itself to
// asstFlightServices; a new service is one new file plus its name in ⚙.
//
// Search only: no service here holds code that books, pays or holds a seat.
// Each search may cost money, so: at most asstMaxFlightSearches per answer, a
// search kept asstFlightTTL, and a scheduled task never gets the tool.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	asstMaxFlightSearches = 3                // flights_search calls in one answer
	asstFlightTTL         = 30 * time.Minute // the same search, same user, kept
	asstFlightOffers      = 8                // offers sent to the model at most
	asstFlightTimeout     = 40 * time.Second // one search (Duffel waits up to 20 s on airlines)
	asstFlightBody        = 16 << 20         // bytes of one service's answer read at most
)

// asstFlightQuery is one search. It is also the body the "own address"
// service gets (assistant_flights_own.go): keep the JSON names.
type asstFlightQuery struct {
	From     string `json:"from"`             // IATA airport or city code, e.g. "MAD"
	To       string `json:"to"`               // e.g. "LIS"
	Depart   string `json:"depart"`           // YYYY-MM-DD
	Return   string `json:"return,omitempty"` // YYYY-MM-DD; "" = one way
	Adults   int    `json:"adults"`           // 1-9
	Cabin    string `json:"cabin"`            // economy | premium | business | first
	MaxStops int    `json:"max_stops"`        // 0-2; -1 = any
	Currency string `json:"currency"`         // ISO 4217, e.g. "EUR" (a service may answer in its own)
}

// asstFlightOffer is one offer, the same for every service (and what the
// "own address" service answers).
type asstFlightOffer struct {
	Price      float64         `json:"price"`
	Currency   string          `json:"currency"`
	Airlines   []string        `json:"airlines,omitempty"`
	Legs       []asstFlightLeg `json:"legs"`                  // out, then back (when the service gives it)
	Baggage    string          `json:"baggage,omitempty"`     // e.g. "1 checked bag", when known
	BookingURL string          `json:"booking_url,omitempty"` // where to check or book, when given
}

type asstFlightLeg struct {
	Segments []asstFlightSeg `json:"segments"`
	Minutes  int             `json:"minutes,omitempty"` // door to door
	Stops    int             `json:"stops"`
}

type asstFlightSeg struct {
	Flight     string `json:"flight"`                // e.g. "TP 1015"
	Airline    string `json:"airline,omitempty"`     // who sells it
	OperatedBy string `json:"operated_by,omitempty"` // when another airline flies it
	From       string `json:"from"`                  // IATA
	To         string `json:"to"`
	Depart     string `json:"depart"` // local time there: "YYYY-MM-DD HH:MM"
	Arrive     string `json:"arrive"`
	Minutes    int    `json:"minutes,omitempty"`
	Aircraft   string `json:"aircraft,omitempty"`
}

// asstFlightResult is one service's answer.
type asstFlightResult struct {
	Offers    []asstFlightOffer `json:"offers"`
	Link      string            `json:"link,omitempty"`       // a page with these results, for the user
	LinkTitle string            `json:"link_title,omitempty"` // its name under the answer
	Note      string            `json:"note,omitempty"`       // what the model must know (e.g. "outbound only")
}

// asstFlightService is one flight service. addr is the user's own address
// (only the "own" service uses it); key is their key, never logged.
type asstFlightService interface {
	Title() string
	Search(ctx context.Context, key, addr string, q asstFlightQuery) (asstFlightResult, error)
	// Test checks the key without spending a paid search where the service
	// allows it; it answers a short line for ⚙ ("120 searches left").
	Test(ctx context.Context, key, addr string) (string, error)
}

// asstFlightServices: each service's file adds itself in init().
var asstFlightServices = map[string]asstFlightService{}

var (
	errAsstFlightKey   = errors.New("the flight service refused the key: the user should check it in ⚙ Settings › Flights")
	errAsstFlightLimit = errors.New("the flight service refuses more searches now (too many at once, or the plan's searches are used up)")
	asstIATARe         = regexp.MustCompile(`^[A-Z]{3}$`)
	asstCurrencyRe     = regexp.MustCompile(`^[A-Z]{3}$`)
)

func init() {
	asstTools = append(asstTools, asstTool{Name: "flights_search", Group: asstGrpTrips,
		Desc: "Search real flights with prices and times, from the flight service the user set in ⚙. " +
			"Give airports or cities as IATA codes (Madrid MAD, Lisbon LIS, London LON). Answers the best offers by price. " +
			"Each search may cost the user money: few searches, at most 3 per answer. Only searches: it never books or pays. " +
			"In your answer give price, local times, flight numbers and stops; say the time of the search (searched_at) " +
			"and that prices change; follow the result's note.",
		Params: asstObj(map[string]any{
			"from":      asstStr("origin: IATA airport or city code, e.g. MAD"),
			"to":        asstStr("destination: IATA airport or city code, e.g. LIS"),
			"depart":    asstStr("departure day, YYYY-MM-DD"),
			"return":    asstStr("return day, YYYY-MM-DD; leave out for one way"),
			"adults":    asstNum("travellers, 1-9 (default 1)"),
			"cabin":     map[string]any{"type": "string", "enum": []string{"economy", "premium", "business", "first"}, "description": "default economy"},
			"max_stops": asstNum("0 = direct only, 1 or 2; leave out for any"),
			"currency":  asstStr("ISO currency, default EUR"),
		}, "from", "to", "depart"),
		Run: toolFlightsSearch})
}

// ownFlights is the user's flight service, its key and (own address only)
// its address; "" when not set.
func (a *Assistant) ownFlights(user string) (service, key, addr string) {
	o, _ := a.readOwn(user)
	if _, ok := asstFlightServices[o.Flights]; !ok {
		return "", "", ""
	}
	if o.Flights == asstFlightOwn && o.FlightsURL == "" {
		return "", "", ""
	}
	return o.Flights, a.ownFlightsKey(user), o.FlightsURL
}

// ownFlightsKey is the user's stored flight-service key, picked service or not.
func (a *Assistant) ownFlightsKey(user string) string {
	file := a.ownFlightsKeyFile(user)
	if file == "" {
		return ""
	}
	k, _ := os.ReadFile(file)
	return strings.TrimSpace(string(k))
}

func (a *Assistant) hasFlights(user string) bool {
	service, key, _ := a.ownFlights(user)
	return service != "" && key != ""
}

// asstFlightArgs reads and checks the model's arguments.
func asstFlightArgs(raw json.RawMessage) (asstFlightQuery, error) {
	var a struct {
		From, To, Depart, Return, Cabin, Currency string
		Adults                                    float64
		MaxStops                                  *float64 `json:"max_stops"`
	}
	if err := asstArgs(raw, &a); err != nil {
		return asstFlightQuery{}, err
	}
	q := asstFlightQuery{From: strings.ToUpper(strings.TrimSpace(a.From)), To: strings.ToUpper(strings.TrimSpace(a.To)),
		Depart: strings.TrimSpace(a.Depart), Return: strings.TrimSpace(a.Return), Adults: int(a.Adults),
		Cabin: strings.ToLower(strings.TrimSpace(a.Cabin)), MaxStops: -1, Currency: strings.ToUpper(strings.TrimSpace(a.Currency))}
	if !asstIATARe.MatchString(q.From) || !asstIATARe.MatchString(q.To) {
		return q, errors.New("from and to must be 3-letter IATA codes, e.g. MAD")
	}
	if q.From == q.To {
		return q, errors.New("from and to are the same")
	}
	dep, err := time.Parse("2006-01-02", q.Depart)
	if err != nil {
		return q, errors.New("depart must be YYYY-MM-DD")
	}
	if dep.Before(time.Now().AddDate(0, 0, -1)) {
		return q, errors.New("that departure day is in the past")
	}
	if q.Return != "" {
		ret, err := time.Parse("2006-01-02", q.Return)
		if err != nil {
			return q, errors.New("return must be YYYY-MM-DD")
		}
		if ret.Before(dep) {
			return q, errors.New("the return day is before the departure day")
		}
	}
	if q.Adults == 0 {
		q.Adults = 1
	}
	if q.Adults < 1 || q.Adults > 9 {
		return q, errors.New("adults: 1 to 9")
	}
	switch q.Cabin {
	case "":
		q.Cabin = "economy"
	case "economy", "premium", "business", "first":
	default:
		return q, errors.New("cabin: economy, premium, business or first")
	}
	if a.MaxStops != nil {
		q.MaxStops = int(*a.MaxStops)
		if q.MaxStops < 0 || q.MaxStops > 2 {
			q.MaxStops = -1
		}
	}
	if q.Currency == "" {
		q.Currency = "EUR"
	}
	if !asstCurrencyRe.MatchString(q.Currency) {
		return q, errors.New("currency: an ISO code, e.g. EUR")
	}
	return q, nil
}

func toolFlightsSearch(ctx context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	q, err := asstFlightArgs(raw)
	if err != nil {
		return nil, err
	}
	a := s.assistant
	service, key, addr := a.ownFlights(user)
	if service == "" || key == "" {
		return nil, errors.New("flight search is not set up: the user can pick a flight service and add its key in ⚙ Settings › Flights")
	}
	run := asstRunOf(ctx)
	if run != nil {
		run.mu.Lock()
		over := run.flights >= asstMaxFlightSearches
		if !over {
			run.flights++
		}
		run.mu.Unlock()
		if over {
			return nil, errors.New("no more flight searches in this answer (each may cost money): answer with what you have")
		}
	}
	res, err := asstCachedFlights(ctx, user, service, key, addr, q)
	a.noteFlights(user, err)
	if err != nil {
		return nil, err
	}
	res.Offers = asstBestOffers(res.Offers)
	if run != nil && res.Link != "" {
		title := res.LinkTitle
		if title == "" {
			title = asstFlightServices[service].Title()
		}
		run.mu.Lock()
		run.read = append(run.read, asstWebSource{URL: res.Link, Title: title})
		run.allowed[asstURLKey(res.Link)] = true
		run.mu.Unlock()
	}
	out := map[string]any{"service": asstFlightServices[service].Title(),
		"searched_at": time.Now().In(a.userLoc(user)).Format("2006-01-02 15:04"), "offers": res.Offers}
	if len(res.Offers) == 0 {
		out["offers"] = []asstFlightOffer{}
		out["note"] = "no flights found for this search"
	}
	if res.Note != "" {
		out["note"] = res.Note
	}
	if res.Link != "" {
		out["link"] = res.Link
	}
	return out, nil
}

// asstBestOffers sorts by price, then time, and keeps asstFlightOffers.
func asstBestOffers(offers []asstFlightOffer) []asstFlightOffer {
	mins := func(o asstFlightOffer) int {
		n := 0
		for _, l := range o.Legs {
			n += l.Minutes
		}
		return n
	}
	sort.SliceStable(offers, func(i, j int) bool {
		if offers[i].Price != offers[j].Price {
			return offers[i].Price < offers[j].Price
		}
		return mins(offers[i]) < mins(offers[j])
	})
	if len(offers) > asstFlightOffers {
		offers = offers[:asstFlightOffers]
	}
	return offers
}

// asstCachedFlights is one search, kept asstFlightTTL for the same user,
// service, address and query: a repeated question costs nothing.
var (
	asstFlightMu    sync.Mutex
	asstFlightCache = map[string]asstFlightHit{}
)

type asstFlightHit struct {
	at  time.Time
	res asstFlightResult
}

func asstCachedFlights(ctx context.Context, user, service, key, addr string, q asstFlightQuery) (asstFlightResult, error) {
	qb, _ := json.Marshal(q)
	ck := user + "\x00" + service + "\x00" + addr + "\x00" + string(qb)
	asstFlightMu.Lock()
	hit, ok := asstFlightCache[ck]
	if len(asstFlightCache) > 300 {
		for k, v := range asstFlightCache {
			if time.Since(v.at) > asstFlightTTL {
				delete(asstFlightCache, k)
			}
		}
	}
	asstFlightMu.Unlock()
	if ok && time.Since(hit.at) < asstFlightTTL {
		return hit.res, nil
	}
	ctx, cancel := context.WithTimeout(ctx, asstFlightTimeout)
	defer cancel()
	res, err := asstFlightServices[service].Search(ctx, key, addr, q)
	if err != nil {
		if ctx.Err() != nil && !errors.Is(err, errAsstFlightKey) && !errors.Is(err, errAsstFlightLimit) {
			return res, errors.New("the flight service did not answer in time")
		}
		return res, err
	}
	asstFlightMu.Lock()
	asstFlightCache[ck] = asstFlightHit{at: time.Now(), res: res}
	asstFlightMu.Unlock()
	return res, nil
}

// testFlights is ⚙'s Test on the user's stored service and key.
func (a *Assistant) testFlights(ctx context.Context, user string) (map[string]any, error) {
	o, _ := a.readOwn(user)
	svc, ok := asstFlightServices[o.Flights]
	if !ok {
		return nil, errors.New("pick a flight service first")
	}
	if o.Flights == asstFlightOwn && o.FlightsURL == "" {
		return nil, errors.New("set the address first")
	}
	key := a.ownFlightsKey(user)
	if key == "" {
		return nil, errors.New("set the key first")
	}
	ctx, cancel := context.WithTimeout(ctx, asstFlightTimeout)
	defer cancel()
	t0 := time.Now()
	line, err := svc.Test(ctx, key, o.FlightsURL)
	a.noteFlights(user, err)
	if err != nil {
		return nil, err
	}
	return map[string]any{"text": line, "ms": time.Since(t0).Milliseconds()}, nil
}

// noteFlights remembers, in memory, whether the user's last flight search
// failed: the app's (i) shows it as a problem until one works again.
func (a *Assistant) noteFlights(user string, err error) {
	a.hmu.Lock()
	defer a.hmu.Unlock()
	if a.flightsFail == nil {
		a.flightsFail = map[string]asstFail{}
	}
	if err == nil {
		delete(a.flightsFail, user)
		return
	}
	a.flightsFail[user] = asstFail{At: time.Now().UnixMilli(), Kind: asstProbError, Text: ellipsisAt(err.Error(), 300)}
}

// flightsProblem is the user's last flight failure, nil when none.
func (a *Assistant) flightsProblem(user string) *asstFail {
	a.hmu.Lock()
	defer a.hmu.Unlock()
	if f, ok := a.flightsFail[user]; ok {
		return &f
	}
	return nil
}

// asstMinutesISO reads an ISO 8601 duration ("PT1H20M", "P1DT2H") as minutes.
func asstMinutesISO(d string) int {
	var days, h, m int
	d = strings.TrimPrefix(d, "P")
	date, clock, _ := strings.Cut(d, "T")
	fmt.Sscanf(strings.TrimSuffix(date, "D"), "%d", &days)
	if i := strings.Index(clock, "H"); i >= 0 {
		fmt.Sscanf(clock[:i], "%d", &h)
		clock = clock[i+1:]
	}
	if i := strings.Index(clock, "M"); i >= 0 {
		fmt.Sscanf(clock[:i], "%d", &m)
	}
	return days*24*60 + h*60 + m
}
