package main

// flights_search (assistant_flights*.go) against fake services built from
// each service's documented answers: SerpApi's Google Flights, Duffel, and
// the user's own address; the user's own key and service, the 3 searches per
// answer, the 30-minute cache, no tool without a key or in a scheduled task.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
)

// a SerpApi answer as its docs show it (best_flights / other_flights)
const asstSerpSample = `{
 "search_metadata": {"status": "Success", "google_flights_url": "https://www.google.com/travel/flights?tfs=abc"},
 "best_flights": [{
  "flights": [{"departure_airport": {"name": "Adolfo Suárez Madrid–Barajas", "id": "MAD", "time": "2027-05-14 09:05"},
               "arrival_airport": {"name": "Humberto Delgado", "id": "LIS", "time": "2027-05-14 09:20"},
               "duration": 75, "airplane": "Airbus A320", "airline": "Iberia", "travel_class": "Economy",
               "flight_number": "IB 3104", "legroom": "29 in", "extensions": ["Average legroom (29 in)"]}],
  "total_duration": 75, "carbon_emissions": {"this_flight": 60000}, "price": 142, "type": "Round trip",
  "departure_token": "dep-1"}],
 "other_flights": [{
  "flights": [{"departure_airport": {"id": "MAD", "time": "2027-05-14 07:15"}, "arrival_airport": {"id": "OPO", "time": "2027-05-14 07:30"},
               "duration": 75, "airline": "TAP Air Portugal", "flight_number": "TP 1015"},
              {"departure_airport": {"id": "OPO", "time": "2027-05-14 09:00"}, "arrival_airport": {"id": "LIS", "time": "2027-05-14 09:55"},
               "duration": 55, "airline": "TAP Air Portugal", "flight_number": "TP 1940"}],
  "layovers": [{"duration": 90, "name": "Porto", "id": "OPO"}],
  "total_duration": 220, "price": 118, "type": "Round trip", "departure_token": "dep-2"}]
}`

func TestAssistantFlightsSerpApi(t *testing.T) {
	var mu sync.Mutex
	var got []string
	answer := asstSerpSample
	status := 200
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		got = append(got, r.URL.Path+"?"+r.URL.RawQuery)
		a, st := answer, status
		mu.Unlock()
		w.WriteHeader(st)
		if r.URL.Path == "/account.json" {
			w.Write([]byte(`{"plan_name": "Free Plan", "searches_per_month": 250, "plan_searches_left": 180, "total_searches_left": 180}`))
			return
		}
		w.Write([]byte(a))
	}))
	t.Cleanup(fake.Close)
	oldS, oldA := asstSerpURL, asstSerpAccountURL
	asstSerpURL, asstSerpAccountURL = fake.URL+"/search", fake.URL+"/account.json"
	oldLocal, oldPort := bmAllowLocal, bmAllowPort
	bmAllowLocal, bmAllowPort = true, func(string) bool { return true }
	t.Cleanup(func() { asstSerpURL, asstSerpAccountURL = oldS, oldA; bmAllowLocal, bmAllowPort = oldLocal, oldPort })

	svc := asstFlightServices["serpapi"]
	q := asstFlightQuery{From: "MAD", To: "LIS", Depart: "2027-05-14", Return: "2027-05-17", Adults: 2, Cabin: "business", MaxStops: 0, Currency: "EUR"}
	res, err := svc.Search(context.Background(), "serp-SECRET", "", q)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"engine=google_flights", "departure_id=MAD", "arrival_id=LIS", "outbound_date=2027-05-14",
		"type=2", "adults=2", "travel_class=3", "stops=1", "currency=EUR", "api_key=serp-SECRET"} {
		if !strings.Contains(got[0], want) {
			t.Errorf("request %s lacks %s", got[0], want)
		}
	}
	if len(res.Offers) != 2 || res.Offers[0].Price != 142 || res.Offers[1].Legs[0].Stops != 1 ||
		res.Offers[1].Legs[0].Segments[1].Flight != "TP 1940" || res.Offers[0].Legs[0].Segments[0].Depart != "2027-05-14 09:05" ||
		res.Offers[0].Currency != "EUR" || res.Offers[0].Airlines[0] != "Iberia" {
		t.Fatalf("offers = %+v", res.Offers)
	}
	if strings.Contains(got[0], "return_date") || !strings.Contains(res.Note, "depart = 2027-05-17") ||
		res.Link != "https://www.google.com/travel/flights?tfs=abc" {
		t.Errorf("a round trip must search one way and say the return is another search: %s %q %q", got[0], res.Note, res.Link)
	}
	best := asstBestOffers(res.Offers)
	if best[0].Price != 118 {
		t.Errorf("the cheapest must come first: %+v", best)
	}

	// one way: type 2, no stops filter, Google's own link when the answer has none
	mu.Lock()
	answer = `{"best_flights": []}`
	mu.Unlock()
	res, err = svc.Search(context.Background(), "serp-SECRET", "", asstFlightQuery{From: "MAD", To: "LIS", Depart: "2027-05-14",
		Adults: 1, Cabin: "economy", MaxStops: -1, Currency: "EUR"})
	if err != nil || len(res.Offers) != 0 || res.Note != "" || !strings.HasPrefix(res.Link, "https://www.google.com/travel/flights?q=") {
		t.Fatalf("one way = %+v %v", res, err)
	}
	if !strings.Contains(got[1], "type=2") || strings.Contains(got[1], "stops=") || strings.Contains(got[1], "return_date") {
		t.Errorf("one-way request = %s", got[1])
	}

	// no flight is not a failure; a refused key is, and no error ever shows the key
	mu.Lock()
	answer = `{"search_metadata": {"status": "Success"}, "error": "Google Flights hasn't returned any results for this query."}`
	mu.Unlock()
	if res, err := svc.Search(context.Background(), "serp-SECRET", "", q); err != nil || len(res.Offers) != 0 {
		t.Errorf("no results = %+v %v", res, err)
	}
	mu.Lock()
	answer, status = `{"error": "Invalid API key. Your API key should be here: https://serpapi.com/manage-api-key"}`, 401
	mu.Unlock()
	if _, err := svc.Search(context.Background(), "serp-SECRET", "", q); !errors.Is(err, errAsstFlightKey) {
		t.Errorf("a refused key = %v", err)
	}
	mu.Lock()
	answer, status = `{"error": "Your account has run out of searches."}`, 429
	mu.Unlock()
	if _, err := svc.Search(context.Background(), "serp-SECRET", "", q); !errors.Is(err, errAsstFlightLimit) {
		t.Errorf("searches used up = %v", err)
	}
	mu.Lock()
	answer, status = `{"error": "Something odd"}`, 500
	mu.Unlock()
	if _, err := svc.Search(context.Background(), "serp-SECRET", "", q); err == nil || strings.Contains(err.Error(), "SECRET") {
		t.Errorf("an error must never show the key: %v", err)
	}
	// unreachable: the Go error holds the address (and the key): never shown
	asstSerpURL = "http://127.0.0.1:1/search"
	if _, err := svc.Search(context.Background(), "serp-SECRET", "", q); err == nil || strings.Contains(err.Error(), "SECRET") {
		t.Errorf("an unreachable service must not show the key: %v", err)
	}
	mu.Lock()
	status = 200
	mu.Unlock()
	if line, err := svc.Test(context.Background(), "serp-SECRET", ""); err != nil || line != "180 searches left" {
		t.Errorf("test = %q %v", line, err)
	}
}

// a Duffel offer request's answer as its docs describe it (one offer)
const asstDuffelSample = `{"data": {"id": "orq_1", "offers": [{
  "id": "off_1", "total_amount": "236.40", "total_currency": "GBP", "expires_at": "2027-05-01T10:42:14.545Z",
  "owner": {"name": "British Airways", "iata_code": "BA"},
  "slices": [{"duration": "PT2H35M", "origin": {"iata_code": "LHR"}, "destination": {"iata_code": "LIS"},
    "segments": [{"origin": {"iata_code": "LHR", "time_zone": "Europe/London"}, "destination": {"iata_code": "LIS", "time_zone": "Europe/Lisbon"},
      "departing_at": "2027-05-14T07:15:00", "arriving_at": "2027-05-14T09:50:00", "duration": "PT2H35M",
      "marketing_carrier": {"name": "British Airways", "iata_code": "BA"}, "marketing_carrier_flight_number": "500",
      "operating_carrier": {"name": "Iberia Express", "iata_code": "I2"}, "aircraft": {"name": "Airbus A320"},
      "passengers": [{"passenger_id": "pas_1", "cabin_class": "economy", "baggages": [{"type": "checked", "quantity": 1}, {"type": "carry_on", "quantity": 1}]}]}]},
   {"duration": "PT2H30M", "segments": [{"origin": {"iata_code": "LIS"}, "destination": {"iata_code": "LHR"},
      "departing_at": "2027-05-17T18:00:00", "arriving_at": "2027-05-17T20:30:00", "duration": "PT2H30M",
      "marketing_carrier": {"name": "British Airways", "iata_code": "BA"}, "marketing_carrier_flight_number": "501",
      "operating_carrier": {"name": "British Airways", "iata_code": "BA"}}]}]}]}}`

func TestAssistantFlightsDuffel(t *testing.T) {
	var mu sync.Mutex
	var heads http.Header
	var body map[string]any
	status := 201
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		heads = r.Header.Clone()
		if r.Method == http.MethodGet && r.URL.Path == "/air/airlines" {
			w.Write([]byte(`{"data": [{"name": "British Airways", "iata_code": "BA"}], "meta": {}}`))
			return
		}
		if r.Method != http.MethodPost || r.URL.Path != "/air/offer_requests" || r.URL.Query().Get("return_offers") != "true" {
			http.NotFound(w, r)
			return
		}
		json.NewDecoder(r.Body).Decode(&body)
		w.WriteHeader(status)
		if status == 401 {
			w.Write([]byte(`{"errors": [{"type": "authentication_error", "code": "access_token_not_found", "message": "The access token was not recognised"}]}`))
			return
		}
		if status == 422 {
			w.Write([]byte(`{"errors": [{"type": "validation_error", "code": "invalid_date", "message": "departure_date is in the past"}]}`))
			return
		}
		w.Write([]byte(asstDuffelSample))
	}))
	t.Cleanup(fake.Close)
	old := asstDuffelURL
	asstDuffelURL = fake.URL
	oldLocal, oldPort := bmAllowLocal, bmAllowPort
	bmAllowLocal, bmAllowPort = true, func(string) bool { return true }
	t.Cleanup(func() { asstDuffelURL = old; bmAllowLocal, bmAllowPort = oldLocal, oldPort })

	svc := asstFlightServices["duffel"]
	q := asstFlightQuery{From: "LHR", To: "LIS", Depart: "2027-05-14", Return: "2027-05-17", Adults: 2, Cabin: "premium", MaxStops: -1, Currency: "EUR"}
	res, err := svc.Search(context.Background(), "duffel_live_K", "", q)
	if err != nil {
		t.Fatal(err)
	}
	if heads.Get("Authorization") != "Bearer duffel_live_K" || heads.Get("Duffel-Version") != "v2" {
		t.Errorf("headers = %v", heads)
	}
	data, _ := body["data"].(map[string]any)
	slices, _ := data["slices"].([]any)
	pax, _ := data["passengers"].([]any)
	if len(slices) != 2 || len(pax) != 2 || data["cabin_class"] != "premium_economy" || data["max_connections"] != float64(2) {
		t.Errorf("body = %v", body)
	}
	if len(res.Offers) != 1 {
		t.Fatalf("offers = %+v", res.Offers)
	}
	o := res.Offers[0]
	if o.Price != 236.40 || o.Currency != "GBP" || len(o.Legs) != 2 || o.Legs[0].Minutes != 155 || o.Baggage != "1 checked bag" ||
		o.Legs[0].Segments[0].Flight != "BA 500" || o.Legs[0].Segments[0].OperatedBy != "Iberia Express" ||
		o.Legs[0].Segments[0].Depart != "2027-05-14 07:15" || o.Legs[1].Segments[0].OperatedBy != "" {
		t.Errorf("offer = %+v", o)
	}
	if !strings.Contains(res.Note, "airline's own site") {
		t.Errorf("note = %q", res.Note)
	}
	if line, err := svc.Test(context.Background(), "duffel_test_K", ""); err != nil || !strings.Contains(line, "TEST key") {
		t.Errorf("test = %q %v", line, err)
	}
	mu.Lock()
	status = 401
	mu.Unlock()
	if _, err := svc.Search(context.Background(), "bad", "", q); !errors.Is(err, errAsstFlightKey) {
		t.Errorf("a refused key = %v", err)
	}
	mu.Lock()
	status = 422
	mu.Unlock()
	if _, err := svc.Search(context.Background(), "k", "", q); err == nil || !strings.Contains(err.Error(), "in the past") {
		t.Errorf("a refused search = %v", err)
	}
	if asstMinutesISO("P1DT2H5M") != 26*60+5 || asstMinutesISO("PT45M") != 45 {
		t.Error("ISO durations")
	}
}

func TestAssistantFlightsOwnAddress(t *testing.T) {
	var mu sync.Mutex
	var gotQ asstFlightQuery
	auth := ""
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		auth = r.Header.Get("Authorization")
		if r.URL.Path == "/moved" {
			http.Redirect(w, r, "/flights", http.StatusFound)
			return
		}
		if r.Method == http.MethodGet {
			w.Write([]byte(`{"nayive_flights": 1, "name": "Kiwi via my proxy"}`))
			return
		}
		json.NewDecoder(r.Body).Decode(&gotQ)
		w.Write([]byte(`{"offers": [{"price": 99.5, "currency": "EUR", "airlines": ["Vueling"], "booking_url": "javascript:alert(1)",
			"legs": [{"segments": [{"flight": "VY 8460", "from": "BCN", "to": "LIS", "depart": "2027-05-14 10:00", "arrive": "2027-05-14 11:05"}], "minutes": 125, "stops": 0}]},
			{"price": 0, "legs": []}], "link": "https://example.net/r/1", "note": "Prices include one bag."}`))
	}))
	t.Cleanup(fake.Close)

	svc := asstFlightServices[asstFlightOwn]
	q := asstFlightQuery{From: "BCN", To: "LIS", Depart: "2027-05-14", Adults: 1, Cabin: "economy", MaxStops: -1, Currency: "EUR"}

	// the real guard (bmControl): a local address is refused, even https
	if _, err := svc.Search(context.Background(), "k", "https://127.0.0.1:1/flights", q); err == nil || !strings.Contains(err.Error(), "public Internet") {
		t.Fatalf("a local address must be refused: %v", err)
	}
	if asstFlightAddr("http://example.net/x") != "" || asstFlightAddr("https://u:p@example.net/x") != "" ||
		asstFlightAddr("https://example.net/flights") == "" {
		t.Error("the address check")
	}

	oldLocal, oldPort := bmAllowLocal, bmAllowPort
	bmAllowLocal, bmAllowPort = true, func(string) bool { return true }
	t.Cleanup(func() { bmAllowLocal, bmAllowPort = oldLocal, oldPort })
	if line, err := svc.Test(context.Background(), "own-K", fake.URL+"/flights"); err != nil || line != "Kiwi via my proxy" {
		t.Errorf("test = %q %v", line, err)
	}
	res, err := svc.Search(context.Background(), "own-K", fake.URL+"/flights", q)
	if err != nil {
		t.Fatal(err)
	}
	if auth != "Bearer own-K" || gotQ.From != "BCN" || gotQ.Depart != "2027-05-14" || gotQ.MaxStops != -1 {
		t.Errorf("the request: %q %+v", auth, gotQ)
	}
	if len(res.Offers) != 1 || res.Offers[0].BookingURL != "" || res.Link != "https://example.net/r/1" || res.Note != "Prices include one bag." {
		t.Errorf("result = %+v", res)
	}
	// never a redirect: the key must not follow one
	if _, err := svc.Search(context.Background(), "own-K", fake.URL+"/moved", q); err == nil || !strings.Contains(err.Error(), "redirect") {
		t.Errorf("a redirect = %v", err)
	}
}

func TestAssistantFlightsTool(t *testing.T) {
	var mu sync.Mutex
	searches := 0
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/account.json" {
			w.Write([]byte(`{"plan_searches_left": 5}`))
			return
		}
		mu.Lock()
		searches++
		mu.Unlock()
		w.Write([]byte(asstSerpSample))
	}))
	t.Cleanup(fake.Close)
	oldS, oldA := asstSerpURL, asstSerpAccountURL
	asstSerpURL, asstSerpAccountURL = fake.URL+"/search", fake.URL+"/account.json"
	oldLocal, oldPort := bmAllowLocal, bmAllowPort
	bmAllowLocal, bmAllowPort = true, func(string) bool { return true }
	t.Cleanup(func() { asstSerpURL, asstSerpAccountURL = oldS, oldA; bmAllowLocal, bmAllowPort = oldLocal, oldPort })

	srv, ts, _ := newTestServer(t)
	admin := asstClient(t, ts.URL, "jefe", "secreto")
	if code, got := asstCall(t, admin, "POST", ts.URL+"/api/assistant/admin", `{"action":"user","name":"ana","enabled":true}`); code != 200 {
		t.Fatalf("admin = %d %s", code, got)
	}
	has := func(from string) bool {
		for _, d := range srv.assistant.toolDefs("ana", from) {
			if d.Name == "flights_search" {
				return true
			}
		}
		return false
	}
	if has("") {
		t.Fatal("flights_search offered with no flight service")
	}
	ana := asstClient(t, ts.URL, "ana", "abc")
	if code, _ := asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"save","flights":"skyscanner"}`); code != 400 {
		t.Errorf("an unknown flight service = %d, want 400", code)
	}
	if code, _ := asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"save","flights_url":"http://example.net/f"}`); code != 400 {
		t.Errorf("an http address = %d, want 400", code)
	}
	for _, body := range []string{`{"action":"save","flights":"serpapi","flights_url":"https://example.net/f"}`, `{"action":"flights_key","key":"serp-K"}`} {
		if code, got := asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", body); code != 200 {
			t.Fatalf("own %s = %d %s", body, code, got)
		}
	}
	if _, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/own", ""); strings.Contains(got, "serp-K") ||
		!strings.Contains(got, `"has_flights_key":true`) || !strings.Contains(got, `"flights":"serpapi"`) ||
		!strings.Contains(got, `"flights_url":"https://example.net/f"`) {
		t.Fatalf("own settings must say the key is there and never show it: %s", got)
	}
	if info, err := os.Stat(srv.assistant.ownFlightsKeyFile("ana")); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("the flights key file must be 0600: %v %v", info, err)
	}
	if !has("") || !has("trips") {
		t.Fatal("flights_search not offered with the user's own key")
	}
	if has("email") || has(asstTaskFrom+"trips") {
		t.Error("flights_search must not be offered outside the trips group, nor in a scheduled task")
	}

	// at most 3 searches in one answer; the same search again costs nothing
	run := srv.assistant.newRun("ana")
	ctx := context.WithValue(context.Background(), asstRunKey{}, run)
	args := func(day string) json.RawMessage {
		return json.RawMessage(`{"from":"mad","to":"LIS","depart":"2027-06-0` + day + `","return":"2027-06-15","max_stops":0}`)
	}
	for _, day := range []string{"7", "7", "8"} {
		out, err := toolFlightsSearch(ctx, srv, "ana", args(day))
		if err != nil {
			t.Fatal(err)
		}
		m := out.(map[string]any)
		if m["searched_at"] == "" || !strings.Contains(m["note"].(string), "another search") || len(m["offers"].([]asstFlightOffer)) != 2 {
			t.Errorf("result = %+v", m)
		}
	}
	if _, err := toolFlightsSearch(ctx, srv, "ana", args("9")); err == nil || !strings.Contains(err.Error(), "no more flight searches") {
		t.Errorf("a 4th search in one answer = %v", err)
	}
	if searches != 2 {
		t.Errorf("searches sent = %d, want 2 (one kept)", searches)
	}
	if src := run.sources(""); len(src) == 0 || !strings.Contains(src[0].URL, "google.com/travel/flights") {
		t.Errorf("the Google Flights link must be under the answer: %+v", src)
	}
	if _, err := toolFlightsSearch(context.Background(), srv, "ana", json.RawMessage(`{"from":"MADRID","to":"LIS","depart":"2027-06-07"}`)); err == nil {
		t.Error("a city name instead of an IATA code must be refused")
	}
	if _, err := toolFlightsSearch(context.Background(), srv, "ana", json.RawMessage(`{"from":"MAD","to":"LIS","depart":"2020-01-01"}`)); err == nil {
		t.Error("a day in the past must be refused")
	}
	if _, got := asstCall(t, ana, "POST", ts.URL+"/api/assistant/own", `{"action":"flights_test"}`); !strings.Contains(got, `"ok":true`) {
		t.Errorf("flights test = %s", got)
	}
	if srv.assistant.flightsProblem("ana") != nil {
		t.Error("no flight problem after good searches")
	}
	srv.assistant.noteFlights("ana", errAsstFlightKey)
	if _, got := asstCall(t, ana, "GET", ts.URL+"/api/assistant/status", ""); !strings.Contains(got, `"flights_fail":{`) {
		t.Errorf("status must carry the flight problem: %s", got)
	}
}
