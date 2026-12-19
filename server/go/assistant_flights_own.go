package main

// "Own address…": any other flight service, free or paid, through a small
// service of the user's own that speaks Nayive's flight format
// (assistant_flights.go). The address is theirs, so it is called like a web
// page: public Internet only (bmControl on every dial), no proxy, no
// redirect, a time and size limit.
//
// The format (⚙ › Flights links here; the offer's fields are asstFlightOffer,
// asstFlightLeg and asstFlightSeg in assistant_flights.go):
//
//	GET  <address>   Authorization: Bearer <key>
//	     → 200 {"nayive_flights": 1, "name": "My service"}          (⚙'s Test)
//	POST <address>   Authorization: Bearer <key>, a JSON asstFlightQuery:
//	     {"from":"MAD","to":"LIS","depart":"2027-05-14","return":"2027-05-17",
//	      "adults":1,"cabin":"economy","max_stops":-1,"currency":"EUR"}
//	     → 200 {"offers":[asstFlightOffer...], "link":"https://…", "note":"…"}
//	401/403 = the key is refused; 429 = no more searches now.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"time"
)

const asstFlightOwn = "own"

// asstFlightOwnHTTP calls the user's own address: never a private or local
// one, never a redirect (the key must not follow one).
var asstFlightOwnHTTP = &http.Client{
	Timeout: asstFlightTimeout,
	Transport: &http.Transport{
		Proxy:                 nil,
		DialContext:           (&net.Dialer{Timeout: 10 * time.Second, Control: bmControl}).DialContext,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: asstFlightTimeout,
		MaxIdleConns:          4,
		IdleConnTimeout:       30 * time.Second,
	},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

type asstOwnFlightService struct{}

func init() { asstFlightServices[asstFlightOwn] = asstOwnFlightService{} }

func (asstOwnFlightService) Title() string { return "own flight service" }

// asstFlightAddr checks an address the user gives for their own service:
// https, a host, no user or password in it. "" when it is not one.
func asstFlightAddr(raw string) string {
	u, err := bmParseURL(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || len(u.String()) > 500 {
		return ""
	}
	return u.String()
}

func (asstOwnFlightService) Search(ctx context.Context, key, addr string, q asstFlightQuery) (asstFlightResult, error) {
	body, _ := json.Marshal(q)
	var got struct {
		Offers []asstFlightOffer `json:"offers"`
		Link   string            `json:"link"`
		Note   string            `json:"note"`
	}
	if err := asstOwnFlightDo(ctx, key, http.MethodPost, addr, body, &got); err != nil {
		return asstFlightResult{}, err
	}
	res := asstFlightResult{Offers: []asstFlightOffer{}, Note: ellipsisAt(got.Note, 500)}
	if asstURLKey(got.Link) != "" {
		res.Link = got.Link
	}
	for _, o := range got.Offers {
		if o.Price > 0 && len(o.Legs) > 0 && len(res.Offers) < 50 {
			res.Offers = append(res.Offers, asstTrimOffer(o))
		}
	}
	return res, nil
}

func (asstOwnFlightService) Test(ctx context.Context, key, addr string) (string, error) {
	var got struct {
		Version int    `json:"nayive_flights"`
		Name    string `json:"name"`
	}
	if err := asstOwnFlightDo(ctx, key, http.MethodGet, addr, nil, &got); err != nil {
		return "", err
	}
	if got.Version != 1 {
		return "", errors.New("it did not answer in Nayive's flight format")
	}
	if got.Name = strings.TrimSpace(got.Name); got.Name != "" {
		return ellipsisAt(got.Name, 80), nil
	}
	return "the address works", nil
}

func asstOwnFlightDo(ctx context.Context, key, method, addr string, body []byte, dst any) error {
	if asstFlightAddr(addr) == "" && !bmAllowLocal { // tests use a local http server
		return errors.New("the address must be https://…")
	}
	req, err := http.NewRequestWithContext(ctx, method, addr, bytes.NewReader(body))
	if err != nil {
		return errors.New("the flight service cannot be asked")
	}
	req.Header.Set("Authorization", "Bearer "+key)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("User-Agent", bmUserAgent)
	resp, err := asstFlightOwnHTTP.Do(req)
	if err != nil {
		if errors.Is(err, errBmRefused) {
			return errors.New("that address is not on the public Internet")
		}
		if ctx.Err() != nil {
			return errors.New("the flight service did not answer in time")
		}
		return errors.New("the flight service cannot be reached")
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return errAsstFlightKey
	case resp.StatusCode == http.StatusTooManyRequests:
		return errAsstFlightLimit
	case resp.StatusCode >= 300 && resp.StatusCode < 400:
		return errors.New("the flight service answered with a redirect: give its final address")
	case resp.StatusCode != http.StatusOK:
		return fmt.Errorf("the flight service failed (HTTP %d)", resp.StatusCode)
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, asstFlightBody)).Decode(dst); err != nil {
		return errors.New("it did not answer in Nayive's flight format")
	}
	return nil
}

// asstTrimOffer keeps an offer from someone else's service to a sane size:
// short texts, 2 legs, 8 flights a leg, an http(s) booking link or none.
func asstTrimOffer(o asstFlightOffer) asstFlightOffer {
	short := func(s string) string { return ellipsisAt(s, 100) }
	if asstURLKey(o.BookingURL) == "" || len(o.BookingURL) > 500 {
		o.BookingURL = ""
	}
	o.Currency, o.Baggage = short(o.Currency), short(o.Baggage)
	if len(o.Airlines) > 4 {
		o.Airlines = o.Airlines[:4]
	}
	for i := range o.Airlines {
		o.Airlines[i] = short(o.Airlines[i])
	}
	if len(o.Legs) > 2 {
		o.Legs = o.Legs[:2]
	}
	for i := range o.Legs {
		if len(o.Legs[i].Segments) > 8 {
			o.Legs[i].Segments = o.Legs[i].Segments[:8]
		}
		for j := range o.Legs[i].Segments {
			s := &o.Legs[i].Segments[j]
			s.Flight, s.Airline, s.OperatedBy, s.From, s.To = short(s.Flight), short(s.Airline), short(s.OperatedBy), short(s.From), short(s.To)
			s.Depart, s.Arrive, s.Aircraft = short(s.Depart), short(s.Arrive), short(s.Aircraft)
		}
	}
	return o
}
