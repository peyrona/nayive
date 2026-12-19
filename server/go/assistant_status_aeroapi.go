package main

// FlightAware AeroAPI v4 as a flight-status service (assistant_status.go).
// https://www.flightaware.com/commercial/aeroapi/ (OpenAPI 4.17.1, read
// 2026-12-19):
//
//	GET /flights/{ident}?ident_type=designator&start=<day>&end=<day+1>
//	    header x-apikey; the window reaches 10 days back and 2 days ahead
//	GET /airports/{code}   the ⚙ Test
//
// Times are UTC ISO; they are shown on the clock of each airport (its
// "timezone"). departure_delay / arrival_delay are SECONDS. "cancelled"
// means, as FlightAware warns, that the flight is no longer tracked: said so
// in the status word. Paid per result set (personal use has a monthly credit).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"time"
)

var asstAeroAPIURL = "https://aeroapi.flightaware.com/aeroapi"

type asstAeroAPIService struct{}

func init() { asstStatusServices["aeroapi"] = asstAeroAPIService{} }

func (asstAeroAPIService) Title() string { return "FlightAware AeroAPI" }

func (asstAeroAPIService) Status(ctx context.Context, key, flight, day string) ([]asstFlightStatus, error) {
	d, err := time.Parse("2006-01-02", day)
	if err != nil {
		return nil, errors.New("date must be YYYY-MM-DD")
	}
	now := time.Now().UTC()
	if d.After(now.AddDate(0, 0, 2)) || d.Before(now.AddDate(0, 0, -10)) {
		return nil, errors.New("FlightAware answers only for flights from 10 days ago to 2 days ahead: ask again nearer the day")
	}
	// the local day may begin up to 14 h before or after UTC's: a wider window, then the local day picked;
	// both ends kept inside what AeroAPI answers (start and end: at most 10 days back, 2 days ahead)
	start, end := d.Add(-14*time.Hour), d.Add(38*time.Hour)
	if lo := now.AddDate(0, 0, -10).Add(time.Hour); start.Before(lo) {
		start = lo
	}
	if hi := now.AddDate(0, 0, 2).Add(-time.Hour); end.After(hi) {
		end = hi
	}
	if !end.After(start) {
		return nil, errors.New("FlightAware answers only for flights from 10 days ago to 2 days ahead: ask again nearer the day")
	}
	q := url.Values{"ident_type": {"designator"}, "start": {start.Format(time.RFC3339)}, "end": {end.Format(time.RFC3339)}}
	var got struct {
		Flights []asstAeroFlight `json:"flights"`
	}
	if err := asstAeroDo(ctx, key, "/flights/"+url.PathEscape(flight)+"?"+q.Encode(), &got); err != nil {
		return nil, err
	}
	out := []asstFlightStatus{}
	for _, f := range got.Flights {
		st := f.status()
		if len(st.Departure.Scheduled) >= 10 && st.Departure.Scheduled[:10] != day {
			continue
		}
		out = append(out, st)
	}
	return out, nil
}

func (asstAeroAPIService) Test(ctx context.Context, key string) (string, error) {
	var got map[string]any
	if err := asstAeroDo(ctx, key, "/airports/LEMD", &got); err != nil {
		return "", err
	}
	return "the key works", nil
}

func asstAeroDo(ctx context.Context, key, path string, dst any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, asstAeroAPIURL+path, nil)
	if err != nil {
		return errors.New("the flight-status service cannot be asked")
	}
	req.Header.Set("x-apikey", key)
	req.Header.Set("Accept", "application/json")
	resp, err := asstHTTP.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return errors.New("the flight-status service did not answer in time")
		}
		return errors.New("the flight-status service cannot be reached")
	}
	defer resp.Body.Close()
	dec := json.NewDecoder(io.LimitReader(resp.Body, asstFlightBody))
	if resp.StatusCode != http.StatusOK {
		var e struct{ Title, Reason, Detail string }
		dec.Decode(&e)
		switch resp.StatusCode {
		case http.StatusUnauthorized, http.StatusForbidden:
			return errAsstStatusKey
		case http.StatusTooManyRequests:
			return errAsstStatusLimit
		}
		if msg := e.Detail + e.Reason; msg != "" {
			return errors.New("the flight-status service said: " + ellipsisAt(msg, 200))
		}
		return fmt.Errorf("the flight-status service failed (HTTP %d)", resp.StatusCode)
	}
	if err := dec.Decode(dst); err != nil {
		return errors.New("the flight-status service answered something unreadable (or too much)")
	}
	return nil
}

type asstAeroPlace struct {
	IATA     string `json:"code_iata"`
	Code     string `json:"code"`
	Name     string `json:"name"`
	Timezone string `json:"timezone"`
}

type asstAeroFlight struct {
	IdentIATA    string        `json:"ident_iata"`
	Ident        string        `json:"ident"`
	Operator     string        `json:"operator_iata"`
	AircraftType string        `json:"aircraft_type"`
	Origin       asstAeroPlace `json:"origin"`
	Destination  asstAeroPlace `json:"destination"`
	GateOrigin   string        `json:"gate_origin"`
	GateDest     string        `json:"gate_destination"`
	TermOrigin   string        `json:"terminal_origin"`
	TermDest     string        `json:"terminal_destination"`
	BaggageClaim string        `json:"baggage_claim"`
	SchedOut     string        `json:"scheduled_out"`
	EstOut       string        `json:"estimated_out"`
	ActOut       string        `json:"actual_out"`
	SchedIn      string        `json:"scheduled_in"`
	EstIn        string        `json:"estimated_in"`
	ActIn        string        `json:"actual_in"`
	DepDelay     *int          `json:"departure_delay"` // seconds
	ArrDelay     *int          `json:"arrival_delay"`
	Cancelled    bool          `json:"cancelled"`
	Diverted     bool          `json:"diverted"`
	Status       string        `json:"status"`
}

// asstAeroLocal is a UTC ISO time on the airport's clock, "YYYY-MM-DD HH:MM".
func asstAeroLocal(iso, zone string) string {
	t, err := time.Parse(time.RFC3339, iso)
	if err != nil {
		return ""
	}
	if loc := Location(&zone); loc != nil {
		t = t.In(loc)
	}
	return t.Format("2006-01-02 15:04")
}

func asstAeroMin(sec *int) *int {
	if sec == nil {
		return nil
	}
	m := *sec / 60
	return &m
}

func (f asstAeroFlight) status() asstFlightStatus {
	place := func(p asstAeroPlace) string {
		if p.IATA != "" {
			return p.IATA
		}
		return p.Code
	}
	flight := f.IdentIATA
	if flight == "" {
		flight = f.Ident
	}
	word := f.Status
	if f.Cancelled {
		word += " (FlightAware: cancelled or no longer tracked)"
	}
	return asstFlightStatus{Flight: flight, Airline: f.Operator, Status: word, Cancelled: f.Cancelled, Diverted: f.Diverted,
		Aircraft: f.AircraftType,
		Departure: asstStatusEnd{Airport: place(f.Origin), Name: f.Origin.Name, Terminal: f.TermOrigin, Gate: f.GateOrigin,
			Scheduled: asstAeroLocal(f.SchedOut, f.Origin.Timezone), Estimated: asstAeroLocal(f.EstOut, f.Origin.Timezone),
			Actual: asstAeroLocal(f.ActOut, f.Origin.Timezone), DelayMin: asstAeroMin(f.DepDelay)},
		Arrival: asstStatusEnd{Airport: place(f.Destination), Name: f.Destination.Name, Terminal: f.TermDest, Gate: f.GateDest,
			Belt: f.BaggageClaim, Scheduled: asstAeroLocal(f.SchedIn, f.Destination.Timezone),
			Estimated: asstAeroLocal(f.EstIn, f.Destination.Timezone), Actual: asstAeroLocal(f.ActIn, f.Destination.Timezone),
			DelayMin: asstAeroMin(f.ArrDelay)}}
}
