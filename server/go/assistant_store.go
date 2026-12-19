// SEALED - a user-data write path (docs/sealed-crud.md): announce a change, keep it minimal, then `node tools/data-safety-test/run.mjs` must be ALL GREEN.

package main

// =============================================================================
// assistant_store.go - every file the Assistant writes, and nothing else.
// =============================================================================
//
// In config/ (the admin's, never reachable from a user's Drive):
//
//	assistant.json        mode, base URL, models, monthly token cap, enabled users
//	assistant.key         the model's API key, 0600, never sent to any page
//	assistant-usage.json  tokens used, per month and user
//
// In the user's home (theirs; Drive shows none of data/):
//
//	data/assistant/own/settings.json  their own model (⚙ in the app): on, provider,
//	                                  base URL, model; never written over a file
//	                                  that cannot be read
//	data/assistant/own/key            their own API key, 0600, never sent to any page
//	data/assistant/own/search-key     their own web-search key (Tavily or Brave),
//	                                  0600, never sent to any page
//	data/assistant/own/flights-key    their own flight-service key (SerpApi,
//	                                  Duffel or their own address), 0600, never
//	                                  sent to any page
//	data/assistant/own/status-key     their own flight-status key (AeroDataBox
//	                                  or FlightAware), 0600, never sent to any page
//	data/assistant/conv/YYYY-MM.json  the conversation, one file a month
//	data/assistant/trace/<id>.json    what one answer did (the debug view);
//	                                  deleted after asstTraceDays
//	data/assistant/proposals.json     what the Assistant proposed (assistant_propose.go):
//	                                  added with the answer that made them, then
//	                                  marked applied or dismissed by the app; a
//	                                  closed one goes after the user's days (⚙)
//	data/assistant/schedule.json      the notices already given (assistant_schedule.go):
//	                                  one key per point, marked BEFORE the model is
//	                                  called, so a restart never repeats one; keys
//	                                  older than asstSchedKeepDays go at the next mark
//	data/assistant/mail-seen.json     the mails already looked at for bookings
//	                                  (assistant_bookings.go): marked BEFORE the model
//	                                  is called, so a restart never reads one twice;
//	                                  marks older than asstMailSeenDays go at the next edit
//
// Written in assistant_tasks.go (sealed too): data/assistant/tasks.json, the
// scheduled tasks.
//
// NOT written here: data/assistant/memory.md, the user's memory. Its only
// writer is the app, in the browser, through AyniStore; the server reads it.
//
// The conversation is read, appended to and written back under the file's
// upload stripe (lockPath), as positions.json is (positions.go): a Drive move
// or bin of it never races a write. A file that is there but cannot be read
// or parsed is NEVER written over: the append is refused and the file stays
// as it is for somebody to look at.

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

const (
	asstConfigFile = "assistant.json"
	asstKeyFile    = "assistant.key"
	asstUsageFile  = "assistant-usage.json"
	asstTraceDays  = 14
)

// asstConfig is config/assistant.json.
type asstConfig struct {
	// How the model is reached: "" or "key" = an API key (BaseURL, Model,
	// assistant.key); "sub" = the admin's ChatGPT plan through the local
	// bridge (asstBridgeURL, SubModel). Each way keeps its own fields.
	Mode        string   `json:"mode,omitempty"`
	Provider    string   `json:"provider,omitempty"` // the name picked in Admin (a label only)
	SubModel    string   `json:"sub_model,omitempty"`
	BaseURL     string   `json:"base_url"`
	Model       string   `json:"model"`
	MonthTokens int64    `json:"month_tokens"` // per user and month, in + out; 0: no cap
	Users       []string `json:"users"`        // who has the Assistant; nobody at first
	// Who may NOT use the server's model (they must set their own): by
	// default everybody who has the Assistant may.
	OwnOnly []string `json:"own_only,omitempty"`
	// Mode "sub": the ONE user who has the ChatGPT plan (a plan is for one
	// person); everybody else must set their own model. "": nobody.
	SubUser string `json:"sub_user,omitempty"`
}

// asstUse is one user's tokens in one month: In/Out on the server's model
// (the cap counts these), OwnIn/OwnOut on their own.
type asstUse struct {
	In     int64 `json:"in"`
	Out    int64 `json:"out"`
	OwnIn  int64 `json:"own_in,omitempty"`
	OwnOut int64 `json:"own_out,omitempty"`
}

// asstOwn is a user's own model: data/assistant/own/settings.json.
type asstOwn struct {
	On       bool   `json:"on"` // use it instead of the server's
	Provider string `json:"provider,omitempty"`
	BaseURL  string `json:"base_url,omitempty"`
	Model    string `json:"model,omitempty"`
	// Their own web search (assistant_web.go): "tavily", "brave" or "" (none).
	Search string `json:"search,omitempty"`
	// Their own flight service (assistant_flights.go): "serpapi", "duffel",
	// "own" or "" (none); FlightsURL is the "own" one's https address.
	Flights    string `json:"flights,omitempty"`
	FlightsURL string `json:"flights_url,omitempty"`
	// Their own flight-STATUS service (assistant_status.go): "aerodatabox",
	// "aerodatabox_market", "aeroapi" or "" (none).
	FlightStatus string `json:"flight_status,omitempty"`
	// Days a closed proposal is kept (assistant_propose.go); 0: asstPropDays.
	ProposalDays int `json:"proposal_days,omitempty"`
	// Its own notices (assistant_schedule.go); nil: the defaults.
	Notices *asstNoticeSet `json:"notices,omitempty"`
	// Read booking mails when they arrive (assistant_bookings.go); off at first.
	Bookings bool `json:"bookings,omitempty"`
}

// asstMsg is one line of the conversation.
type asstMsg struct {
	ID    string `json:"id"`
	Role  string `json:"role"` // "user" or "assistant"
	Text  string `json:"text"`
	At    int64  `json:"at"`              // unix ms
	Error string `json:"error,omitempty"` // an answer that is a failure: its kind (asstErr*)
	Trace string `json:"trace,omitempty"` // the trace file's id, when one was kept
	// An answer: how sure the model is, 0-5 (nil: it did not say), and
	// whether it asks leave to keep looking (the app's "Keep looking").
	Confidence *int `json:"confidence,omitempty"`
	More       bool `json:"more,omitempty"`
	// An answer: the web pages it used (the app links them), and one line
	// it suggests remembering (the app's "Note it" adds it to memory.md).
	Sources []asstWebSource `json:"sources,omitempty"`
	Note    string          `json:"note,omitempty"`
	// An answer: the ids of the proposals it made (proposals.json); the app
	// shows a card for each.
	Proposals []string `json:"proposals,omitempty"`
	// A notice nobody asked for (assistant_schedule.go): its kinds
	// (asstNote*), e.g. ["morning", "luggage"]. The app labels the bubble.
	Notice []string `json:"notice,omitempty"`
	// A question asked by a scheduled task (assistant_tasks.go): its id.
	Task string `json:"task,omitempty"`
}

// asstWebSource is one web page an answer used.
type asstWebSource struct {
	URL   string `json:"url"`
	Title string `json:"title,omitempty"`
}

type asstConv struct {
	Messages []asstMsg `json:"messages"`
}

// -----------------------------------------------------------------------------
// config/
// -----------------------------------------------------------------------------

func (a *Assistant) configPath() string { return filepath.Join(a.srv.cfg.ConfigDir, asstConfigFile) }
func (a *Assistant) keyPath() string    { return filepath.Join(a.srv.cfg.ConfigDir, asstKeyFile) }
func (a *Assistant) usagePath() string  { return filepath.Join(a.srv.cfg.ConfigDir, asstUsageFile) }

// editConfig changes config/assistant.json under a.mu. False: not saved (a
// file that cannot be read is moved aside first, never written over).
func (a *Assistant) editConfig(change func(*asstConfig)) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	var c asstConfig
	_, broken := loadTable(a.configPath(), &c, a.srv.log, "the Assistant starts unconfigured")
	change(&c)
	c.Users = slices.Compact(slices.Sorted(slices.Values(c.Users)))
	c.OwnOnly = slices.Compact(slices.Sorted(slices.Values(c.OwnOnly)))
	return saveTable(a.configPath(), &broken, c, a.srv.log)
}

// setKey stores the API key, 0600. An empty key removes the file.
func (a *Assistant) setKey(key string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	if key == "" {
		if err := os.Remove(a.keyPath()); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	return atomicWriteFile(a.keyPath(), []byte(key), 0o600)
}

// addUsage counts one call's tokens for user, this month: on their own model
// (own) or the server's.
func (a *Assistant) addUsage(user string, in, out int64, own bool) {
	if in == 0 && out == 0 {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	all := map[string]map[string]asstUse{}
	_, broken := loadTable(a.usagePath(), &all, a.srv.log, "token counts start again")
	month := time.Now().Format("2006-01")
	if all[month] == nil {
		all[month] = map[string]asstUse{}
	}
	u := all[month][user]
	if own {
		u.OwnIn += in
		u.OwnOut += out
	} else {
		u.In += in
		u.Out += out
	}
	all[month][user] = u
	saveTable(a.usagePath(), &broken, all, a.srv.log)
}

// RenameUser moves the user's switch and token counts to the new name; ""
// drops them (DropUser). Called by Admin's rename and delete (api_admin.go),
// so a renamed person keeps the Assistant and a new person given an old name
// never inherits it.
func (a *Assistant) RenameUser(old, name string) {
	a.editConfig(func(c *asstConfig) {
		for _, list := range []*[]string{&c.Users, &c.OwnOnly} {
			had := slices.Contains(*list, old)
			*list = slices.DeleteFunc(*list, func(n string) bool { return n == old })
			if had && name != "" {
				*list = append(*list, name)
			}
		}
		if c.SubUser == old {
			c.SubUser = name
		}
	})
	a.mu.Lock()
	defer a.mu.Unlock()
	all := map[string]map[string]asstUse{}
	ok, broken := loadTable(a.usagePath(), &all, a.srv.log, "token counts start again")
	if !ok {
		return
	}
	changed := false
	for _, users := range all {
		if u, found := users[old]; found {
			delete(users, old)
			if name != "" {
				users[name] = u
			}
			changed = true
		}
	}
	if changed {
		saveTable(a.usagePath(), &broken, all, a.srv.log)
	}
}

func (a *Assistant) DropUser(name string) { a.RenameUser(name, "") }

// -----------------------------------------------------------------------------
// the user's home
// -----------------------------------------------------------------------------

// asstDir is data/assistant/<sub> in user's home, made when missing, resolved
// and inside that home - "" when it cannot be (no such home, a link out).
func (a *Assistant) asstDir(user, sub string) string {
	data := a.srv.ownerFile(user, []string{"data"})
	if data == "" {
		return ""
	}
	if err := os.MkdirAll(filepath.Join(data, "assistant", sub), 0o755); err != nil {
		return ""
	}
	return a.srv.ownerFile(user, []string{"data", "assistant", sub})
}

// ownFiles are the user's own settings and key files; "" when there is no
// place for them.
func (a *Assistant) ownFiles(user string) (settings, key string) {
	dir := a.asstDir(user, "own")
	if dir == "" {
		return "", ""
	}
	return filepath.Join(dir, "settings.json"), filepath.Join(dir, "key")
}

// editOwn changes the user's own settings under the file's stripe. A file
// that is there but cannot be read is NEVER written over: refused.
func (a *Assistant) editOwn(user string, change func(*asstOwn)) error {
	file, _ := a.ownFiles(user)
	if file == "" {
		return errAsstNoPlace
	}
	key, err := resolveExisting(file)
	if err != nil {
		key = file
	}
	unlock := lockPath(key)
	defer unlock()
	var o asstOwn
	if _, err := readJSONStrict(file, &o); err != nil {
		a.srv.log.Error("assistant: own settings cannot be read - not written over", "user", user, "err", err)
		return err
	}
	change(&o)
	return atomicWriteJSON(file, o, 1)
}

// ownSearchKeyFile is the user's own web-search key file; "" when there is
// no place for it.
func (a *Assistant) ownSearchKeyFile(user string) string {
	dir := a.asstDir(user, "own")
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, "search-key")
}

// setOwnSearchKey stores the user's own web-search key, 0600. An empty key
// removes it.
func (a *Assistant) setOwnSearchKey(user, k string) error {
	return a.setOwnSecret(a.ownSearchKeyFile(user), k)
}

// ownFlightsKeyFile is the user's own flight-service key file; "" when
// there is no place for it.
func (a *Assistant) ownFlightsKeyFile(user string) string {
	dir := a.asstDir(user, "own")
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, "flights-key")
}

// setOwnFlightsKey stores the user's own flight-service key, 0600. An empty
// key removes it.
func (a *Assistant) setOwnFlightsKey(user, k string) error {
	return a.setOwnSecret(a.ownFlightsKeyFile(user), k)
}

// ownStatusKeyFile is the user's own flight-status key file; "" when there
// is no place for it.
func (a *Assistant) ownStatusKeyFile(user string) string {
	dir := a.asstDir(user, "own")
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, "status-key")
}

// setOwnStatusKey stores the user's own flight-status key, 0600. An empty
// key removes it.
func (a *Assistant) setOwnStatusKey(user, k string) error {
	return a.setOwnSecret(a.ownStatusKeyFile(user), k)
}

// setOwnKey stores the user's own API key, 0600. An empty key removes it.
func (a *Assistant) setOwnKey(user, k string) error {
	_, file := a.ownFiles(user)
	return a.setOwnSecret(file, k)
}

// setOwnSecret writes one of the user's own key files, 0600, under its
// stripe; an empty key removes it.
func (a *Assistant) setOwnSecret(file, k string) error {
	if file == "" {
		return errAsstNoPlace
	}
	key, err := resolveExisting(file)
	if err != nil {
		key = file
	}
	unlock := lockPath(key)
	defer unlock()
	if k == "" {
		if err := os.Remove(file); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	return atomicWriteFile(file, []byte(k), 0o600)
}

var asstMonthRe = regexp.MustCompile(`^\d{4}-\d{2}$`)

// convFile is the conversation of `month` ("2006-01"); "" when there is no
// place for it.
func (a *Assistant) convFile(user, month string) string {
	if !asstMonthRe.MatchString(month) {
		return ""
	}
	dir := a.asstDir(user, "conv")
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, month+".json")
}

var errAsstNoPlace = errors.New("assistant: no place for the conversation in this home")

// appendMsg adds one message to this month's conversation.
func (a *Assistant) appendMsg(user string, m asstMsg) error {
	file := a.convFile(user, time.UnixMilli(m.At).Format("2006-01"))
	if file == "" {
		return errAsstNoPlace
	}
	key, err := resolveExisting(file)
	if err != nil {
		key = file
	}
	unlock := lockPath(key)
	defer unlock()
	var conv asstConv
	if _, err := readJSONStrict(file, &conv); err != nil {
		a.srv.log.Error("assistant: a conversation file cannot be read - not written over", "user", user, "err", err)
		return err
	}
	conv.Messages = append(conv.Messages, m)
	return atomicWriteJSON(file, conv, 1)
}

var asstTraceRe = regexp.MustCompile(`^[0-9a-f]{16,32}$`)

// newAsstID is a fresh random id (messages, traces).
func newAsstID() string {
	b := make([]byte, 8)
	rand.Read(b)
	return hex.EncodeToString(b)
}

// saveTrace writes one answer's trace, and first deletes the traces older
// than asstTraceDays (only files this code names: <hex id>.json).
func (a *Assistant) saveTrace(user, id string, trace any) error {
	if !asstTraceRe.MatchString(id) {
		return errors.New("assistant: bad trace id")
	}
	dir := a.asstDir(user, "trace")
	if dir == "" {
		return errAsstNoPlace
	}
	a.purgeTraces(dir, time.Now().AddDate(0, 0, -asstTraceDays))
	return atomicWriteJSON(filepath.Join(dir, id+".json"), trace, 1)
}

func (a *Assistant) purgeTraces(dir string, before time.Time) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range entries {
		name := e.Name()
		if !e.Type().IsRegular() || !strings.HasSuffix(name, ".json") || !asstTraceRe.MatchString(strings.TrimSuffix(name, ".json")) {
			continue
		}
		if info, err := e.Info(); err == nil && info.ModTime().Before(before) {
			os.Remove(filepath.Join(dir, name))
		}
	}
}

// -----------------------------------------------------------------------------
// proposals (assistant_propose.go)
// -----------------------------------------------------------------------------

var errAsstNoProposal = errors.New("assistant: no such proposal")

// proposalsFile is data/assistant/proposals.json; "" when there is no place for it.
func (a *Assistant) proposalsFile(user string) string {
	dir := a.asstDir(user, "")
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, "proposals.json")
}

// editProposals changes the user's proposals under the file's stripe, and
// drops the closed ones older than their days (⚙). A file that is there but
// cannot be read is NEVER written over: refused.
func (a *Assistant) editProposals(user string, change func(*asstProposals) error) error {
	file := a.proposalsFile(user)
	if file == "" {
		return errAsstNoPlace
	}
	before := time.Now().AddDate(0, 0, -a.propKeepDays(user)).UnixMilli()
	key, err := resolveExisting(file)
	if err != nil {
		key = file
	}
	unlock := lockPath(key)
	defer unlock()
	var all asstProposals
	if _, err := readJSONStrict(file, &all); err != nil {
		a.srv.log.Error("assistant: proposals cannot be read - not written over", "user", user, "err", err)
		return err
	}
	if err := change(&all); err != nil {
		return err
	}
	all.Proposals = slices.DeleteFunc(all.Proposals, func(p asstProposal) bool {
		return p.Status != "open" && p.DoneAt > 0 && p.DoneAt < before
	})
	return atomicWriteJSON(file, all, 1)
}

// addProposals saves the proposals one answer made, before the answer that
// names them.
func (a *Assistant) addProposals(user string, ps []asstProposal) error {
	return a.editProposals(user, func(all *asstProposals) error {
		all.Proposals = append(all.Proposals, ps...)
		return nil
	})
}

// closeProposal marks a proposal "applied" or "dismissed" (again: the time
// moves, the proposal stays).
func (a *Assistant) closeProposal(user, id, status string) error {
	if status != "applied" && status != "dismissed" {
		return errors.New("assistant: bad status")
	}
	return a.editProposals(user, func(all *asstProposals) error {
		for i := range all.Proposals {
			if all.Proposals[i].ID == id {
				all.Proposals[i].Status = status
				all.Proposals[i].DoneAt = time.Now().UnixMilli()
				return nil
			}
		}
		return errAsstNoProposal
	})
}

// -----------------------------------------------------------------------------
// notices given (assistant_schedule.go)
// -----------------------------------------------------------------------------

const asstSchedKeepDays = 3 // a mark older than this is of no more use: the window is an hour

// asstSchedule is data/assistant/schedule.json: point key -> its moment (unix s).
type asstSchedule struct {
	Done map[string]int64 `json:"done"`
}

// scheduleFile is data/assistant/schedule.json; "" when there is no place for it.
func (a *Assistant) scheduleFile(user string) string {
	dir := a.asstDir(user, "")
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, "schedule.json")
}

// readNoticesDone is the keys of the notices already given (none: empty).
func (a *Assistant) readNoticesDone(user string) map[string]int64 {
	var s asstSchedule
	if file := a.scheduleFile(user); file != "" {
		loadJSONFile(file, &s)
	}
	if s.Done == nil {
		s.Done = map[string]int64{}
	}
	return s.Done
}

// markNoticesDone adds keys (key -> moment) under the file's stripe and drops
// the marks older than asstSchedKeepDays before now. A file that is there but
// cannot be read is NEVER written over: refused, and then the notice is not
// given (the caller gives one only once its mark is saved).
func (a *Assistant) markNoticesDone(user string, keys map[string]int64, now time.Time) error {
	file := a.scheduleFile(user)
	if file == "" {
		return errAsstNoPlace
	}
	key, err := resolveExisting(file)
	if err != nil {
		key = file
	}
	unlock := lockPath(key)
	defer unlock()
	var s asstSchedule
	if _, err := readJSONStrict(file, &s); err != nil {
		a.srv.log.Error("assistant: schedule cannot be read - not written over", "user", user, "err", err)
		return err
	}
	if s.Done == nil {
		s.Done = map[string]int64{}
	}
	maps.Copy(s.Done, keys)
	before := now.AddDate(0, 0, -asstSchedKeepDays).Unix()
	maps.DeleteFunc(s.Done, func(_ string, at int64) bool { return at < before })
	return atomicWriteJSON(file, s, 1)
}

// -----------------------------------------------------------------------------
// mails looked at for bookings (assistant_bookings.go)
// -----------------------------------------------------------------------------

const (
	asstMailSeenDays = 30 // a mark older than this is of no more use: only new mails are looked at
	asstMailDaysKept = 7  // days of the daily count kept
)

// asstMailSeen is data/assistant/mail-seen.json.
type asstMailSeen struct {
	Seen map[string]int64 `json:"seen"` // "<account>|<ref>" -> when it was seen (unix s)
	Days map[string]int   `json:"days"` // "YYYY-MM-DD" -> mails sent to the model that day
}

// mailSeenFile is data/assistant/mail-seen.json; "" when there is no place for it.
func (a *Assistant) mailSeenFile(user string) string {
	dir := a.asstDir(user, "")
	if dir == "" {
		return ""
	}
	return filepath.Join(dir, "mail-seen.json")
}

// editMailSeen changes the mails seen under the file's stripe; there tells
// change whether the file was there before. Marks older than asstMailSeenDays
// and counts older than asstMailDaysKept go. A file that is there but cannot
// be read is NEVER written over: refused, and then no mail is looked at.
func (a *Assistant) editMailSeen(user string, now time.Time, change func(ms *asstMailSeen, there bool) error) error {
	file := a.mailSeenFile(user)
	if file == "" {
		return errAsstNoPlace
	}
	key, err := resolveExisting(file)
	if err != nil {
		key = file
	}
	unlock := lockPath(key)
	defer unlock()
	var ms asstMailSeen
	there, err := readJSONStrict(file, &ms)
	if err != nil {
		a.srv.log.Error("assistant: mail-seen cannot be read - not written over", "user", user, "err", err)
		return err
	}
	if ms.Seen == nil {
		ms.Seen = map[string]int64{}
	}
	if ms.Days == nil {
		ms.Days = map[string]int{}
	}
	if err := change(&ms, there); err != nil {
		return err
	}
	before := now.AddDate(0, 0, -asstMailSeenDays).Unix()
	maps.DeleteFunc(ms.Seen, func(_ string, at int64) bool { return at < before })
	oldDay := now.AddDate(0, 0, -asstMailDaysKept).Format("2006-01-02")
	maps.DeleteFunc(ms.Days, func(day string, _ int) bool { return day < oldDay })
	return atomicWriteJSON(file, ms, 1)
}
