package main

// Duffel as a flight service (assistant_flights.go): the airlines' own offers.
// https://duffel.com/docs/api/offer-requests - search only: no order, no
// payment, no hold is ever created here.
//
// Duffel answers in its own currency (the query's is not asked for), its
// offers expire in about 30 minutes, and it gives no page for the user: the
// result says so. Go's client asks for gzip and unpacks it by itself (the
// answers can be large).

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
)

// Where Duffel answers; a variable so a test can point it at a fake.
var asstDuffelURL = "https://api.duffel.com"

type asstDuffelService struct{}

func init() { asstFlightServices["duffel"] = asstDuffelService{} }

func (asstDuffelService) Title() string { return "Duffel" }

func (asstDuffelService) Search(ctx context.Context, key, _ string, q asstFlightQuery) (asstFlightResult, error) {
	slices := []map[string]string{{"origin": q.From, "destination": q.To, "departure_date": q.Depart}}
	if q.Return != "" {
		slices = append(slices, map[string]string{"origin": q.To, "destination": q.From, "departure_date": q.Return})
	}
	pax := make([]map[string]string, q.Adults)
	for i := range pax {
		pax[i] = map[string]string{"type": "adult"}
	}
	stops := q.MaxStops
	if stops < 0 {
		stops = 2
	}
	cabin := q.Cabin
	if cabin == "premium" {
		cabin = "premium_economy"
	}
	body, _ := json.Marshal(map[string]any{"data": map[string]any{"slices": slices, "passengers": pax,
		"cabin_class": cabin, "max_connections": stops}})
	var got struct {
		Data struct {
			Offers []asstDuffelOffer `json:"offers"`
		} `json:"data"`
	}
	if err := asstDuffelDo(ctx, key, http.MethodPost, "/air/offer_requests?return_offers=true&supplier_timeout=20000", body, &got); err != nil {
		return asstFlightResult{}, err
	}
	res := asstFlightResult{Offers: []asstFlightOffer{},
		Note: "Prices are in the currency Duffel gives. Duffel offers expire in about 30 minutes and Duffel gives no page " +
			"to book: tell the user to book on the airline's own site."}
	for _, d := range got.Data.Offers {
		if o, ok := d.offer(); ok {
			res.Offers = append(res.Offers, o)
		}
	}
	return res, nil
}

func (asstDuffelService) Test(ctx context.Context, key, _ string) (string, error) {
	var got struct {
		Data []json.RawMessage `json:"data"`
	}
	if err := asstDuffelDo(ctx, key, http.MethodGet, "/air/airlines?limit=1", nil, &got); err != nil {
		return "", err
	}
	if strings.HasPrefix(key, "duffel_test_") {
		return "the key works (a TEST key: made-up flights only)", nil
	}
	return "the key works", nil
}

type asstDuffelPlace struct {
	IATA string `json:"iata_code"`
}
type asstDuffelAirline struct {
	Name string `json:"name"`
	IATA string `json:"iata_code"`
}

// asstDuffelOffer is the part of one Duffel offer read here.
type asstDuffelOffer struct {
	Total    string            `json:"total_amount"`
	Currency string            `json:"total_currency"`
	Owner    asstDuffelAirline `json:"owner"`
	Slices   []struct {
		Duration string `json:"duration"` // ISO 8601, "PT1H20M"
		Segments []struct {
			Origin      asstDuffelPlace   `json:"origin"`
			Destination asstDuffelPlace   `json:"destination"`
			DepartingAt string            `json:"departing_at"` // local, "2027-05-14T07:15:00"
			ArrivingAt  string            `json:"arriving_at"`
			Duration    string            `json:"duration"`
			Marketing   asstDuffelAirline `json:"marketing_carrier"`
			Number      string            `json:"marketing_carrier_flight_number"`
			Operating   asstDuffelAirline `json:"operating_carrier"`
			Aircraft    *struct {
				Name string `json:"name"`
			} `json:"aircraft"`
			Passengers []struct {
				Baggages []struct {
					Type     string `json:"type"` // "checked" | "carry_on"
					Quantity int    `json:"quantity"`
				} `json:"baggages"`
			} `json:"passengers"`
		} `json:"segments"`
	} `json:"slices"`
}

func (d asstDuffelOffer) offer() (asstFlightOffer, bool) {
	price, err := strconv.ParseFloat(d.Total, 64)
	if err != nil || price <= 0 || len(d.Slices) == 0 {
		return asstFlightOffer{}, false
	}
	o := asstFlightOffer{Price: price, Currency: d.Currency}
	seen := map[string]bool{}
	addAirline := func(name string) {
		if name != "" && !seen[name] {
			seen[name] = true
			o.Airlines = append(o.Airlines, name)
		}
	}
	addAirline(d.Owner.Name)
	checked, bagKnown := 0, false
	for _, sl := range d.Slices {
		leg := asstFlightLeg{Minutes: asstMinutesISO(sl.Duration), Stops: max(len(sl.Segments)-1, 0)}
		for _, s := range sl.Segments {
			seg := asstFlightSeg{Flight: strings.TrimSpace(s.Marketing.IATA + " " + s.Number), Airline: s.Marketing.Name,
				From: s.Origin.IATA, To: s.Destination.IATA, Depart: asstDuffelTime(s.DepartingAt),
				Arrive: asstDuffelTime(s.ArrivingAt), Minutes: asstMinutesISO(s.Duration)}
			if s.Operating.Name != "" && s.Operating.Name != s.Marketing.Name {
				seg.OperatedBy = s.Operating.Name // Duffel asks to show who flies it
			}
			if s.Aircraft != nil {
				seg.Aircraft = s.Aircraft.Name
			}
			addAirline(s.Marketing.Name)
			if len(s.Passengers) > 0 && !bagKnown {
				bagKnown = true
				for _, b := range s.Passengers[0].Baggages {
					if b.Type == "checked" {
						checked += b.Quantity
					}
				}
			}
			leg.Segments = append(leg.Segments, seg)
		}
		o.Legs = append(o.Legs, leg)
	}
	switch {
	case !bagKnown:
	case checked == 0:
		o.Baggage = "no checked bag"
	case checked == 1:
		o.Baggage = "1 checked bag"
	default:
		o.Baggage = fmt.Sprintf("%d checked bags", checked)
	}
	return o, true
}

// asstDuffelTime: "2027-05-14T07:15:00" → "2027-05-14 07:15".
func asstDuffelTime(t string) string {
	t = strings.Replace(t, "T", " ", 1)
	if len(t) > 16 {
		t = t[:16]
	}
	return t
}

// asstDuffelDo asks Duffel once into dst. The key goes in a header.
func asstDuffelDo(ctx context.Context, key, method, path string, body []byte, dst any) error {
	var rd *bytes.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	} else {
		rd = bytes.NewReader(nil)
	}
	req, err := http.NewRequestWithContext(ctx, method, asstDuffelURL+path, rd)
	if err != nil {
		return errors.New("the flight service cannot be asked")
	}
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Duffel-Version", "v2")
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := asstHTTP.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return errors.New("the flight service did not answer in time")
		}
		return errors.New("the flight service cannot be reached")
	}
	defer resp.Body.Close()
	dec := json.NewDecoder(io.LimitReader(resp.Body, asstFlightBody))
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		var e struct {
			Errors []struct{ Code, Title, Message string } `json:"errors"`
		}
		dec.Decode(&e)
		switch resp.StatusCode {
		case http.StatusUnauthorized, http.StatusForbidden:
			return errAsstFlightKey
		case http.StatusTooManyRequests:
			return errAsstFlightLimit
		}
		if len(e.Errors) > 0 && e.Errors[0].Message != "" {
			return errors.New("the flight service said: " + ellipsisAt(e.Errors[0].Message, 200))
		}
		return fmt.Errorf("the flight service failed (HTTP %d)", resp.StatusCode)
	}
	if err := dec.Decode(dst); err != nil {
		return errors.New("the flight service answered something unreadable (or too much)")
	}
	return nil
}
