package main

// Data-safety seal: assistant_store.go's mail-seen.json (assistant_bookings.go).
// A file that cannot be read is never written over and then no mail is read;
// a mail is marked seen BEFORE the model is called, so a restart never reads
// it twice; old marks go, recent ones and the other users' files stay.

import (
	"bytes"
	"context"
	"os"
	"strings"
	"testing"
	"time"
)

func TestDS_Assistant_MailSeen(t *testing.T) {
	var marked bool
	var f *mailFixture
	fake := &bookLLM{reply: func(int, []LLMMessage) LLMReply {
		raw, _ := os.ReadFile(f.srv.assistant.mailSeenFile("ana"))
		marked = strings.Count(string(raw), "|") >= 2 // both mails marked before this call
		return LLMReply{Text: "NONE"}
	}}
	f, _ = bookSetup(t, fake)
	a := f.srv.assistant
	file := a.mailSeenFile("ana")
	ctx := context.Background()
	scan := func() {
		a.begin("ana")
		defer a.end("ana")
		a.bookScan(ctx, "ana")
	}

	// damaged: refused, kept as it is, and nothing reaches the model
	damaged := []byte(`{"seen":{"a|1":` + "\n")
	os.WriteFile(file, damaged, 0o644)
	appendMail(t, f.addr, "INBOX", bookMail("Tu reserva IB3100", "Vuelo.", nil), false)
	scan()
	if got, _ := os.ReadFile(file); !bytes.Equal(got, damaged) {
		t.Fatalf("the damaged file was written over: %s", got)
	}
	if fake.count() != 0 {
		t.Fatal("a mail was read with mail-seen.json damaged")
	}

	// repaired by hand (empty but there): the mail is marked before the model
	os.WriteFile(file, []byte(`{"seen":{},"days":{}}`), 0o644)
	appendMail(t, f.addr, "INBOX", bookMail("Tu hotel en Lisboa", "Reserva confirmada.", nil), false)
	scan()
	if fake.count() == 0 || !marked {
		t.Fatalf("calls %d, marked before the model %v", fake.count(), marked)
	}

	// old marks and counts go; the recent ones stay
	now := time.Now()
	old := now.AddDate(0, 0, -asstMailSeenDays-1)
	if err := a.editMailSeen("ana", now, func(ms *asstMailSeen, there bool) error {
		if !there {
			t.Error("the file is there")
		}
		ms.Seen["x|old"] = old.Unix()
		ms.Days[old.Format("2006-01-02")] = 3
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	var ms asstMailSeen
	if _, err := readJSONStrict(file, &ms); err != nil {
		t.Fatal(err)
	}
	if _, ok := ms.Seen["x|old"]; ok || len(ms.Seen) < 2 || ms.Days[old.Format("2006-01-02")] != 0 {
		t.Fatalf("after pruning: %+v", ms)
	}
	if a.mailSeenFile("beto") == file {
		t.Fatal("two users share one file")
	}
}
