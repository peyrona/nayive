package main

// =============================================================================
// assistant_secretary.go - the Assistant as a secretary (travel plan, phase 6):
// mail drafts and trip expenses.
// =============================================================================
//
// Like every proposal (assistant_propose.go), nothing here writes anything:
//
//   - propose_mail keeps a "mail.draft" proposal. "Show and apply" opens eMail
//     (email/?proposal=<id>), which puts it in its own editor; eMail saves the
//     draft its own way, and only the user sends it.
//   - propose_expense keeps a "trip.expense" proposal: expenses for one trip.
//     Trips (trips/?proposal=<id>, proposal.js) adds them to the trip's own
//     data/trips/<dir>/expenses.json, written in the browser by AyniStore
//     (trips/expenses.js). A receipt's photo reaches the model as text
//     (<photo-text>, the photo step of phase 5): no picture is read here.
//   - expenses_list only READS that file.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/mail"
	"os"
	"regexp"
	"sort"
	"strings"
)

const (
	asstPropMail    = "mail.draft"
	asstPropExpense = "trip.expense"

	asstMailTo    = 20      // addresses in To or Cc
	asstMailText  = 20000   // characters of a draft's text
	asstExpMax    = 1e9     // one expense's amount, at most
	asstExpFileMB = 2 << 20 // bytes of expenses.json read at most
)

// The kinds of an expense, as Trips shows them (trips/expenses.js).
var asstExpKinds = []string{"food", "lodging", "transport", "activities", "shopping", "other"}

var asstSecretaryTools = []asstTool{
	{Name: "propose_mail", Group: asstGrpBase, Desc: "Prepare an e-mail for the user to send (to a hotel, an agency, anyone): " +
		"eMail opens it in its editor as a draft; the user checks it, changes it if they want and sends it. You never send anything. " +
		"Write the text in the language the recipient reads.",
		Params: asstObj(map[string]any{
			"title":   asstStr("a short title for the card, in the user's language"),
			"to":      asstArr("the recipients' e-mail addresses", asstStr("one address, e.g. reservas@hotel.pt")),
			"cc":      asstArr("copy to (optional)", asstStr("one address")),
			"subject": asstStr("the subject"),
			"text":    asstStr("the message, plain text, with greeting and signature"),
			"account": asstStr("the user's mail account to send it from, as mail_search or mail_recent give it (optional)"),
		}, "subject", "text"), Run: toolProposeMail},
	{Name: "propose_expense", Group: asstGrpTrips, Desc: "Propose expenses for one of the user's trips (the trip's Expenses in Trips): " +
		"a receipt the camera read (<photo-text>), or one the user tells you. Amount and currency as paid (never converted). " +
		"The user applies it in Trips.",
		Params: asstObj(map[string]any{
			"title": asstStr("a short title for the card, in the user's language"),
			"trip":  asstStr("the trip's id, from trips_list"),
			"expenses": asstArr("the expenses", asstObj(map[string]any{
				"what":     asstStr("what was paid: the shop, restaurant or service, short"),
				"amount":   asstNum("the total paid, a number, e.g. 23.50"),
				"currency": asstStr("ISO code of the currency paid in, e.g. EUR, GBP, JPY"),
				"date":     asstStr("the day it was paid, YYYY-MM-DD"),
				"kind":     map[string]any{"type": "string", "enum": asstExpKinds, "description": "what sort of expense"},
				"note":     asstStr("anything worth keeping (optional)")}, "what", "amount", "currency", "date")),
		}, "trip", "expenses"), Run: toolProposeExpense},
	{Name: "expenses_list", Group: asstGrpTrips, Desc: "The expenses kept with one trip (Trips' Expenses): what, amount, currency, day, kind; " +
		"and the total per currency.",
		Params: asstObj(map[string]any{"trip": asstStr("the trip's id, from trips_list")}, "trip"), Run: toolExpensesList},
}

func init() { asstTools = append(asstTools, asstSecretaryTools...) }

// -----------------------------------------------------------------------------
// mail drafts
// -----------------------------------------------------------------------------

type asstPropMailData struct {
	To      []string `json:"to"`
	Cc      []string `json:"cc"`
	Subject string   `json:"subject"`
	Text    string   `json:"text"`
	Account string   `json:"account,omitempty"`
}

// asstMailAddrs are the plain addresses of list (a "Name <a@b>" gives a@b);
// an error names the first one that is not an address.
func asstMailAddrs(list []string, what string) ([]string, error) {
	out := []string{}
	if len(list) > asstMailTo {
		return nil, fmt.Errorf("at most %d addresses in %s", asstMailTo, what)
	}
	for _, s := range list {
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		a, err := mail.ParseAddress(s)
		if err != nil || strings.ContainsAny(a.Address, " ,;<>\"") || !strings.Contains(a.Address, "@") {
			return nil, fmt.Errorf("%s: %q is not an e-mail address", what, ellipsisAt(s, 80))
		}
		if !strings.Contains(strings.Join(out, "\n"), a.Address) {
			out = append(out, a.Address)
		}
	}
	return out, nil
}

func toolProposeMail(ctx context.Context, _ *Server, _ string, raw json.RawMessage) (any, error) {
	var a struct {
		Title, Subject, Text, Account string
		To, Cc                        []string
	}
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	d := asstPropMailData{Subject: asstPropLine(a.Subject, 300), Text: asstPropText(a.Text, asstMailText),
		Account: asstPropLine(a.Account, 200)}
	var err error
	if d.To, err = asstMailAddrs(a.To, "to"); err != nil {
		return nil, err
	}
	if d.Cc, err = asstMailAddrs(a.Cc, "cc"); err != nil {
		return nil, err
	}
	if d.Text == "" {
		return nil, errors.New("text is needed")
	}
	if d.Subject == "" {
		return nil, errors.New("subject is needed")
	}
	title := a.Title
	if strings.TrimSpace(title) == "" {
		title = d.Subject
	}
	return asstPropose(ctx, asstPropMail, title, d)
}

// -----------------------------------------------------------------------------
// expenses
// -----------------------------------------------------------------------------

// asstExpense is one expense as expenses.json keeps it (trips/expenses.js
// writes the file; keep the JSON names).
type asstExpense struct {
	ID       string  `json:"id"`
	What     string  `json:"what"`
	Amount   float64 `json:"amount"`
	Currency string  `json:"currency"`
	Date     string  `json:"date"`
	Kind     string  `json:"kind"`
	Note     string  `json:"note,omitempty"`
}

var asstExpCurrencyRe = regexp.MustCompile(`^[A-Z]{3}$`)

func toolProposeExpense(ctx context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct {
		Title, Trip string
		Expenses    []struct {
			What, Currency, Date, Kind, Note string
			Amount                           any
		}
	}
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	trip, ok := asstTripRef(s, user, a.Trip)
	if !ok {
		return nil, errors.New("no such trip: give its id from trips_list")
	}
	if len(a.Expenses) == 0 {
		return nil, errors.New("no expenses")
	}
	if len(a.Expenses) > asstPropItems {
		return nil, fmt.Errorf("at most %d expenses", asstPropItems)
	}
	list := []asstExpense{}
	for i, e := range a.Expenses {
		n := fmt.Sprintf("expense %d: ", i+1)
		x := asstExpense{ID: newAsstID(), What: asstPropLine(e.What, 200), Currency: strings.ToUpper(strings.TrimSpace(e.Currency)),
			Kind: "other", Note: asstPropText(e.Note, 1000)}
		if x.What == "" {
			return nil, errors.New(n + "what is needed")
		}
		amount, ok := asstAmount(e.Amount)
		if !ok {
			return nil, errors.New(n + "amount must be a number above 0, e.g. 23.50")
		}
		x.Amount = amount
		if !asstExpCurrencyRe.MatchString(x.Currency) {
			return nil, errors.New(n + "currency must be an ISO code, e.g. EUR")
		}
		var err error
		if x.Date, err = asstPropDate(e.Date, n+"date"); err != nil {
			return nil, err
		}
		if x.Date == "" {
			return nil, errors.New(n + "date is needed")
		}
		if k := strings.ToLower(strings.TrimSpace(e.Kind)); k != "" {
			for _, known := range asstExpKinds {
				if k == known {
					x.Kind = k
				}
			}
		}
		list = append(list, x)
	}
	title := a.Title
	if strings.TrimSpace(title) == "" {
		title = list[0].What
	}
	return asstPropose(ctx, asstPropExpense, title, map[string]any{"trip": trip, "expenses": list})
}

// asstAmount reads a model's amount: a number, or a string with one ("23,50",
// "1.234,50", "23.50 €"); rounded to cents. False: not a positive amount.
func asstAmount(v any) (float64, bool) {
	var f float64
	switch x := v.(type) {
	case float64:
		f = x
	case string:
		t := strings.Map(func(r rune) rune {
			if (r >= '0' && r <= '9') || r == '.' || r == ',' {
				return r
			}
			return -1
		}, x)
		// the last of . and , is the decimal mark when 1 or 2 digits follow it
		dot, comma := strings.LastIndex(t, "."), strings.LastIndex(t, ",")
		mark := max(dot, comma)
		if mark >= 0 && len(t)-mark-1 >= 1 && len(t)-mark-1 <= 2 {
			t = strings.NewReplacer(".", "", ",", "").Replace(t[:mark]) + "." + t[mark+1:]
		} else {
			t = strings.NewReplacer(".", "", ",", "").Replace(t)
		}
		if _, err := fmt.Sscanf(t, "%g", &f); err != nil {
			return 0, false
		}
	default:
		return 0, false
	}
	if math.IsNaN(f) || math.IsInf(f, 0) || f <= 0 || f > asstExpMax {
		return 0, false
	}
	return math.Round(f*100) / 100, true
}

func toolExpensesList(_ context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct{ Trip string }
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	if _, ok := asstTripRef(s, user, a.Trip); !ok {
		return nil, errors.New("no such trip: give its id from trips_list")
	}
	list := []asstExpense{}
	totals := map[string]float64{}
	file := s.ownerFile(user, []string{"data", "trips", strings.TrimSpace(a.Trip), "expenses.json"})
	var doc struct {
		Expenses []asstExpense `json:"expenses"`
	}
	if info, err := os.Stat(file); file != "" && err == nil && info.Size() <= asstExpFileMB && loadJSONFile(file, &doc) {
		for _, e := range doc.Expenses {
			if e.Amount <= 0 || !asstExpCurrencyRe.MatchString(e.Currency) {
				continue
			}
			e.ID = ""
			list = append(list, e)
			totals[e.Currency] = math.Round((totals[e.Currency]+e.Amount)*100) / 100
		}
	}
	sort.SliceStable(list, func(i, j int) bool { return list[i].Date < list[j].Date })
	out := map[string]any{"expenses": list, "totals": totals}
	if len(list) == 0 {
		out["note"] = "no expenses kept for this trip"
	}
	return out, nil
}
