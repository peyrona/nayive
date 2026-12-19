package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestAssistantSecretary: propose_mail, propose_expense and expenses_list
// accept what they should, refuse the rest, and write nothing.
func TestAssistantSecretary(t *testing.T) {
	srv, _, _ := newTestServer(t)
	trip := filepath.Join(srv.cfg.HomesDir, "ana", "data", "trips", "lisboa")
	os.MkdirAll(trip, 0o755)
	os.WriteFile(filepath.Join(trip, "trip.json"), []byte(`{"id":"t-77","destination":"Lisboa","startDate":"2027-05-01"}`), 0o644)
	expBody := []byte(`{"expenses":[{"id":"a1","what":"Taxi","amount":12.5,"currency":"EUR","date":"2027-05-02","kind":"transport"},` +
		`{"id":"a2","what":"Dinner","amount":30,"currency":"EUR","date":"2027-05-01","kind":"food"},` +
		`{"id":"a3","what":"Pub","amount":8,"currency":"GBP","date":"2027-05-03","kind":"food"},` +
		`{"id":"a4","what":"bad","amount":-3,"currency":"EUR","date":"2027-05-03"}]}`)
	os.WriteFile(filepath.Join(trip, "expenses.json"), expBody, 0o644)

	run := &asstRun{}
	ctx := context.WithValue(context.Background(), asstRunKey{}, run)
	call := func(name, args string) (any, error) {
		tool, ok := asstToolByName(name)
		if !ok {
			t.Fatalf("no tool %s", name)
		}
		return tool.Run(ctx, srv, "ana", json.RawMessage(args))
	}
	bad := []struct{ tool, args string }{
		{"propose_mail", `{"to":["not an address"],"subject":"x","text":"y"}`},
		{"propose_mail", `{"to":["a@b.pt"],"subject":"x","text":"  "}`},
		{"propose_mail", `{"to":["a@b.pt"],"subject":" ","text":"y"}`},
		{"propose_expense", `{"trip":"nowhere","expenses":[{"what":"x","amount":1,"currency":"EUR","date":"2027-05-01"}]}`},
		{"propose_expense", `{"trip":"lisboa","expenses":[]}`},
		{"propose_expense", `{"trip":"lisboa","expenses":[{"what":"x","amount":0,"currency":"EUR","date":"2027-05-01"}]}`},
		{"propose_expense", `{"trip":"lisboa","expenses":[{"what":"x","amount":3,"currency":"euro","date":"2027-05-01"}]}`},
		{"propose_expense", `{"trip":"lisboa","expenses":[{"what":"x","amount":3,"currency":"EUR","date":"2027-02-30"}]}`},
		{"propose_expense", `{"trip":"lisboa","expenses":[{"what":" ","amount":3,"currency":"EUR","date":"2027-05-01"}]}`},
	}
	for _, c := range bad {
		if _, err := call(c.tool, c.args); err == nil {
			t.Errorf("%s(%s) was accepted", c.tool, c.args)
		}
	}
	if len(run.proposals) != 0 {
		t.Fatalf("a refused proposal was kept: %+v", run.proposals)
	}

	if _, err := call("propose_mail", `{"to":["Hotel Sol <reservas@hotelsol.pt>","reservas@hotelsol.pt"],"cc":[],
		"subject":"Late arrival","text":"Dear hotel,\nwe arrive at 23:00.\nAna","account":"acc1"}`); err != nil {
		t.Fatal(err)
	}
	if _, err := call("propose_expense", `{"trip":"lisboa","expenses":[{"what":"Pastéis de Belém","amount":"7,40 €","currency":"eur",
		"date":"2027-05-02","kind":"food"},{"what":"Tram","amount":3,"currency":"EUR","date":"2027-05-02","kind":"bus"}]}`); err != nil {
		t.Fatal(err)
	}
	if len(run.proposals) != 2 {
		t.Fatalf("proposals = %d", len(run.proposals))
	}
	m, e := run.proposals[0], run.proposals[1]
	var md asstPropMailData
	json.Unmarshal(m.Data, &md)
	if m.Type != asstPropMail || m.Title != "Late arrival" || len(md.To) != 1 || md.To[0] != "reservas@hotelsol.pt" ||
		md.Account != "acc1" || !strings.Contains(md.Text, "23:00") {
		t.Errorf("mail proposal = %+v %+v", m, md)
	}
	var ed struct {
		Trip     asstPropTrip
		Expenses []asstExpense
	}
	json.Unmarshal(e.Data, &ed)
	if e.Type != asstPropExpense || string(ed.Trip.ID) != `"t-77"` || len(ed.Expenses) != 2 ||
		ed.Expenses[0].Amount != 7.40 || ed.Expenses[0].Currency != "EUR" || ed.Expenses[0].Kind != "food" ||
		ed.Expenses[1].Kind != "other" || !asstPropIDRe.MatchString(ed.Expenses[0].ID) {
		t.Errorf("expense proposal = %+v %+v", e, ed)
	}

	got, err := call("expenses_list", `{"trip":"lisboa"}`)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(got)
	if !strings.Contains(string(raw), `"totals":{"EUR":42.5,"GBP":8}`) || strings.Contains(string(raw), `"bad"`) ||
		strings.Index(string(raw), "Dinner") > strings.Index(string(raw), "Taxi") {
		t.Errorf("expenses_list = %s", raw)
	}
	if _, err := call("expenses_list", `{"trip":"../beto"}`); err == nil {
		t.Error("expenses_list left the trips")
	}
	if now, _ := os.ReadFile(filepath.Join(trip, "expenses.json")); string(now) != string(expBody) {
		t.Error("expenses.json changed")
	}

	for in, want := range map[any]float64{"1.234,50": 1234.5, "23.5": 23.5, "1,234.50 USD": 1234.5, 12.345: 12.35, "1.000": 1000} {
		if f, ok := asstAmount(in); !ok || f != want {
			t.Errorf("asstAmount(%v) = %v %v, want %v", in, f, ok, want)
		}
	}
	for _, in := range []any{"", "abc", -1.0, 0.0, true} {
		if _, ok := asstAmount(in); ok {
			t.Errorf("asstAmount(%v) accepted", in)
		}
	}
}

// TestAssistantFlightStatus: the AeroDataBox and AeroAPI adapters read their
// answers; the tool checks the number, caches, counts per answer; a flight
// stage's notes give its number to the notices.
func TestAssistantFlightStatus(t *testing.T) {
	var mu sync.Mutex
	var heads http.Header
	var paths []string
	status := 200
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		heads = r.Header.Clone()
		paths = append(paths, r.URL.RequestURI())
		if status != 200 {
			w.WriteHeader(status)
			w.Write([]byte(`{"message":"nope"}`))
			return
		}
		switch {
		case strings.HasPrefix(r.URL.Path, "/flights/Number/XX9999/"):
			w.WriteHeader(204)
		case strings.HasPrefix(r.URL.Path, "/flights/Number/") && r.URL.Query().Get("dateLocalRole") == "Departure":
			w.Write([]byte(`[{"number":"KL 1395","status":"Delayed","airline":{"name":"KLM"},"aircraft":{"model":"Boeing 737-800"},
				"departure":{"airport":{"iata":"AMS","name":"Amsterdam"},"scheduledTime":{"utc":"2027-05-01 08:00Z","local":"2027-05-01 10:00+02:00"},
				"revisedTime":{"utc":"2027-05-01 08:45Z","local":"2027-05-01 10:45+02:00"},"terminal":"2","gate":"D5","checkInDesk":"12-20"},
				"arrival":{"airport":{"iata":"MAD"},"scheduledTime":{"utc":"2027-05-01 10:40Z","local":"2027-05-01 12:40+02:00"},"baggageBelt":"12"}}]`))
		case strings.HasPrefix(r.URL.Path, "/flights/"):
			w.Write([]byte(`{"flights":[{"ident_iata":"KL1395","operator_iata":"KL","status":"Scheduled / Delayed","cancelled":false,
				"origin":{"code_iata":"AMS","timezone":"Europe/Amsterdam"},"destination":{"code_iata":"MAD","timezone":"Europe/Madrid"},
				"gate_origin":"D5","terminal_origin":"2","baggage_claim":"12","scheduled_out":"` + time.Now().UTC().Format("2006-01-02") + `T08:00:00Z",
				"estimated_out":"` + time.Now().UTC().Format("2006-01-02") + `T08:30:00Z","departure_delay":1800}]}`))
		default:
			w.Write([]byte(`{"iata":"MAD","fullName":"Madrid"}`))
		}
	}))
	t.Cleanup(fake.Close)
	oldR, oldM, oldA := asstADBRapidURL, asstADBMarketURL, asstAeroAPIURL
	asstADBRapidURL, asstADBMarketURL, asstAeroAPIURL = fake.URL, fake.URL, fake.URL
	oldLocal, oldPort := bmAllowLocal, bmAllowPort
	bmAllowLocal, bmAllowPort = true, func(string) bool { return true }
	t.Cleanup(func() {
		asstADBRapidURL, asstADBMarketURL, asstAeroAPIURL = oldR, oldM, oldA
		bmAllowLocal, bmAllowPort = oldLocal, oldPort
	})

	ctx := context.Background()
	list, err := asstStatusServices["aerodatabox"].Status(ctx, "K1", "KL1395", "2027-05-01")
	if err != nil || len(list) != 1 {
		t.Fatalf("aerodatabox = %+v %v", list, err)
	}
	f := list[0]
	if heads.Get("X-RapidAPI-Key") != "K1" || f.Status != "Delayed" || f.Departure.Gate != "D5" || f.Departure.Estimated != "2027-05-01 10:45" ||
		f.Departure.DelayMin == nil || *f.Departure.DelayMin != 45 || f.Arrival.Belt != "12" || f.Departure.CheckIn != "12-20" || f.Cancelled {
		t.Errorf("aerodatabox status = %+v", f)
	}
	if list, err := asstStatusServices["aerodatabox_market"].Status(ctx, "K2", "XX9999", "2027-05-01"); err != nil || len(list) != 0 ||
		heads.Get("x-api-market-key") != "K2" {
		t.Errorf("none found = %+v %v", list, err)
	}
	today := time.Now().UTC().Format("2006-01-02")
	list, err = asstStatusServices["aeroapi"].Status(ctx, "K3", "KL1395", today)
	if err != nil || len(list) != 1 || heads.Get("x-apikey") != "K3" || list[0].Departure.Scheduled != asstAeroLocal(today+"T08:00:00Z", "Europe/Amsterdam") ||
		*list[0].Departure.DelayMin != 30 || list[0].Arrival.Belt != "12" {
		t.Errorf("aeroapi = %+v %v", list, err)
	}
	if _, err := asstStatusServices["aeroapi"].Status(ctx, "K3", "KL1395", time.Now().AddDate(0, 0, 9).Format("2006-01-02")); err == nil {
		t.Error("aeroapi asked beyond its window")
	}
	mu.Lock()
	status = 401
	mu.Unlock()
	if _, err := asstStatusServices["aerodatabox"].Test(ctx, "bad"); !errors.Is(err, errAsstStatusKey) {
		t.Errorf("a refused key = %v", err)
	}
	mu.Lock()
	status = 200
	mu.Unlock()

	// the tool: no service = an error; with one, cached, 3 per answer
	srv, _, _ := newTestServer(t)
	run := &asstRun{}
	rctx := context.WithValue(ctx, asstRunKey{}, run)
	tool, _ := asstToolByName("flight_status")
	if _, err := tool.Run(rctx, srv, "ana", json.RawMessage(`{"flight":"KL1395"}`)); err == nil {
		t.Error("flight_status ran with no service")
	}
	if err := srv.assistant.editOwn("ana", func(o *asstOwn) { o.FlightStatus = "aerodatabox" }); err != nil {
		t.Fatal(err)
	}
	srv.assistant.setOwnStatusKey("ana", "K1")
	if !srv.assistant.hasStatus("ana") {
		t.Fatal("no status service")
	}
	for _, bad := range []string{`{"flight":"hello"}`, `{"flight":"KL1395","date":"tomorrow"}`} {
		if _, err := tool.Run(rctx, srv, "ana", json.RawMessage(bad)); err == nil {
			t.Errorf("flight_status(%s) accepted", bad)
		}
	}
	mu.Lock()
	paths = nil
	mu.Unlock()
	for i := 0; i < 3; i++ {
		if _, err := tool.Run(rctx, srv, "ana", json.RawMessage(`{"flight":"kl 1395","date":"2027-05-01"}`)); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := tool.Run(rctx, srv, "ana", json.RawMessage(`{"flight":"KL1395","date":"2027-05-01"}`)); err == nil {
		t.Error("a 4th question in one answer was allowed")
	}
	mu.Lock()
	n := len(paths)
	mu.Unlock()
	if n != 1 {
		t.Errorf("the same flight asked %d times (cache)", n)
	}

	// a stage's flight number, only on flight stages and in capitals
	for st, want := range map[asstTripStage]string{
		{Transport: "flight", Notes: "Vuelo TP 1015, localizador ABC123"}: "TP1015",
		{Transport: "flight", Notes: "IB3170 a las 10"}:                   "IB3170",
		{Transport: "train", Notes: "AV 1234"}:                            "",
		{Transport: "flight", Notes: "hotel en la playa"}:                 "",
	} {
		if got := asstStageFlight(st); got != want {
			t.Errorf("asstStageFlight(%q) = %q, want %q", st.Notes, got, want)
		}
	}
	tr := asstTrip{StartDate: "2027-05-01", Stages: []asstTripStage{
		{Location: "Amsterdam", StartDate: "2027-05-01", Transport: "flight", Notes: "KL 1395"},
		{Location: "Madrid", StartDate: "2027-05-02", Transport: "flight", Notes: "IB 1"}}}
	if got := srv.assistant.noticeFlights(ctx, "ana", tr, "2027-05-01", -1); len(got) != 1 || got[0]["flight"] != "KL1395" {
		t.Errorf("noticeFlights = %+v", got)
	}
}
