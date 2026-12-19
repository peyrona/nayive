package main

// AeroDataBox as a flight-status service (assistant_status.go), reached two
// ways, each with its own key: RapidAPI and API.Market. The same API behind
// both (doc.aerodatabox.com, openapi-rapidapi-v1.json / -apimarket-v1.json,
// read 2026-12-19):
//
//	GET /flights/Number/{flight}/{dateLocal}?dateLocalRole=Departure
//	    "Flight Status (single day)", TIER 2; 200: a JSON array of flights; 204: none found
//	GET /airports/Iata/{code}                  TIER 1: the ⚙ Test (1 unit)
//
// Times come as {"utc", "local"} ("2026-12-20 09:00+01:00"); there is no
// delay field: it is worked out here from revised (or runway) minus scheduled.
// Live times and gates only at the airports AeroDataBox follows live;
// elsewhere only the timetable.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Where each answers; variables so a test can point them at a fake.
var (
	asstADBRapidURL  = "https://aerodatabox.p.rapidapi.com"
	asstADBMarketURL = "https://prod.api.market/api/v1/aedbx/aerodatabox"
)

type asstADBService struct{ market bool }

func init() {
	asstStatusServices["aerodatabox"] = asstADBService{}
	asstStatusServices["aerodatabox_market"] = asstADBService{market: true}
}

func (s asstADBService) Title() string {
	if s.market {
		return "AeroDataBox (API.Market)"
	}
	return "AeroDataBox (RapidAPI)"
}

func (s asstADBService) Status(ctx context.Context, key, flight, day string) ([]asstFlightStatus, error) {
	var got []asstADBFlight
	if err := s.do(ctx, key, "/flights/Number/"+url.PathEscape(flight)+"/"+url.PathEscape(day)+"?dateLocalRole=Departure", &got); err != nil {
		return nil, err
	}
	out := []asstFlightStatus{}
	for _, f := range got {
		st := f.status()
		if len(st.Departure.Scheduled) >= 10 && st.Departure.Scheduled[:10] != day {
			continue // another day's (the service may add one)
		}
		out = append(out, st)
	}
	return out, nil
}

func (s asstADBService) Test(ctx context.Context, key string) (string, error) {
	var got struct {
		IATA string `json:"iata"`
	}
	if err := s.do(ctx, key, "/airports/Iata/MAD", &got); err != nil {
		return "", err
	}
	if got.IATA == "" {
		return "", errors.New("the flight-status service answered something unexpected")
	}
	return "the key works (this test used 1 unit)", nil
}

// do asks once into dst; 204 leaves dst as it is (nothing found).
func (s asstADBService) do(ctx context.Context, key, path string, dst any) error {
	base := asstADBRapidURL
	if s.market {
		base = asstADBMarketURL
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+path, nil)
	if err != nil {
		return errors.New("the flight-status service cannot be asked")
	}
	if s.market {
		req.Header.Set("x-api-market-key", key)
	} else {
		req.Header.Set("X-RapidAPI-Key", key)
		req.Header.Set("X-RapidAPI-Host", "aerodatabox.p.rapidapi.com")
	}
	req.Header.Set("Accept", "application/json")
	resp, err := asstHTTP.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return errors.New("the flight-status service did not answer in time")
		}
		return errors.New("the flight-status service cannot be reached")
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNoContent || resp.StatusCode == http.StatusNotFound {
		return nil
	}
	dec := json.NewDecoder(io.LimitReader(resp.Body, asstFlightBody))
	if resp.StatusCode != http.StatusOK {
		var e struct{ Message string }
		dec.Decode(&e)
		switch resp.StatusCode {
		case http.StatusUnauthorized, http.StatusForbidden:
			return errAsstStatusKey
		case http.StatusTooManyRequests:
			return errAsstStatusLimit
		}
		if e.Message != "" {
			return errors.New("the flight-status service said: " + ellipsisAt(e.Message, 200))
		}
		return fmt.Errorf("the flight-status service failed (HTTP %d)", resp.StatusCode)
	}
	if err := dec.Decode(dst); err != nil {
		return errors.New("the flight-status service answered something unreadable (or too much)")
	}
	return nil
}

type asstADBTime struct {
	UTC   string `json:"utc"`   // "2026-12-20 08:00Z"
	Local string `json:"local"` // "2026-12-20 09:00+01:00"
}

type asstADBEnd struct {
	Airport struct {
		IATA string `json:"iata"`
		Name string `json:"name"`
	} `json:"airport"`
	Scheduled *asstADBTime `json:"scheduledTime"`
	Revised   *asstADBTime `json:"revisedTime"`
	Runway    *asstADBTime `json:"runwayTime"`
	Terminal  string       `json:"terminal"`
	Gate      string       `json:"gate"`
	CheckIn   string       `json:"checkInDesk"`
	Belt      string       `json:"baggageBelt"`
}

type asstADBFlight struct {
	Number  string `json:"number"`
	Status  string `json:"status"`
	Airline struct {
		Name string `json:"name"`
	} `json:"airline"`
	Aircraft struct {
		Model string `json:"model"`
	} `json:"aircraft"`
	Departure asstADBEnd `json:"departure"`
	Arrival   asstADBEnd `json:"arrival"`
}

// asstADBLocal is a time's local clock, "YYYY-MM-DD HH:MM".
func asstADBLocal(t *asstADBTime) string {
	if t == nil || len(t.Local) < 16 {
		return ""
	}
	return t.Local[:16]
}

func asstADBUTC(t *asstADBTime) (time.Time, bool) {
	if t == nil {
		return time.Time{}, false
	}
	u, err := time.Parse("2006-01-02 15:04Z", strings.TrimSpace(t.UTC))
	return u, err == nil
}

func (e asstADBEnd) end(landedOrGone bool) asstStatusEnd {
	out := asstStatusEnd{Airport: e.Airport.IATA, Name: e.Airport.Name, Scheduled: asstADBLocal(e.Scheduled),
		Estimated: asstADBLocal(e.Revised), Terminal: e.Terminal, Gate: e.Gate, CheckIn: e.CheckIn, Belt: e.Belt}
	if landedOrGone {
		out.Actual = asstADBLocal(e.Runway)
	}
	sch, ok := asstADBUTC(e.Scheduled)
	if !ok {
		return out
	}
	for _, t := range []*asstADBTime{e.Revised, e.Runway} {
		if at, ok := asstADBUTC(t); ok {
			d := int(at.Sub(sch) / time.Minute)
			out.DelayMin = &d
			break
		}
	}
	return out
}

func (f asstADBFlight) status() asstFlightStatus {
	gone := f.Status == "Departed" || f.Status == "EnRoute" || f.Status == "Approaching" || f.Status == "Arrived"
	return asstFlightStatus{Flight: f.Number, Airline: f.Airline.Name, Status: f.Status,
		Cancelled: f.Status == "Canceled" || f.Status == "CanceledUncertain", Diverted: f.Status == "Diverted",
		Departure: f.Departure.end(gone), Arrival: f.Arrival.end(f.Status == "Arrived"), Aircraft: f.Aircraft.Model}
}
