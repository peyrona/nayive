package main

// Data-safety seal: assistant_store.go. The conversation is appended to,
// never lost: a file that cannot be read is never written over, and answers
// saved at the same time all stay.

import (
	"bytes"
	"errors"
	"os"
	"sync"
	"testing"
	"time"
)

func TestDS_Assistant_DamagedConvIsKept(t *testing.T) {
	srv, _, _ := newTestServer(t)
	a := srv.assistant
	now := time.Now()
	file := a.convFile("ana", now.Format("2006-01"))
	if file == "" {
		t.Fatal("no place for the conversation")
	}
	damaged := []byte(`{"messages":[{"id":"1","role":"user","text":"hola"`) // cut short
	os.WriteFile(file, damaged, 0o644)

	if err := a.appendMsg("ana", asstMsg{ID: "2", Role: "assistant", Text: "x", At: now.UnixMilli()}); err == nil {
		t.Fatal("an append over a file that cannot be read must be refused")
	}
	if got, _ := os.ReadFile(file); !bytes.Equal(got, damaged) {
		t.Fatalf("the damaged file was written over: %s", got)
	}
}

func TestDS_Assistant_ConcurrentAppendsAllStay(t *testing.T) {
	srv, _, _ := newTestServer(t)
	a := srv.assistant
	now := time.Now().UnixMilli()
	var wg sync.WaitGroup
	for i := range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := a.appendMsg("ana", asstMsg{ID: newAsstID(), Role: "user", Text: itoa(i), At: now}); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if got := a.readConv("ana", time.UnixMilli(now).Format("2006-01")); len(got) != 20 {
		t.Fatalf("%d messages kept, want 20", len(got))
	}
}

// A user's own model settings (the app's ⚙) that cannot be read are never
// written over; their own key is 0600 and "" removes it.
func TestDS_Assistant_OwnSettingsKept(t *testing.T) {
	srv, _, _ := newTestServer(t)
	a := srv.assistant
	file, keyFile := a.ownFiles("ana")
	if file == "" {
		t.Fatal("no place for the own settings")
	}
	damaged := []byte(`{"on":true,"base_url":"https://x.example/v1"`) // cut short
	os.WriteFile(file, damaged, 0o644)
	if err := a.editOwn("ana", func(o *asstOwn) { o.Model = "m" }); err == nil {
		t.Fatal("an edit over a file that cannot be read must be refused")
	}
	if got, _ := os.ReadFile(file); !bytes.Equal(got, damaged) {
		t.Fatalf("the damaged file was written over: %s", got)
	}

	if err := a.setOwnKey("ana", "k-1"); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(keyFile); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("own key file: %v %v", info, err)
	}
	if err := a.setOwnKey("ana", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(keyFile); !os.IsNotExist(err) {
		t.Fatalf("an empty key must remove the file: %v", err)
	}
}

// The user's own web-search key (⚙) is 0600 and "" removes it; an answer's
// sources and suggested memory line are kept with it in the conversation.
func TestDS_Assistant_OwnSearchKeyAndSources(t *testing.T) {
	srv, _, _ := newTestServer(t)
	a := srv.assistant
	file := a.ownSearchKeyFile("ana")
	if file == "" {
		t.Fatal("no place for the search key")
	}
	if err := a.setOwnSearchKey("ana", "tv-1"); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(file); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("search key file: %v %v", info, err)
	}
	if err := a.setOwnSearchKey("ana", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatalf("an empty key must remove the file: %v", err)
	}

	now := time.Now().UnixMilli()
	m := asstMsg{ID: "a1", Role: "assistant", Text: "x", At: now, Note: "Window seat",
		Sources: []asstWebSource{{URL: "https://example.org/a", Title: "A"}}}
	if err := a.appendMsg("ana", m); err != nil {
		t.Fatal(err)
	}
	got := a.readConv("ana", time.UnixMilli(now).Format("2006-01"))
	if len(got) != 1 || got[0].Note != "Window seat" || len(got[0].Sources) != 1 || got[0].Sources[0].URL != "https://example.org/a" {
		t.Fatalf("kept = %+v", got)
	}
}

// proposals.json (assistant_propose.go): a file that cannot be read is never
// written over; proposals added and closed at the same time all stay; a
// closed one goes after the user's days, an open one never.
func TestDS_Assistant_Proposals(t *testing.T) {
	srv, _, _ := newTestServer(t)
	a := srv.assistant
	file := a.proposalsFile("ana")
	if file == "" {
		t.Fatal("no place for the proposals")
	}
	open := func(id string) asstProposal {
		return asstProposal{ID: id, Type: asstPropChat, Status: "open", At: time.Now().UnixMilli(), Data: []byte(`{"text":"x"}`)}
	}

	damaged := []byte(`{"proposals":[{"id":"0123456789abcdef","type":"chat.text"`) // cut short
	os.WriteFile(file, damaged, 0o644)
	if err := a.addProposals("ana", []asstProposal{open("1111111111111111")}); err == nil {
		t.Fatal("an add over a file that cannot be read must be refused")
	}
	if err := a.closeProposal("ana", "0123456789abcdef", "applied"); err == nil {
		t.Fatal("a close over a file that cannot be read must be refused")
	}
	if got, _ := os.ReadFile(file); !bytes.Equal(got, damaged) {
		t.Fatalf("the damaged file was written over: %s", got)
	}
	os.Remove(file)

	// 10 added while 10 others are closed: all 20 stay, each as it should
	var first []asstProposal
	for range 10 {
		first = append(first, open(newAsstID()))
	}
	if err := a.addProposals("ana", first); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := range 10 {
		wg.Add(2)
		go func() {
			defer wg.Done()
			if err := a.addProposals("ana", []asstProposal{open(newAsstID())}); err != nil {
				t.Error(err)
			}
		}()
		go func() {
			defer wg.Done()
			if err := a.closeProposal("ana", first[i].ID, "applied"); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	all := a.readProposals("ana")
	applied := 0
	for _, p := range all {
		if p.Status == "applied" {
			applied++
		}
	}
	if len(all) != 20 || applied != 10 {
		t.Fatalf("%d proposals, %d applied; want 20 and 10", len(all), applied)
	}
	if err := a.closeProposal("ana", "ffffffffffffffff", "applied"); !errors.Is(err, errAsstNoProposal) {
		t.Fatalf("closing an unknown proposal = %v", err)
	}
	if err := a.closeProposal("ana", first[0].ID, "lost"); err == nil {
		t.Fatal("a bad status was saved")
	}

	// days: a closed proposal older than them goes at the next write; an open
	// one, however old, stays
	if err := a.editOwn("ana", func(o *asstOwn) { o.ProposalDays = 7 }); err != nil {
		t.Fatal(err)
	}
	old := time.Now().AddDate(0, 0, -8).UnixMilli()
	oldOpen := open("2222222222222222")
	oldOpen.At = old
	oldClosed := open("3333333333333333")
	oldClosed.Status, oldClosed.DoneAt = "dismissed", old
	if err := a.addProposals("ana", []asstProposal{oldOpen, oldClosed}); err != nil {
		t.Fatal(err)
	}
	if err := a.addProposals("ana", []asstProposal{open("4444444444444444")}); err != nil {
		t.Fatal(err)
	}
	ids := map[string]bool{}
	for _, p := range a.readProposals("ana") {
		ids[p.ID] = true
	}
	if !ids["2222222222222222"] || ids["3333333333333333"] || !ids["4444444444444444"] || len(ids) != 22 {
		t.Fatalf("after the purge: %v", ids)
	}
}

// The notices given (schedule.json, assistant_schedule.go): a file that cannot
// be read is never written over and then NO notice is given (a repeat is
// worse than a miss); marks saved at the same time all stay; old ones go.
func TestDS_Assistant_Schedule(t *testing.T) {
	srv, fake, n := noteSetup(t)
	a := srv.assistant
	file := a.scheduleFile("ana")
	if file == "" {
		t.Fatal("no place for the schedule")
	}
	now := time.Date(2027, 4, 10, 8, 0, 0, 0, a.userLoc("ana"))

	damaged := []byte(`{"done":{"morning@2027-04-09":1`) // cut short
	os.WriteFile(file, damaged, 0o644)
	if err := a.markNoticesDone("ana", map[string]int64{"x": now.Unix()}, now); err == nil {
		t.Fatal("a mark over a file that cannot be read must be refused")
	}
	// a trip 30 days on: a notice is due, but it cannot be marked, so none
	trip := srv.cfg.HomesDir + "/ana/data/trips/lisboa"
	os.MkdirAll(trip, 0o755)
	os.WriteFile(trip+"/trip.json", []byte(`{"destination":"Lisboa","startDate":"2027-05-10"}`), 0o644)
	n.tick(t.Context(), now)
	if got, _ := os.ReadFile(file); !bytes.Equal(got, damaged) {
		t.Fatalf("the damaged file was written over: %s", got)
	}
	if fake.count() != 0 || len(a.readConv("ana", "2027-04")) != 0 {
		t.Fatalf("a notice was given though its mark could not be saved")
	}
	os.Remove(file)

	// 20 marks at the same time: all stay; one older than asstSchedKeepDays goes
	old := now.AddDate(0, 0, -asstSchedKeepDays-1).Unix()
	if err := a.markNoticesDone("ana", map[string]int64{"old": old}, now.AddDate(0, 0, -5)); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := a.markNoticesDone("ana", map[string]int64{itoa(i): now.Unix()}, now); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	done := a.readNoticesDone("ana")
	if _, kept := done["old"]; kept || len(done) != 20 {
		t.Fatalf("after 20 marks: %d kept, old kept %v", len(done), kept)
	}
}
