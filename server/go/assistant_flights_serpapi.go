package main

// SerpApi's Google Flights engine as a flight service (assistant_flights.go).
// https://serpapi.com/google-flights-api - search only.
//
// SerpApi takes the key only in the address, so no error here ever carries
// the Go error of a request (it prints the address, key included).
//
// Every search here is ONE WAY (his decision, 2026-12-19): asked for a round
// trip, it searches the outbound day only, with one-way prices, and tells the
// model that the return is another search (from and to swapped), one more
// search. So a price always means one thing.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// Where SerpApi answers; variables so a test can point them at a fake.
var (
	asstSerpURL        = "https://serpapi.com/search"
	asstSerpAccountURL = "https://serpapi.com/account.json"
)

type asstSerpService struct{}

func init() { asstFlightServices["serpapi"] = asstSerpService{} }

func (asstSerpService) Title() string { return "Google Flights (SerpApi)" }

func (asstSerpService) Search(ctx context.Context, key, _ string, q asstFlightQuery) (asstFlightResult, error) {
	v := url.Values{}
	v.Set("engine", "google_flights")
	v.Set("departure_id", q.From)
	v.Set("arrival_id", q.To)
	v.Set("outbound_date", q.Depart)
	v.Set("type", "2") // one way: the return is another search
	v.Set("adults", strconv.Itoa(q.Adults))
	v.Set("travel_class", map[string]string{"economy": "1", "premium": "2", "business": "3", "first": "4"}[q.Cabin])
	if q.MaxStops >= 0 {
		v.Set("stops", strconv.Itoa(q.MaxStops+1)) // 1 nonstop, 2 one stop or fewer, 3 two or fewer
	}
	v.Set("currency", q.Currency)
	v.Set("hl", "en")
	v.Set("api_key", key)
	var got struct {
		Error          string           `json:"error"`
		Best           []asstSerpFlight `json:"best_flights"`
		Other          []asstSerpFlight `json:"other_flights"`
		SearchMetadata struct {
			URL string `json:"google_flights_url"`
		} `json:"search_metadata"`
	}
	if err := asstSerpGet(ctx, asstSerpURL+"?"+v.Encode(), &got); err != nil {
		return asstFlightResult{}, err
	}
	res := asstFlightResult{Offers: []asstFlightOffer{}, LinkTitle: fmt.Sprintf("Google Flights · %s → %s, %s", q.From, q.To, q.Depart)}
	if q.Return != "" {
		res.Note = "One-way flights for the outbound day only, with one-way prices. The return is another search: when the " +
			"user wants it, call flights_search again with from and to swapped, depart = " + q.Return + " and no return " +
			"(it costs one more search)."
	}
	oneWay := q
	oneWay.Return = ""
	res.Link = asstGoogleFlightsLink(oneWay)
	if u := got.SearchMetadata.URL; strings.HasPrefix(u, "https://www.google.com/travel/flights") {
		res.Link = u
	}
	for _, f := range append(got.Best, got.Other...) {
		if o, ok := f.offer(q.Currency); ok {
			res.Offers = append(res.Offers, o)
		}
	}
	return res, nil
}

func (asstSerpService) Test(ctx context.Context, key, _ string) (string, error) {
	var got struct {
		Error     string `json:"error"`
		Left      *int   `json:"total_searches_left"`
		PlanLeft  *int   `json:"plan_searches_left"`
		PlanName  string `json:"plan_name"`
		MonthUsed *int   `json:"this_month_usage"`
	}
	if err := asstSerpGet(ctx, asstSerpAccountURL+"?api_key="+url.QueryEscape(key), &got); err != nil {
		return "", err
	}
	left := got.Left
	if left == nil {
		left = got.PlanLeft
	}
	if left != nil {
		return fmt.Sprintf("%d searches left", *left), nil
	}
	return "the key works", nil
}

// asstSerpFlight is one element of best_flights / other_flights.
type asstSerpFlight struct {
	Flights []struct {
		From struct {
			ID   string `json:"id"`
			Time string `json:"time"` // "2027-05-14 07:15", local
		} `json:"departure_airport"`
		To struct {
			ID   string `json:"id"`
			Time string `json:"time"`
		} `json:"arrival_airport"`
		Duration int    `json:"duration"` // minutes
		Airplane string `json:"airplane"`
		Airline  string `json:"airline"`
		Number   string `json:"flight_number"`
	} `json:"flights"`
	TotalDuration int      `json:"total_duration"`
	Price         float64  `json:"price"`
	Extensions    []string `json:"extensions"`
}

func (f asstSerpFlight) offer(currency string) (asstFlightOffer, bool) {
	if len(f.Flights) == 0 || f.Price <= 0 {
		return asstFlightOffer{}, false
	}
	leg := asstFlightLeg{Minutes: f.TotalDuration, Stops: len(f.Flights) - 1}
	o := asstFlightOffer{Price: f.Price, Currency: currency}
	seen := map[string]bool{}
	for _, s := range f.Flights {
		leg.Segments = append(leg.Segments, asstFlightSeg{Flight: s.Number, Airline: s.Airline, From: s.From.ID, To: s.To.ID,
			Depart: s.From.Time, Arrive: s.To.Time, Minutes: s.Duration, Aircraft: s.Airplane})
		if s.Airline != "" && !seen[s.Airline] {
			seen[s.Airline] = true
			o.Airlines = append(o.Airlines, s.Airline)
		}
	}
	o.Legs = []asstFlightLeg{leg}
	return o, true
}

// asstGoogleFlightsLink is a Google Flights page for the search, for the user.
func asstGoogleFlightsLink(q asstFlightQuery) string {
	words := "Flights from " + q.From + " to " + q.To + " on " + q.Depart
	if q.Return != "" {
		words += " through " + q.Return
	} else {
		words += " one way"
	}
	return "https://www.google.com/travel/flights?q=" + url.QueryEscape(words) + "&curr=" + url.QueryEscape(q.Currency)
}

// asstSerpGet GETs one SerpApi address (key inside) into dst. Its errors
// never hold the address.
func asstSerpGet(ctx context.Context, addr string, dst any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, addr, nil)
	if err != nil {
		return errors.New("the flight service cannot be asked")
	}
	req.Header.Set("Accept", "application/json")
	resp, err := asstHTTP.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return errors.New("the flight service did not answer in time")
		}
		return errors.New("the flight service cannot be reached")
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, asstFlightBody))
	var e struct {
		Error string `json:"error"`
	}
	json.Unmarshal(body, &e)
	switch {
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return errAsstFlightKey
	case resp.StatusCode == http.StatusTooManyRequests:
		return errAsstFlightLimit
	case resp.StatusCode != http.StatusOK:
		if e.Error != "" {
			return errors.New("the flight service said: " + ellipsisAt(e.Error, 200))
		}
		return fmt.Errorf("the flight service failed (HTTP %d)", resp.StatusCode)
	}
	if e.Error != "" {
		low := strings.ToLower(e.Error)
		switch {
		case strings.Contains(low, "hasn't returned any results"), strings.Contains(low, "no results"):
			// no flight: an empty answer, not a failure
		case strings.Contains(low, "api key"):
			return errAsstFlightKey
		case strings.Contains(low, "run out of searches"), strings.Contains(low, "searches per"):
			return errAsstFlightLimit
		default:
			return errors.New("the flight service said: " + ellipsisAt(e.Error, 200))
		}
	}
	if err := json.Unmarshal(body, dst); err != nil {
		return errors.New("the flight service answered something unreadable")
	}
	return nil
}
