// SEALED - a user-data write path (docs/sealed-crud.md): announce a change, keep it minimal, then `node tools/data-safety-test/run.mjs` must be ALL GREEN.

package main

// =============================================================================
// assistant_tasks.go - the Assistant's scheduled tasks (docs/assistant-tasks-plan.md).
// =============================================================================
//
// A task is a question the Assistant asks itself at a set time: HH:MM on some
// days of the week, or once on a date. The question and its answer go into
// the conversation as any other (the question carries the task's id), and the
// answer - or the failure - goes to the user's devices as a push.
//
// The file: data/assistant/tasks.json in the user's home, edited under its
// stripe (lockPath), as proposals.json is. A file that is there but cannot be
// read is NEVER written over.
//
// The rules:
//   - only for accounts with the Assistant on (config Users); the others keep
//     their tasks, which do not run;
//   - at most asstTasksMax tasks, each at most once a day;
//   - `last` (the slot, "2006-01-02 15:04" in the user's clock) is written
//     BEFORE the run starts: a crash loses that run, it never repeats it;
//   - a slot more than asstTaskLate late (the server was down) is skipped;
//   - the user is busy asking: wait, up to asstTaskBusyWait after the slot;
//   - at most asstTaskRunsAtOnce task runs at once, all users together.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	asstTasksMax       = 5
	asstTaskLate       = 2 * time.Hour
	asstTaskBusyWait   = 15 * time.Minute
	asstTaskTick       = time.Minute
	asstTaskRunsAtOnce = 2
	asstTaskNameMax    = 60
	asstTaskSlotFmt    = "2006-01-02 15:04"
	// asstTaskFrom starts the `from` of a task's run: "task:trips,mail" =
	// base + those groups, and nobody reading (asstToolDefs, answer).
	asstTaskFrom = "task:"
)

// asstTaskGroups are the tool groups a task may pick; base is always given.
var asstTaskGroups = []string{asstGrpTrips, asstGrpMail, asstGrpFiles, asstGrpPhotos}

// asstTask is one scheduled task.
type asstTask struct {
	ID     string   `json:"id"`
	Name   string   `json:"name"`
	Text   string   `json:"text"`
	Groups []string `json:"groups"` // tool groups besides base
	On     bool     `json:"on"`
	Time   string   `json:"time"`           // "HH:MM", the user's clock
	Days   []int    `json:"days"`           // 1 = Monday ... 7 = Sunday
	Date   string   `json:"date,omitempty"` // "2006-01-02": once, that day (Days unused)
	Last   string   `json:"last,omitempty"` // the last slot started
}

type asstTasks struct {
	Tasks []asstTask `json:"tasks"`
}

var (
	asstTaskTimeRe = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)
	asstTaskDateRe = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)

	errAsstTaskNone = errors.New("assistant: no such task")
	errAsstTasksMax = fmt.Errorf("assistant: at most %d tasks", asstTasksMax)
)

// -----------------------------------------------------------------------------
// the file
// -----------------------------------------------------------------------------

// tasksFile is data/assistant/tasks.json; "" when there is no place for it.
func (a *Assistant) tasksFile(user string) string {
	dir := a.asstDir(user, "")
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, "tasks.json")
}

// readTasks is the user's tasks; there = the file exists.
func (a *Assistant) readTasks(user string) (all asstTasks, there bool, err error) {
	file := a.srv.ownerFile(user, []string{"data", "assistant", "tasks.json"})
	if file == "" {
		return all, false, nil
	}
	there, err = readJSONStrict(file, &all)
	return all, there, err
}

// editTasks changes the user's tasks under the file's stripe. A file that is
// there but cannot be read is NEVER written over: refused.
func (a *Assistant) editTasks(user string, change func(*asstTasks) error) error {
	file := a.tasksFile(user)
	if file == "" {
		return errAsstNoPlace
	}
	key, err := resolveExisting(file)
	if err != nil {
		key = file
	}
	unlock := lockPath(key)
	defer unlock()
	var all asstTasks
	if _, err := readJSONStrict(file, &all); err != nil {
		a.srv.log.Error("assistant: tasks cannot be read - not written over", "user", user, "err", err)
		return err
	}
	if err := change(&all); err != nil {
		return err
	}
	if all.Tasks == nil {
		all.Tasks = []asstTask{}
	}
	return atomicWriteJSON(file, all, 1)
}

// saveTask creates (no id) or changes a task; `last` stays the server's.
// It answers the task as saved.
func (a *Assistant) saveTask(user string, t asstTask) (asstTask, error) {
	if err := asstTaskCheck(&t); err != nil {
		return t, err
	}
	err := a.editTasks(user, func(all *asstTasks) error {
		if t.ID == "" {
			if len(all.Tasks) >= asstTasksMax {
				return errAsstTasksMax
			}
			t.ID, t.Last = newAsstID(), ""
			all.Tasks = append(all.Tasks, t)
			return nil
		}
		for i := range all.Tasks {
			if all.Tasks[i].ID == t.ID {
				t.Last = all.Tasks[i].Last
				// a new time or day may run today again
				if t.Time != all.Tasks[i].Time || t.Date != all.Tasks[i].Date {
					t.Last = ""
				}
				all.Tasks[i] = t
				return nil
			}
		}
		return errAsstTaskNone
	})
	return t, err
}

// deleteTask removes one task.
func (a *Assistant) deleteTask(user, id string) error {
	return a.editTasks(user, func(all *asstTasks) error {
		n := len(all.Tasks)
		all.Tasks = slices.DeleteFunc(all.Tasks, func(t asstTask) bool { return t.ID == id })
		if len(all.Tasks) == n {
			return errAsstTaskNone
		}
		return nil
	})
}

// asstTaskCheck tidies a task from the app and refuses a bad one.
func asstTaskCheck(t *asstTask) error {
	t.Name = strings.TrimSpace(t.Name)
	t.Text = strings.TrimSpace(t.Text)
	switch {
	case t.Name == "" || utf8.RuneCountInString(t.Name) > asstTaskNameMax:
		return errors.New("bad name")
	case t.Text == "" || utf8.RuneCountInString(t.Text) > asstTextMax:
		return errors.New("bad question")
	case !asstTaskTimeRe.MatchString(t.Time):
		return errors.New("bad time")
	}
	if t.Date != "" {
		if _, err := time.Parse("2006-01-02", t.Date); err != nil || !asstTaskDateRe.MatchString(t.Date) {
			return errors.New("bad date")
		}
		t.Days = []int{}
	} else {
		days := []int{}
		for _, d := range t.Days {
			if d < 1 || d > 7 {
				return errors.New("bad day")
			}
			if !slices.Contains(days, d) {
				days = append(days, d)
			}
		}
		slices.Sort(days)
		if len(days) == 0 {
			return errors.New("no day")
		}
		t.Days = days
	}
	groups := []string{}
	for _, g := range t.Groups {
		if !slices.Contains(asstTaskGroups, g) {
			return errors.New("bad tool group")
		}
		if !slices.Contains(groups, g) {
			groups = append(groups, g)
		}
	}
	t.Groups = groups
	return nil
}

// findTask is one of the user's tasks.
func (a *Assistant) findTask(user, id string) (asstTask, bool) {
	all, _, _ := a.readTasks(user)
	for _, t := range all.Tasks {
		if t.ID == id {
			return t, true
		}
	}
	return asstTask{}, false
}

// -----------------------------------------------------------------------------
// the API: /api/assistant/tasks and tasks/<id> (api_assistant.go)
// -----------------------------------------------------------------------------

func (s *Server) assistantTasks(w http.ResponseWriter, r *http.Request, id string) {
	user, ok := s.requireAssistant(w, r)
	if !ok {
		return
	}
	a := s.assistant
	if id != "" {
		if !allowMethod(w, r, "use DELETE", http.MethodDelete) {
			return
		}
		switch err := a.deleteTask(user, id); {
		case err == nil:
			sendJSON(w, r, http.StatusOK, map[string]bool{"ok": true})
		case errors.Is(err, errAsstTaskNone):
			sendError(w, r, http.StatusNotFound, "no such task")
		default:
			sendError(w, r, http.StatusInternalServerError, "the tasks could not be saved")
		}
		return
	}
	if !allowMethod(w, r, "use GET or POST", http.MethodGet, http.MethodPost) {
		return
	}
	if r.Method == http.MethodGet {
		all, there, err := a.readTasks(user)
		if err != nil {
			sendError(w, r, http.StatusInternalServerError, "the tasks cannot be read")
			return
		}
		if all.Tasks == nil {
			all.Tasks = []asstTask{}
		}
		sendJSON(w, r, http.StatusOK, map[string]any{"tasks": all.Tasks, "none": !there, "max": asstTasksMax, "groups": asstTaskGroups})
		return
	}
	var body struct {
		Task asstTask `json:"task"`
	}
	if !readJSONBody(w, r, &body) {
		return
	}
	check := body.Task
	if err := asstTaskCheck(&check); err != nil {
		sendError(w, r, http.StatusBadRequest, err.Error())
		return
	}
	switch t, err := a.saveTask(user, body.Task); {
	case err == nil:
		sendJSON(w, r, http.StatusOK, map[string]any{"task": t})
	case errors.Is(err, errAsstTasksMax):
		sendError(w, r, http.StatusConflict, err.Error())
	case errors.Is(err, errAsstTaskNone):
		sendError(w, r, http.StatusNotFound, "no such task")
	default:
		sendError(w, r, http.StatusInternalServerError, "the tasks could not be saved")
	}
}

// -----------------------------------------------------------------------------
// when
// -----------------------------------------------------------------------------

// asstTaskDue is the slot of t due at `now` (in loc), and its time; "" when
// none: off, not its day, not yet, more than asstTaskLate late, or already
// started. Yesterday's slot counts too (23:30 seen at 00:10).
func asstTaskDue(t asstTask, now time.Time, loc *time.Location) (string, time.Time) {
	if !t.On {
		return "", time.Time{}
	}
	var hh, mm int
	if _, err := fmt.Sscanf(t.Time, "%d:%d", &hh, &mm); err != nil {
		return "", time.Time{}
	}
	local := now.In(loc)
	for _, back := range []int{0, -1} {
		day := local.AddDate(0, 0, back)
		if t.Date != "" {
			if day.Format("2006-01-02") != t.Date {
				continue
			}
		} else {
			wd := int(day.Weekday())
			if wd == 0 {
				wd = 7
			}
			if !slices.Contains(t.Days, wd) {
				continue
			}
		}
		at := time.Date(day.Year(), day.Month(), day.Day(), hh, mm, 0, 0, loc)
		if now.Before(at) || now.Sub(at) > asstTaskLate {
			continue
		}
		slot := day.Format("2006-01-02") + " " + t.Time
		if slot == t.Last {
			continue
		}
		return slot, at
	}
	return "", time.Time{}
}

// -----------------------------------------------------------------------------
// the loop
// -----------------------------------------------------------------------------

var asstTaskSem = make(chan struct{}, asstTaskRunsAtOnce)

// RunTasks runs the tasks whose time has come: at the start, then every
// asstTaskTick, until ctx ends.
func (a *Assistant) RunTasks(ctx context.Context) {
	tick := time.NewTicker(asstTaskTick)
	defer tick.Stop()
	for {
		a.runDueTasks(ctx, time.Now())
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (a *Assistant) runDueTasks(ctx context.Context, now time.Time) {
	c, _ := a.config()
	for _, user := range c.Users {
		all, _, err := a.readTasks(user)
		if err != nil {
			continue
		}
		loc := a.userLoc(user)
		for _, t := range all.Tasks {
			slot, at := asstTaskDue(t, now, loc)
			if slot == "" {
				continue
			}
			select {
			case asstTaskSem <- struct{}{}:
			default:
				return // enough running: the next tick
			}
			if !a.startTask(ctx, user, t, slot, now.Sub(at) > asstTaskBusyWait) {
				<-asstTaskSem
			}
		}
	}
}

// startTask starts one run of t for slot; false when it did not start (busy,
// or the file could not be written). giveUp: the user has been busy for too
// long - the slot is marked and skipped.
func (a *Assistant) startTask(ctx context.Context, user string, t asstTask, slot string, giveUp bool) bool {
	if !a.begin(user) {
		if giveUp {
			if a.markTask(user, t.ID, slot) == nil {
				a.srv.log.Info("assistant: a task skipped, the user was busy", "user", user, "task", t.ID, "slot", slot)
			}
		}
		return false
	}
	// `last` first: a run must never happen twice
	if err := a.markTask(user, t.ID, slot); err != nil {
		a.end(user)
		if !errors.Is(err, errAsstTaskNone) {
			a.srv.log.Error("assistant: a task could not be marked - not run", "user", user, "task", t.ID, "err", err)
		}
		return false
	}
	msg := asstMsg{ID: newAsstID(), Role: "user", Text: t.Text, At: time.Now().UnixMilli(), Task: t.ID}
	if err := a.appendMsg(user, msg); err != nil {
		a.end(user)
		a.srv.log.Error("assistant: a task's question could not be saved", "user", user, "task", t.ID, "err", err)
		return false
	}
	runCtx, cancel := context.WithTimeout(ctx, asstRunMax)
	go func() {
		defer func() { <-asstTaskSem }()
		defer cancel()
		a.ask(runCtx, user, msg.ID, asstTaskFrom+strings.Join(t.Groups, ","))
		a.pushTaskAnswer(user, t, msg.ID)
	}()
	return true
}

// markTask writes slot as t's `last`, when t is still there, on, and not
// started for it (another server process, or an edit meanwhile).
func (a *Assistant) markTask(user, id, slot string) error {
	return a.editTasks(user, func(all *asstTasks) error {
		for i := range all.Tasks {
			if all.Tasks[i].ID == id {
				if !all.Tasks[i].On || all.Tasks[i].Last == slot {
					return errAsstTaskNone
				}
				all.Tasks[i].Last = slot
				return nil
			}
		}
		return errAsstTaskNone
	})
}

// asstTaskRun is the task id and groups of a `from` made by a task run; ok
// false for any other.
func asstTaskRun(from string) (groups []string, ok bool) {
	rest, ok := strings.CutPrefix(from, asstTaskFrom)
	if !ok {
		return nil, false
	}
	for _, g := range strings.Split(rest, ",") {
		if g != "" {
			groups = append(groups, g)
		}
	}
	return groups, true
}

// asstTaskUnattended is added to the system text of a task's run.
const asstTaskUnattended = "\nThis question was asked by a scheduled task, not typed now: nobody is reading at this " +
	"moment and nobody can answer back. Do not ask the user anything; when something is unknown (for example where " +
	"they are), use what the tools give (the last known position) and say plainly what is missing."

// -----------------------------------------------------------------------------
// the push
// -----------------------------------------------------------------------------

var (
	asstTaskPhrasesMu sync.Mutex
	asstTaskPhrases   *phrasebook
)

// pushTaskAnswer sends the answer to question `asked` (or its failure) to
// every device of user.
func (a *Assistant) pushTaskAnswer(user string, t asstTask, asked string) {
	var ans *asstMsg
	month := time.Now().Format("2006-01")
	msgs := a.readConv(user, month)
	for i, m := range msgs {
		if m.ID == asked && i+1 < len(msgs) && msgs[i+1].Role == "assistant" {
			ans = &msgs[i+1]
			break
		}
	}
	link := URLPrefix + "/assistant/"
	if ans != nil {
		link += "?msg=" + ans.ID
	}
	asstTaskPhrasesMu.Lock()
	defer asstTaskPhrasesMu.Unlock()
	if asstTaskPhrases == nil {
		asstTaskPhrases = newPhrasebook(a.srv.cfg.AppsDir)
	}
	for _, sub := range a.srv.users.PushTargets(user) {
		title, body := t.Name, ""
		if ans != nil && ans.Error == "" {
			body = ellipsisRunes(strings.Join(strings.Fields(ans.Text), " "), 120)
		} else {
			title = strings.NewReplacer("{name}", t.Name).Replace(
				asstTaskPhrases.phrase(sub.Lang, "push.asstTaskFailedTitle", "«{name}» no se pudo hacer"))
			body = asstTaskPhrases.phrase(sub.Lang, "push.asstTaskFailedBody", "Abre el Asistente para ver qué pasó.")
		}
		payload := map[string]string{"title": title, "body": body, "url": link, "tag": "assistant:" + t.ID}
		deliverPush(a.srv.push, a.srv.users, a.srv.log, user, sub, payload, convertTTL)
	}
}

// ellipsisRunes cuts s to n runes, with "…" when cut.
func ellipsisRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n-1]) + "…"
}
