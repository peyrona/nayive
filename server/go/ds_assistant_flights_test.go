package main

// Data-safety seal: assistant_store.go, the user's own flight service
// (assistant_flights.go): the key file is 0600 and an empty key removes it;
// saving the flight service keeps every other own setting; a settings file
// that cannot be read is never written over.

import (
	"bytes"
	"os"
	"testing"
)

func TestDS_Assistant_OwnFlightsKept(t *testing.T) {
	srv, _, _ := newTestServer(t)
	a := srv.assistant
	file := a.ownFlightsKeyFile("ana")
	if file == "" {
		t.Fatal("no place for the flights key")
	}
	if err := a.setOwnFlightsKey("ana", "serp-1"); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(file); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("flights key file: %v %v", info, err)
	}
	if a.ownFlightsKey("ana") != "serp-1" {
		t.Fatal("the flights key was not kept")
	}
	// the other keys stay apart
	if err := a.setOwnSearchKey("ana", "tv-1"); err != nil {
		t.Fatal(err)
	}
	if a.ownFlightsKey("ana") != "serp-1" || a.ownSearchKey("ana") != "tv-1" {
		t.Fatal("the flights and search keys must not mix")
	}
	if err := a.setOwnFlightsKey("ana", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatalf("an empty key must remove the file: %v", err)
	}
	if a.ownSearchKey("ana") != "tv-1" {
		t.Fatal("removing the flights key removed the search key")
	}

	// the flight service saved next to the other own settings: all stay
	if err := a.editOwn("ana", func(o *asstOwn) { o.On, o.Model, o.Search, o.ProposalDays = true, "m1", "tavily", 12 }); err != nil {
		t.Fatal(err)
	}
	if err := a.editOwn("ana", func(o *asstOwn) { o.Flights, o.FlightsURL = "own", "https://example.net/f" }); err != nil {
		t.Fatal(err)
	}
	o, _ := a.readOwn("ana")
	if !o.On || o.Model != "m1" || o.Search != "tavily" || o.ProposalDays != 12 || o.Flights != "own" || o.FlightsURL != "https://example.net/f" {
		t.Fatalf("own settings = %+v", o)
	}

	// a settings file that cannot be read is never written over
	settings, _ := a.ownFiles("ana")
	damaged := []byte(`{"on":true,"flights":"serp`) // cut short
	if err := os.WriteFile(settings, damaged, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := a.editOwn("ana", func(o *asstOwn) { o.Flights = "duffel" }); err == nil {
		t.Fatal("a save over a file that cannot be read must be refused")
	}
	if got, _ := os.ReadFile(settings); !bytes.Equal(got, damaged) {
		t.Fatalf("the damaged file was written over: %s", got)
	}
}
