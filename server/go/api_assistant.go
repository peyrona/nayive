package main

// =============================================================================
// /api/assistant/... - the Assistant app, and its settings in Admin.
// =============================================================================
//
// For a user the admin switched on (requireAssistant, on EVERY route):
//
//	GET  /api/assistant/me          {"enabled": bool, "problem": kind} - any session;
//	                                the launcher shows the app's tile by it, and a
//	                                "!" on it when problem is not "" (asstProb*).
//	GET  /api/assistant/status      the app's (i): this month's tokens and cap, which
//	                                model answers (theirs or the server's), the
//	                                problem now and its last failures (no URL, no key)
//	GET  /api/assistant/own         their own model (⚙): on, provider, base URL,
//	                                model, "has_key" (never the key); "server": the
//	                                server's model is there for them, "server_model"
//	                                its name; "own_only": the admin gave them no
//	                                server model (their own is used, on or not)
//	POST /api/assistant/own         {"action": "save", "on", "provider", "base_url", "model"}
//	                                {"action": "key", "key": "..."}  ("" removes it)
//	                                {"action": "models"} / {"action": "test"} on their own
//	                                their own web search (assistant_web.go): "search"
//	                                in "save" ("tavily", "brave" or ""), {"action":
//	                                "search_key", "key"} ("" removes it), {"action":
//	                                "search_test"}; GET says "search", "has_search_key"
//	                                their own flight service (assistant_flights.go):
//	                                "flights" ("serpapi", "duffel", "own" or "") and
//	                                "flights_url" (own: https) in "save", {"action":
//	                                "flights_key", "key"}, {"action": "flights_test"};
//	                                GET says "flights", "flights_url", "has_flights_key";
//	                                their flight-status service (assistant_status.go):
//	                                "flight_status" in "save", {"action": "status_key",
//	                                "key"}, {"action": "status_test"}; GET says
//	                                "flight_status", "has_status_key"
//	GET  /api/assistant/conv        this month's and last month's messages,
//	                                {"messages": [...], "busy": bool, "file": the
//	                                file the app watches (/api/watch)}
//	POST /api/assistant/ask         {"text": "...", "from": app} -> 202 {"id": ...};
//	                                the answer is written to the conversation when
//	                                ready. from (optional, never saved): the app the
//	                                Assistant was opened from; it picks the tools
//	                                (asstToolDefs).
//	                                {"task": id} instead: run that scheduled task
//	                                now (its text and tools; the question carries it).
//	                                409 while another answer is under way.
//	GET    /api/assistant/tasks       the scheduled tasks (assistant_tasks.go):
//	                                  {"tasks": [...], "none": no file yet, "max", "groups"}
//	POST   /api/assistant/tasks       {"task": {...}}: new (no id) or changed -> the task
//	DELETE /api/assistant/tasks/<id>  one task
//	GET  /api/assistant/trace?id=   what one answer did (the debug view)
//	GET  /api/assistant/proposal/<id>       one proposal (assistant_propose.go):
//	                                        {id, type, title, status, at, data}
//	POST /api/assistant/proposal/<id>/done  {"result": "applied"|"dismissed"}: the
//	                                        app applied it, or the user discarded it
//	GET /conv also says "proposals": {id: {type, title, status}} for the cards;
//	GET/POST /own also "proposal_days": how long closed proposals are kept (⚙), and
//	"notices": which notices it gives by itself, at what hours (assistant_schedule.go)
//
// For the admin only (requireAssistantAdmin):
//
//	GET  /api/assistant/admin       the settings (never the key: "has_key"),
//	                                every user with their switch and tokens, the
//	                                bridge's state, the problem and last failures
//	POST /api/assistant/admin       {"action": "save", "mode", "provider", "base_url",
//	                                 "model", "sub_model", "sub_user", "month_tokens"}
//	                                (sub_user: the one user on the ChatGPT plan, "" nobody)
//	                                {"action": "models"} the current way's model names
//	                                {"action": "key", "key": "..."}  ("" removes it)
//	                                {"action": "user", "name", "enabled": bool, "server": bool}
//	                                (server: may use the server's model; left out: unchanged)
//	                                {"action": "test"}

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

// requireAssistant is the gate of every user route: a signed-in USER (the
// admin has no home) whom the admin switched on.
func (s *Server) requireAssistant(w http.ResponseWriter, r *http.Request) (string, bool) {
	sess, ok := s.requireSession(w, r)
	if !ok {
		return "", false
	}
	if sess.Role != "user" || !s.assistant.enabled(sess.User) {
		sendError(w, r, http.StatusForbidden, "the Assistant is not on for this account")
		return "", false
	}
	return sess.User, true
}

// requireAssistantAdmin is the gate of the settings: the admin's session.
func (s *Server) requireAssistantAdmin(w http.ResponseWriter, r *http.Request) bool {
	sess, ok := s.requireSession(w, r)
	if !ok {
		return false
	}
	if sess.Role != "admin" {
		sendError(w, r, http.StatusForbidden, "only the admin")
		return false
	}
	return true
}

func (s *Server) apiAssistant(w http.ResponseWriter, r *http.Request) {
	switch r.PathValue("rest") {
	case "me":
		sess, ok := s.requireSession(w, r)
		if !ok || !allowMethod(w, r, "use GET", http.MethodGet) {
			return
		}
		on := sess.Role == "user" && s.assistant.enabled(sess.User)
		problem := ""
		if on {
			problem, _ = s.assistant.problem(r.Context(), s.assistant.source(sess.User))
		}
		sendJSON(w, r, http.StatusOK, map[string]any{"enabled": on, "problem": problem})
	case "status":
		s.assistantStatus(w, r)
	case "own":
		s.assistantOwn(w, r)
	case "conv":
		s.assistantConv(w, r)
	case "ask":
		s.assistantAsk(w, r)
	case "trace":
		s.assistantTrace(w, r)
	case "proposal":
		s.assistantProposal(w, r, "", "")
	case "admin":
		s.assistantAdmin(w, r)
	case "tasks":
		s.assistantTasks(w, r, "")
	default:
		// tasks/<id> (assistant_tasks.go)
		if id, ok := strings.CutPrefix(r.PathValue("rest"), "tasks/"); ok {
			s.assistantTasks(w, r, id)
			return
		}
		// proposal/<id> and proposal/<id>/done
		if rest, ok := strings.CutPrefix(r.PathValue("rest"), "proposal/"); ok {
			id, done, _ := strings.Cut(rest, "/")
			s.assistantProposal(w, r, id, done)
			return
		}
		sendError(w, r, http.StatusNotFound, "no such endpoint")
	}
}

// assistantProposal is GET proposal/<id> and POST proposal/<id>/done.
func (s *Server) assistantProposal(w http.ResponseWriter, r *http.Request, id, done string) {
	user, ok := s.requireAssistant(w, r)
	if !ok {
		return
	}
	if !asstPropIDRe.MatchString(id) || (done != "" && done != "done") {
		sendError(w, r, http.StatusNotFound, "no such proposal")
		return
	}
	if done == "" {
		if !allowMethod(w, r, "use GET", http.MethodGet) {
			return
		}
		for _, p := range s.assistant.readProposals(user) {
			if p.ID == id {
				sendJSON(w, r, http.StatusOK, p)
				return
			}
		}
		sendError(w, r, http.StatusNotFound, "no such proposal")
		return
	}
	if !allowMethod(w, r, "use POST", http.MethodPost) {
		return
	}
	var body struct {
		Result string `json:"result"`
	}
	if !readJSONBody(w, r, &body) {
		return
	}
	if body.Result != "applied" && body.Result != "dismissed" {
		sendError(w, r, http.StatusBadRequest, "result is applied or dismissed")
		return
	}
	switch err := s.assistant.closeProposal(user, id, body.Result); {
	case errors.Is(err, errAsstNoProposal):
		sendError(w, r, http.StatusNotFound, "no such proposal")
	case err != nil:
		sendError(w, r, http.StatusInternalServerError, "not saved")
	default:
		sendJSON(w, r, http.StatusOK, map[string]bool{"ok": true})
	}
}

func (s *Server) assistantConv(w http.ResponseWriter, r *http.Request) {
	user, ok := s.requireAssistant(w, r)
	if !ok || !allowMethod(w, r, "use GET", http.MethodGet) {
		return
	}
	now := time.Now()
	month := now.Format("2006-01")
	msgs := append(s.assistant.readConv(user, now.AddDate(0, -1, 0).Format("2006-01")), s.assistant.readConv(user, month)...)
	if msgs == nil {
		msgs = []asstMsg{}
	}
	// the cards: each proposal's kind, title and state
	type card struct {
		Type   string `json:"type"`
		Title  string `json:"title"`
		Status string `json:"status"`
	}
	cards := map[string]card{}
	for _, p := range s.assistant.readProposals(user) {
		cards[p.ID] = card{Type: p.Type, Title: p.Title, Status: p.Status}
	}
	sendJSON(w, r, http.StatusOK, map[string]any{"messages": msgs, "busy": s.assistant.busy(user),
		"file": "data/assistant/conv/" + month + ".json", "proposals": cards})
}

func (s *Server) assistantStatus(w http.ResponseWriter, r *http.Request) {
	user, ok := s.requireAssistant(w, r)
	if !ok || !allowMethod(w, r, "use GET", http.MethodGet) {
		return
	}
	a := s.assistant
	src := a.source(user)
	use := a.monthUse(user)
	problem, now := a.problem(r.Context(), src)
	if now != nil {
		now.Raw = ""
	}
	mode, capTokens := "key", src.c.MonthTokens
	if src.own {
		mode, capTokens = "own", 0 // the cap is on the server's model only
	} else if src.c.Mode == "sub" {
		mode = "sub"
	}
	sendJSON(w, r, http.StatusOK, map[string]any{"mode": mode, "provider": src.c.Provider, "model": asstModel(src.c),
		"month": time.Now().Format("2006-01"), "in": use.In, "out": use.Out, "own_in": use.OwnIn, "own_out": use.OwnOut,
		"cap": capTokens, "problem": problem, "fail": now, "fails": a.recentFails(src, false),
		"flights_fail": a.flightsProblem(user), "status_fail": a.statusProblem(user)})
}

// assistantOwn is the app's ⚙: the user's own model.
func (s *Server) assistantOwn(w http.ResponseWriter, r *http.Request) {
	user, ok := s.requireAssistant(w, r)
	if !ok || !allowMethod(w, r, "use GET or POST", http.MethodGet, http.MethodPost) {
		return
	}
	a := s.assistant
	if r.Method == http.MethodGet {
		o, key := a.readOwn(user)
		c, _ := a.config()
		ownOnly := asstOwnOnly(c, user)
		server := !ownOnly && asstModel(c) != ""
		serverModel := ""
		if server {
			serverModel = asstModel(c)
		}
		sendJSON(w, r, http.StatusOK, map[string]any{"on": o.On, "provider": o.Provider, "base_url": o.BaseURL,
			"model": o.Model, "has_key": key != "", "server": server, "server_model": serverModel, "own_only": ownOnly,
			"search": o.Search, "has_search_key": a.ownSearchKey(user) != "", "proposal_days": a.propKeepDays(user),
			"flights": o.Flights, "flights_url": o.FlightsURL, "has_flights_key": a.ownFlightsKey(user) != "",
			"notices": asstNotices(o), "bookings": o.Bookings,
			"flight_status": o.FlightStatus, "has_status_key": a.ownStatusKey(user) != ""})
		return
	}
	var body struct {
		Action     string         `json:"action"`
		On         *bool          `json:"on"`
		Provider   *string        `json:"provider"`
		BaseURL    *string        `json:"base_url"`
		Model      *string        `json:"model"`
		Key        string         `json:"key"`
		Search     *string        `json:"search"`
		Flights    *string        `json:"flights"`
		FlightsURL *string        `json:"flights_url"`
		PropDays   *int           `json:"proposal_days"`
		Notices    *asstNoticeSet `json:"notices"`
		Bookings   *bool          `json:"bookings"`      // read booking mails when they arrive (assistant_bookings.go)
		Status     *string        `json:"flight_status"` // their flight-status service (assistant_status.go)
	}
	if !readJSONBody(w, r, &body) {
		return
	}
	// their own model as it is stored now, as if switched on: the list and
	// the test work before they switch it on
	own := func() asstSource {
		o, key := a.readOwn(user)
		return asstSource{c: asstConfig{Mode: "key", Provider: o.Provider, BaseURL: o.BaseURL, Model: o.Model},
			key: key, own: true, id: user}
	}
	switch body.Action {
	case "save":
		var base string
		if body.BaseURL != nil {
			if base = asstBaseURL(*body.BaseURL); base == "" && strings.TrimSpace(*body.BaseURL) != "" {
				sendError(w, r, http.StatusBadRequest, "the base URL must be http(s)://host/path, nothing more")
				return
			}
		}
		if body.Search != nil {
			if _, known := asstSearchURL[*body.Search]; !known && *body.Search != "" {
				sendError(w, r, http.StatusBadRequest, "unknown search service")
				return
			}
		}
		if body.Flights != nil {
			if _, known := asstFlightServices[*body.Flights]; !known && *body.Flights != "" {
				sendError(w, r, http.StatusBadRequest, "unknown flight service")
				return
			}
		}
		if body.Status != nil {
			if _, known := asstStatusServices[*body.Status]; !known && *body.Status != "" {
				sendError(w, r, http.StatusBadRequest, "unknown flight-status service")
				return
			}
		}
		var flightsURL string
		if body.FlightsURL != nil {
			if flightsURL = asstFlightAddr(*body.FlightsURL); flightsURL == "" && strings.TrimSpace(*body.FlightsURL) != "" {
				sendError(w, r, http.StatusBadRequest, "the address must be https://host/path")
				return
			}
		}
		if body.PropDays != nil && (*body.PropDays < 1 || *body.PropDays > asstPropDaysMax) {
			sendError(w, r, http.StatusBadRequest, "days: from 1 to 3650")
			return
		}
		if body.Notices != nil {
			if err := body.Notices.check(); err != nil {
				sendError(w, r, http.StatusBadRequest, err.Error())
				return
			}
		}
		if err := a.editOwn(user, func(o *asstOwn) {
			if body.Notices != nil {
				o.Notices = body.Notices
			}
			if body.Bookings != nil {
				o.Bookings = *body.Bookings
			}
			if body.PropDays != nil {
				o.ProposalDays = *body.PropDays
			}
			if body.Search != nil {
				o.Search = *body.Search
			}
			if body.Flights != nil {
				o.Flights = *body.Flights
				a.noteFlights(user, nil) // another service: the old failure is no longer the problem
			}
			if body.FlightsURL != nil {
				o.FlightsURL = flightsURL
			}
			if body.Status != nil {
				o.FlightStatus = *body.Status
				a.noteStatus(user, nil) // another service: the old failure is no longer the problem
			}
			if body.On != nil {
				o.On = *body.On
			}
			if body.Provider != nil {
				o.Provider = ellipsisAt(strings.TrimSpace(*body.Provider), 60)
			}
			if body.BaseURL != nil {
				o.BaseURL = base
			}
			if body.Model != nil {
				o.Model = ellipsisAt(strings.TrimSpace(*body.Model), 200)
			}
		}); err != nil {
			sendError(w, r, http.StatusInternalServerError, "not saved")
			return
		}
		if body.Bookings != nil && *body.Bookings {
			a.mailArrived(user, "", 0) // the first look now: it learns what is there, so the next mail is read
		}
	case "key":
		key := strings.TrimSpace(body.Key)
		if len(key) > 4096 || strings.ContainsAny(key, "\r\n") {
			sendError(w, r, http.StatusBadRequest, "that does not look like a key")
			return
		}
		if err := a.setOwnKey(user, key); err != nil {
			sendError(w, r, http.StatusInternalServerError, "not saved")
			return
		}
	case "search_key":
		key := strings.TrimSpace(body.Key)
		if len(key) > 4096 || strings.ContainsAny(key, "\r\n") {
			sendError(w, r, http.StatusBadRequest, "that does not look like a key")
			return
		}
		if err := a.setOwnSearchKey(user, key); err != nil {
			sendError(w, r, http.StatusInternalServerError, "not saved")
			return
		}
	case "flights_key":
		key := strings.TrimSpace(body.Key)
		if len(key) > 4096 || strings.ContainsAny(key, "\r\n") {
			sendError(w, r, http.StatusBadRequest, "that does not look like a key")
			return
		}
		if err := a.setOwnFlightsKey(user, key); err != nil {
			sendError(w, r, http.StatusInternalServerError, "not saved")
			return
		}
		a.noteFlights(user, nil) // a new key: the old failure is no longer the problem
	case "status_key":
		key := strings.TrimSpace(body.Key)
		if len(key) > 4096 || strings.ContainsAny(key, "\r\n") {
			sendError(w, r, http.StatusBadRequest, "that does not look like a key")
			return
		}
		if err := a.setOwnStatusKey(user, key); err != nil {
			sendError(w, r, http.StatusInternalServerError, "not saved")
			return
		}
		a.noteStatus(user, nil) // a new key: the old failure is no longer the problem
	case "status_test":
		got, err := a.testStatus(r.Context(), user)
		if err != nil {
			sendJSON(w, r, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		got["ok"] = true
		sendJSON(w, r, http.StatusOK, got)
		return
	case "flights_test":
		got, err := a.testFlights(r.Context(), user)
		if err != nil {
			sendJSON(w, r, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		got["ok"] = true
		sendJSON(w, r, http.StatusOK, got)
		return
	case "search_test":
		got, err := a.testSearch(r.Context(), user)
		if err != nil {
			sendJSON(w, r, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		got["ok"] = true
		sendJSON(w, r, http.StatusOK, got)
		return
	case "models":
		s.assistantModels(w, r, own())
		return
	case "test":
		ctx, cancel := context.WithTimeout(r.Context(), asstLLMTimeout)
		defer cancel()
		s.assistantTest(w, r, ctx, own())
		return
	default:
		sendError(w, r, http.StatusBadRequest, "unknown action")
		return
	}
	sendJSON(w, r, http.StatusOK, map[string]bool{"ok": true})
}

// assistantModels answers the model names of src's provider (or bridge).
func (s *Server) assistantModels(w http.ResponseWriter, r *http.Request, src asstSource) {
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	llm, ok := s.assistant.newLLM(src.c, src.key).(openAILLM)
	if !ok || llm.base == "" {
		sendJSON(w, r, http.StatusOK, map[string]any{"models": []string{}})
		return
	}
	names, err := llm.Models(ctx)
	if err != nil {
		text := err.Error()
		if src.own {
			text = asstFailText(err)
		}
		sendJSON(w, r, http.StatusOK, map[string]any{"models": []string{}, "error": text})
		return
	}
	sendJSON(w, r, http.StatusOK, map[string]any{"models": names})
}

// assistantTest is the Test button on src.
func (s *Server) assistantTest(w http.ResponseWriter, r *http.Request, ctx context.Context, src asstSource) {
	got, err := s.assistant.test(ctx, src)
	if err != nil {
		text := err.Error()
		if src.own {
			text = asstFailText(err)
		}
		sendJSON(w, r, http.StatusOK, map[string]any{"ok": false, "error": text})
		return
	}
	got["ok"] = got["tools"]
	sendJSON(w, r, http.StatusOK, got)
}

func (s *Server) assistantAsk(w http.ResponseWriter, r *http.Request) {
	user, ok := s.requireAssistant(w, r)
	if !ok || !allowMethod(w, r, "use POST", http.MethodPost) {
		return
	}
	var body struct {
		Text string `json:"text"`
		From string `json:"from"` // picks the tools; not saved in the conversation
		Task string `json:"task"` // a scheduled task run now: its text and tools
		// Text the app read from a photo (OCR in the browser): saved inside the
		// question between <photo-text> tags, which the system text calls DATA.
		Photo string `json:"photo_text"`
	}
	if !readJSONBody(w, r, &body) {
		return
	}
	if body.Task != "" {
		t, ok := s.assistant.findTask(user, body.Task)
		if !ok {
			sendError(w, r, http.StatusNotFound, "no such task")
			return
		}
		body.Text, body.From = t.Text, asstTaskFrom+strings.Join(t.Groups, ",")
	}
	text := strings.TrimSpace(body.Text)
	photo := strings.TrimSpace(strings.NewReplacer("<photo-text>", "", "</photo-text>", "").Replace(body.Photo))
	if (text == "" && photo == "") || utf8.RuneCountInString(text) > asstTextMax || utf8.RuneCountInString(photo) > asstPhotoTextMax {
		sendError(w, r, http.StatusBadRequest, "empty or too long")
		return
	}
	if photo != "" {
		text = strings.TrimSpace(text + "\n\n<photo-text>\n" + photo + "\n</photo-text>")
	}
	if !s.assistant.begin(user) {
		sendError(w, r, http.StatusConflict, "busy")
		return
	}
	msg := asstMsg{ID: newAsstID(), Role: "user", Text: text, At: time.Now().UnixMilli(), Task: body.Task}
	if err := s.assistant.appendMsg(user, msg); err != nil {
		s.assistant.end(user)
		sendError(w, r, http.StatusInternalServerError, "the question could not be saved")
		return
	}
	// Not the request's context: the answer goes on when the page closes.
	// The server's (watchCtx) ends it on shutdown.
	ctx, cancel := context.WithTimeout(s.watchCtx, asstRunMax)
	go func() {
		defer cancel()
		s.assistant.ask(ctx, user, msg.ID, body.From)
	}()
	sendJSON(w, r, http.StatusAccepted, map[string]string{"id": msg.ID})
}

func (s *Server) assistantTrace(w http.ResponseWriter, r *http.Request) {
	user, ok := s.requireAssistant(w, r)
	if !ok || !allowMethod(w, r, "use GET", http.MethodGet) {
		return
	}
	id := r.URL.Query().Get("id")
	if !asstTraceRe.MatchString(id) {
		sendError(w, r, http.StatusBadRequest, "bad id")
		return
	}
	file := s.ownerFile(user, []string{"data", "assistant", "trace", id + ".json"})
	var tr map[string]any
	if file == "" || !loadJSONFile(file, &tr) {
		sendError(w, r, http.StatusNotFound, "no such trace (they are kept 14 days)")
		return
	}
	sendJSON(w, r, http.StatusOK, tr)
}

func (s *Server) assistantAdmin(w http.ResponseWriter, r *http.Request) {
	if !s.requireAssistantAdmin(w, r) || !allowMethod(w, r, "use GET or POST", http.MethodGet, http.MethodPost) {
		return
	}
	a := s.assistant
	if r.Method == http.MethodGet {
		c, key := a.config()
		all := map[string]map[string]asstUse{}
		loadJSONFile(a.usagePath(), &all)
		month := time.Now().Format("2006-01")
		type row struct {
			Name    string `json:"name"`
			Enabled bool   `json:"enabled"`
			Server  bool   `json:"server"` // may use the server's model
			Own     bool   `json:"own"`    // uses their own model now
			In      int64  `json:"in"`
			Out     int64  `json:"out"`
			OwnIn   int64  `json:"own_in"`
			OwnOut  int64  `json:"own_out"`
		}
		users := []row{}
		for _, name := range s.users.ListUserNames() {
			u := all[month][name]
			o, _ := a.readOwn(name)
			users = append(users, row{Name: name, Enabled: slices.Contains(c.Users, name), Server: !slices.Contains(c.OwnOnly, name),
				Own: o.On, In: u.In, Out: u.Out, OwnIn: u.OwnIn, OwnOut: u.OwnOut})
		}
		up := a.probeNow(r.Context()) // fresh: "Check again" means now
		problem, now := a.problem(r.Context(), a.serverSource())
		mode := "key"
		if c.Mode == "sub" {
			mode = "sub"
		}
		sendJSON(w, r, http.StatusOK, map[string]any{"mode": mode, "provider": c.Provider, "base_url": c.BaseURL,
			"model": c.Model, "sub_model": c.SubModel, "sub_user": c.SubUser, "month_tokens": c.MonthTokens, "has_key": key != "",
			"month": month, "users": users, "bridge": map[string]any{"url": asstBridgeURL, "up": up},
			"problem": problem, "fail": now, "fails": a.recentFails(a.serverSource(), true)})
		return
	}

	var body struct {
		Action      string  `json:"action"`
		Mode        *string `json:"mode"`
		Provider    *string `json:"provider"`
		SubModel    *string `json:"sub_model"`
		SubUser     *string `json:"sub_user"`
		BaseURL     *string `json:"base_url"`
		Model       *string `json:"model"`
		MonthTokens *int64  `json:"month_tokens"`
		Key         string  `json:"key"`
		Name        string  `json:"name"`
		Enabled     bool    `json:"enabled"`
		Server      *bool   `json:"server"`
	}
	if !readJSONBody(w, r, &body) {
		return
	}
	switch body.Action {
	case "save":
		var base string
		if body.BaseURL != nil {
			if base = asstBaseURL(*body.BaseURL); base == "" && strings.TrimSpace(*body.BaseURL) != "" {
				sendError(w, r, http.StatusBadRequest, "the base URL must be http(s)://host/path, nothing more")
				return
			}
		}
		if body.MonthTokens != nil && *body.MonthTokens < 0 {
			sendError(w, r, http.StatusBadRequest, "the token cap cannot be negative")
			return
		}
		if body.SubUser != nil && *body.SubUser != "" && !slices.Contains(s.users.ListUserNames(), *body.SubUser) {
			sendError(w, r, http.StatusNotFound, "no such user")
			return
		}
		if body.Mode != nil && *body.Mode != "sub" && *body.Mode != "key" {
			sendError(w, r, http.StatusBadRequest, "mode is sub or key")
			return
		}
		if !a.editConfig(func(c *asstConfig) {
			if body.Mode != nil {
				c.Mode = *body.Mode
			}
			if body.Provider != nil {
				c.Provider = ellipsisAt(strings.TrimSpace(*body.Provider), 60)
			}
			if body.SubModel != nil {
				c.SubModel = strings.TrimSpace(*body.SubModel)
			}
			if body.SubUser != nil {
				c.SubUser = *body.SubUser
			}
			if body.BaseURL != nil {
				c.BaseURL = base
			}
			if body.Model != nil {
				c.Model = strings.TrimSpace(*body.Model)
			}
			if body.MonthTokens != nil {
				c.MonthTokens = *body.MonthTokens
			}
		}) {
			sendError(w, r, http.StatusInternalServerError, "not saved")
			return
		}
	case "key":
		key := strings.TrimSpace(body.Key)
		if len(key) > 4096 || strings.ContainsAny(key, "\r\n") {
			sendError(w, r, http.StatusBadRequest, "that does not look like a key")
			return
		}
		if err := a.setKey(key); err != nil {
			sendError(w, r, http.StatusInternalServerError, "not saved")
			return
		}
	case "user":
		if !slices.Contains(s.users.ListUserNames(), body.Name) {
			sendError(w, r, http.StatusNotFound, "no such user")
			return
		}
		if !a.editConfig(func(c *asstConfig) {
			if body.Server != nil { // only the server-model switch
				c.OwnOnly = slices.DeleteFunc(c.OwnOnly, func(n string) bool { return n == body.Name })
				if !*body.Server {
					c.OwnOnly = append(c.OwnOnly, body.Name)
				}
				return
			}
			c.Users = slices.DeleteFunc(c.Users, func(n string) bool { return n == body.Name })
			if body.Enabled {
				c.Users = append(c.Users, body.Name)
			}
		}) {
			sendError(w, r, http.StatusInternalServerError, "not saved")
			return
		}
	case "models":
		s.assistantModels(w, r, a.serverSource())
		return
	case "test":
		ctx, cancel := context.WithTimeout(r.Context(), asstLLMTimeout)
		defer cancel()
		s.assistantTest(w, r, ctx, a.serverSource())
		return
	default:
		sendError(w, r, http.StatusBadRequest, "unknown action")
		return
	}
	sendJSON(w, r, http.StatusOK, map[string]bool{"ok": true})
}
