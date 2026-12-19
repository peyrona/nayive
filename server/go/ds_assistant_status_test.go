package main

// Data-safety seal: assistant_store.go, the user's own flight-STATUS service
// (assistant_status.go): the key file is 0600, apart from the other keys, and
// an empty key removes it; saving the service keeps every other own setting.

import (
	"os"
	"testing"
)

func TestDS_Assistant_OwnStatusKept(t *testing.T) {
	srv, _, _ := newTestServer(t)
	a := srv.assistant
	file := a.ownStatusKeyFile("ana")
	if file == "" {
		t.Fatal("no place for the status key")
	}
	if err := a.setOwnFlightsKey("ana", "serp-1"); err != nil {
		t.Fatal(err)
	}
	if err := a.setOwnStatusKey("ana", "adb-1"); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(file); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("status key file: %v %v", info, err)
	}
	if a.ownStatusKey("ana") != "adb-1" || a.ownFlightsKey("ana") != "serp-1" {
		t.Fatal("the status and flights keys must not mix")
	}
	if err := a.setOwnStatusKey("ana", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatalf("an empty key must remove the file: %v", err)
	}
	if a.ownFlightsKey("ana") != "serp-1" {
		t.Fatal("removing the status key removed the flights key")
	}

	if err := a.editOwn("ana", func(o *asstOwn) { o.On, o.Model, o.Flights, o.Bookings = true, "m1", "duffel", true }); err != nil {
		t.Fatal(err)
	}
	if err := a.editOwn("ana", func(o *asstOwn) { o.FlightStatus = "aeroapi" }); err != nil {
		t.Fatal(err)
	}
	o, _ := a.readOwn("ana")
	if !o.On || o.Model != "m1" || o.Flights != "duffel" || !o.Bookings || o.FlightStatus != "aeroapi" {
		t.Fatalf("own settings = %+v", o)
	}
}
