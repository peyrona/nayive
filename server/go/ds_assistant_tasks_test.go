package main

// Data-safety seal: assistant_tasks.go. The tasks file is never written over
// when it cannot be read; an edit of one task keeps the others; a run's slot
// is on disk before the run, so a restart never runs it again.

import (
	"bytes"
	"context"
	"os"
	"testing"
	"time"
)

func TestDS_Assistant_Tasks(t *testing.T) {
	srv, _, _ := newTestServer(t)
	a := srv.assistant
	task := asstTask{Name: "A", Text: "Question A?", Time: "08:00", Days: []int{1}}

	// 1. a damaged file stays as it is
	file := a.tasksFile("ana")
	damaged := []byte(`{"tasks":[{"id":"1","name":"x"`) // cut short
	os.WriteFile(file, damaged, 0o644)
	if _, err := a.saveTask("ana", task); err == nil {
		t.Fatal("a save over a file that cannot be read must be refused")
	}
	if err := a.markTask("ana", "1", "2026-12-21 08:00"); err == nil {
		t.Fatal("a mark over a file that cannot be read must be refused")
	}
	if got, _ := os.ReadFile(file); !bytes.Equal(got, damaged) {
		t.Fatalf("the damaged file was written over: %s", got)
	}
	os.Remove(file)

	// 2. editing or deleting one task keeps the others as they were
	first, _ := a.saveTask("ana", task)
	task.Name, task.Text = "B", "Question B?"
	second, _ := a.saveTask("ana", task)
	second.Text = "Question B, changed?"
	if _, err := a.saveTask("ana", second); err != nil {
		t.Fatal(err)
	}
	all, _, _ := a.readTasks("ana")
	if len(all.Tasks) != 2 || all.Tasks[0].ID != first.ID || all.Tasks[0].Text != "Question A?" || all.Tasks[1].Text != "Question B, changed?" {
		t.Fatalf("after an edit: %+v", all.Tasks)
	}
	if err := a.deleteTask("ana", second.ID); err != nil {
		t.Fatal(err)
	}
	if all, _, _ = a.readTasks("ana"); len(all.Tasks) != 1 || all.Tasks[0].ID != first.ID {
		t.Fatalf("after a delete: %+v", all.Tasks)
	}

	// 3. the slot is on disk before the run: even when the run cannot get
	// anywhere (no model set), the same slot never runs again
	srv.assistant.editConfig(func(c *asstConfig) { c.Users = []string{"ana"} })
	now := time.Now()
	first.On, first.Time, first.Days = true, now.Add(-time.Minute).In(a.userLoc("ana")).Format("15:04"), []int{1, 2, 3, 4, 5, 6, 7}
	if _, err := a.saveTask("ana", first); err != nil {
		t.Fatal(err)
	}
	a.runDueTasks(context.Background(), now)
	all, _, _ = a.readTasks("ana")
	slot := all.Tasks[0].Last
	if slot == "" {
		t.Fatal("the slot was not written before the run")
	}
	deadline := time.Now().Add(10 * time.Second)
	for a.busy("ana") {
		if time.Now().After(deadline) {
			t.Fatal("the run did not end")
		}
		time.Sleep(20 * time.Millisecond)
	}
	month := now.Format("2006-01")
	n := len(a.readConv("ana", month))
	// a "restart": a fresh Assistant on the same files
	fresh := NewAssistant(srv)
	fresh.runDueTasks(context.Background(), now.Add(time.Minute))
	time.Sleep(200 * time.Millisecond)
	if got := len(a.readConv("ana", month)); got != n {
		t.Fatalf("the same slot ran again after a restart: %d messages, were %d", got, n)
	}
}
