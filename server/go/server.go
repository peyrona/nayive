// SEALED - a user-data write path (docs/sealed-crud.md): announce a change, keep it minimal, then `node tools/data-safety-test/run.mjs` must be ALL GREEN.

package main

// =============================================================================
// Server - everything the process owns, and the URL table.
// =============================================================================
//
// No singletons: the config, the sessions, the logger and the rest are FIELDS
// OF Server, passed in at construction, which is what lets a test stand two
// servers up in one process.
//
// ROUTING. http.ServeMux sorts patterns by specificity, so "/api/login" beats
// "/api/" no matter what order they were registered in; the order below only
// groups them for the reader.

import (
	"context"
	"crypto/tls"
	"errors"
	"net"
	"net/http"
	"strconv"
	"time"
)

// Server holds the running server's collaborators.
type Server struct {
	cfg       *Config
	log       Logger
	sessions  *SessionStore
	users     *Users
	shares    *Shares
	trackers  *Trackers
	tree      *FileTree
	trash     *Trash
	push      *VapidStore
	convert   *Converter
	office    *Office
	static    *StaticFiles
	chat      *ChatHub       // the Chat app's messenger (chat.go)
	devices   *Devices       // the Android app's phones (devices.go)
	downloads *Downloads     // Drive's downloads under way (api_download.go)
	mail      *MailHub       // the eMail app's accounts and unread counts (mail.go)
	clientLog *ClientLog     // errors the browsers send (api_clientlog.go)
	ssh       *SSHHub        // the Admin panel's SSH tab (ssh_passkey.go, ssh_term.go)
	loginPK   *LoginPasskeys // sign in with a passkey (login_passkey.go)
	sos       *Sos           // SOS button and "no sign of life" alerts (sos.go)
	assistant *Assistant     // the Assistant app's language model (assistant.go)

	// watchCtx is done once the server shuts down: it ends every /api/watch
	// wait at once (api_watch.go).
	watchCtx context.Context

	httpd  *http.Server
	scheme string // "http" or "https", decided at construction

	// authLocks serialises credential checks per account name AND per client
	// address (see authThrottle). One at a time, plus the ~0.4 s penalty on a
	// wrong guess, caps password guessing at roughly 2 tries a second on any one
	// name, however many addresses it comes from, and from any one address,
	// however many names it tries. A per-request sleep alone did nothing: 250
	// workers meant 250 parallel guesses. It used to be ONE lock for the whole
	// process, and then a stream of wrong guesses queued every real sign-in.
	authLocks keyedMutex

	// siteGuard remembers good logins and wrong guesses on password-protected
	// static web sites (sites_auth.go).
	siteGuard siteGuard
}

const authFailDelay = 400 * time.Millisecond

// NewServer wires everything up. It does NOT listen yet - Start does that.
func NewServer(cfg *Config, log Logger) (*Server, error) {
	shares := NewShares(cfg.ConfigDir, cfg.HomesDir, log)
	users := NewUsers(cfg, shares, log)
	tree := NewFileTree(cfg.BaseDir, cfg.HomesDir, cfg.ConfigDir, shares)
	trash := NewTrash(cfg.BaseDir, cfg.HomesDir, users, log)
	trash.shares = shares // a bin entry's grants follow it out (T10)

	var contact string
	cfg.Read(func(s *ServerConfig) { contact = s.PushContact })
	push := NewVapidStore(cfg.ConfigDir, contact, log)

	static, err := NewStaticFiles(cfg.AppsDir, log)
	if err != nil {
		return nil, err
	}

	s := &Server{
		cfg:       cfg,
		log:       log,
		sessions:  NewSessionStore(cfg.SessionTTL, cfg.ConfigDir, log),
		users:     users,
		shares:    shares,
		trackers:  NewTrackers(cfg.ConfigDir, log),
		tree:      tree,
		trash:     trash,
		push:      push,
		convert:   NewConverter(cfg, users, trash, push, log),
		office:    NewOffice(log),
		static:    static,
		chat:      NewChatHub(cfg, users, push, log),
		devices:   NewDevices(cfg.ConfigDir, cfg.HomesDir, log),
		downloads: NewDownloads(),
		mail:      NewMailHub(cfg, users, push, log),
		clientLog: NewClientLog(cfg.Here),
		ssh:       NewSSHHub(cfg.ConfigDir),
		loginPK:   NewLoginPasskeys(),
		sos:       NewSos(cfg.ConfigDir, log),
		scheme:    "http",
	}
	s.assistant = NewAssistant(s)
	s.mail.onNewMail = s.assistant.mailArrived // bookings read from new mail (assistant_bookings.go)
	s.chat.Hook(s.devices)
	s.devices.HookPush(users, push) // the app's phones get pushes too (push_app.go)

	// TIMEOUTS. ReadHeaderTimeout is the one that matters: it stops a client
	// that opens a socket and dribbles headers forever (Slowloris). IdleTimeout
	// reaps a kept-alive connection nobody is using any more.
	//
	// ReadTimeout and WriteTimeout are deliberately ZERO, and that is not
	// laziness. net/http applies both as an ABSOLUTE deadline stamped on the
	// socket when the request arrives - not as an idle timeout. A 10-minute
	// WriteTimeout therefore cuts any response still being written ten minutes
	// in, however fast the bytes are actually flowing: a film streamed by
	// Movies, a 500 MB download over a slow line, a phone uploading a video.
	// The client cannot tell that from the network dropping.
	//
	// So there is no such cap: a transfer may take as long as it takes while
	// it keeps moving.
	//
	// A request BODY has its own deadline instead, set per request and lifted
	// once the body is in, so a long-poll can still wait as long as it likes:
	// see bodyDeadline (middleware.go). Nothing bounds a slow RESPONSE yet; that
	// would need a SetWriteDeadline pushed forward as bytes move, from a wrapper
	// around the ReadSeeker that ServeContent copies from.
	s.httpd = &http.Server{
		Addr:              cfg.Addr(),
		Handler:           s.routes(),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       0, // absolute, not idle - see above
		WriteTimeout:      0, // absolute, not idle - see above
		IdleTimeout:       90 * time.Second,
		MaxHeaderBytes:    64 << 10,
	}
	// The chat's long-polls wait up to 25 s; a shutdown ends them at once
	// instead of sitting out its 10-second grace (chat.go).
	s.httpd.RegisterOnShutdown(s.chat.Close)
	s.httpd.RegisterOnShutdown(s.devices.Close) // the phones' waits, held minutes
	s.httpd.RegisterOnShutdown(s.ssh.CloseAll)  // the SSH tab's session
	var endWatch context.CancelFunc
	s.watchCtx, endWatch = context.WithCancel(context.Background())
	s.httpd.RegisterOnShutdown(endWatch) // the file waits (api_watch.go), 25 s each
	s.ssh.alive = func(token string) bool {
		sess, ok := s.sessions.Get(token)
		return ok && sess.Role == "admin"
	}

	if err := s.configureTLS(); err != nil {
		// Missing file, unreadable key (letsencrypt directories are root-only),
		// bad PEM. Do not crash - say why and serve plain HTTP.
		log.Warn("TLS disabled, serving plain HTTP", "err", err)
	}
	return s, nil
}

func (s *Server) configureTLS() error {
	var cert, key string
	s.cfg.Read(func(c *ServerConfig) { cert, key = c.TLS.CertFile, c.TLS.KeyFile })
	if cert == "" || key == "" {
		return nil // not an error: TLS was simply not asked for
	}
	pair, err := tls.LoadX509KeyPair(absUnder(s.cfg.Here, cert), absUnder(s.cfg.Here, key))
	if err != nil {
		return err
	}
	s.httpd.TLSConfig = &tls.Config{
		Certificates: []tls.Certificate{pair},
		MinVersion:   tls.VersionTLS12,
	}
	s.scheme = "https"
	return nil
}

// URL is the address to print in the startup banner.
func (s *Server) URL() string {
	host := s.cfg.Server.Host
	if host == "" || host == "0.0.0.0" {
		host = "localhost"
	}
	return s.scheme + "://" + host + ":" + strconv.Itoa(s.cfg.Server.Port)
}

// Start listens and serves until `ctx` is cancelled, then shuts down cleanly.
// It BLOCKS, like serve_forever().
func (s *Server) Start(ctx context.Context) error {
	listener, err := net.Listen("tcp", s.cfg.Addr())
	if err != nil {
		return err
	}
	listener = newLimitListener(listener, maxConcurrent)

	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		<-ctx.Done()
		// Give in-flight requests a moment to finish before we pull the rug.
		// Shutdown stops accepting, then waits for the live ones.
		grace, cancel := context.WithTimeout(context.Background(), shutdownGrace)
		defer cancel()
		if err := s.httpd.Shutdown(grace); err != nil {
			s.log.Warn("shutdown was not clean", "err", err)
		}
	}()

	s.log.Info("serving", "url", s.URL(), "base_dir", s.cfg.BaseDir,
		"log_level", s.cfg.LogLevelName)

	if s.httpd.TLSConfig != nil {
		err = s.httpd.ServeTLS(listener, "", "")
	} else {
		err = s.httpd.Serve(listener)
	}
	if errors.Is(err, http.ErrServerClosed) {
		// The normal end of a graceful shutdown - but Serve returns the moment
		// Shutdown BEGINS, and main exits as soon as Start does. Wait for
		// Shutdown itself, or the grace above never happens: a request still
		// running (an admin rename between its steps, a save whose answer is on
		// its way) would be killed with the process (K6).
		<-stopped
		return nil
	}
	return err
}

// shutdownGrace is how long a stop waits for the requests still running.
const shutdownGrace = 10 * time.Second

// Close releases what the server owns.
func (s *Server) Close() error {
	s.sessions.Flush() // the sliding expiries the sweep has not written yet
	s.office.Close()
	s.chat.Close()
	s.devices.Close()
	s.mail.Close()
	return s.static.Close()
}

// -----------------------------------------------------------------------------
// the URL table
// -----------------------------------------------------------------------------

func (s *Server) routes() http.Handler {
	mux := http.NewServeMux()

	// --- sessions ----------------------------------------------------------
	// Registered WITHOUT a method in the pattern, so a GET to /api/login gets
	// the route's own answer rather than the mux's 405.
	mux.HandleFunc("/api/login", s.apiLogin)
	mux.HandleFunc("/api/logout", s.apiLogout)
	mux.HandleFunc("/api/whoami", s.apiWhoami)
	mux.HandleFunc("/api/password", s.apiPassword)
	mux.HandleFunc("/api/unlock", s.apiUnlock)          // the screen locker
	mux.HandleFunc("/api/passkey/{what}", s.apiPasskey) // sign in with a passkey (login_passkey.go)
	mux.HandleFunc("/api/culture/{what}", s.apiCulture) // the Salon locker's sources (api_culture.go)

	// --- per-account settings ----------------------------------------------
	mux.HandleFunc("/api/lang", s.apiLang)
	mux.HandleFunc("/api/tz", s.apiTZ)
	mux.HandleFunc("/api/push", s.apiPush)
	mux.HandleFunc("/api/clientlog", s.apiClientLog) // a page's uncaught errors (api_clientlog.go)

	// --- the admin panel ---------------------------------------------------
	// NOT wrapped in a session guard: while no admin account exists this route
	// is deliberately open, so the very first admin can be created.
	mux.HandleFunc("/api/admin", s.apiAdmin)
	mux.HandleFunc("/api/ssh/{what}", s.apiSSH) // the Admin panel's SSH tab (api_ssh.go)

	// --- sharing -----------------------------------------------------------
	mux.HandleFunc("/api/shares", s.apiShares)
	mux.HandleFunc("/api/users", s.apiUsers)

	// --- public trip links: NO session (see api_public.go) -----------------
	mux.HandleFunc("/s/{token}", s.publicPage)
	mux.HandleFunc("/api/public/{token}", s.apiPublic)
	mux.HandleFunc("/api/public/{token}/{kind}/{name}", s.apiPublicFile)
	mux.HandleFunc("/api/location", s.apiLocationKey)                // the owner's location URL
	mux.HandleFunc("/api/location/{key}/{app}", s.apiLocationReport) // the app itself: no session
	mux.HandleFunc("/api/journey", s.apiJourney)                     // a trip's Journey map, for its owner
	mux.HandleFunc("/api/journey/{kind}/{name}", s.apiJourneyFile)   // ...and its photos

	// --- the Android app's phones (devices.go) ------------------------------
	mux.HandleFunc("/api/device", s.apiDevice)
	mux.HandleFunc("/api/device/{rest...}", s.apiDevice)
	mux.HandleFunc("/api/sos", s.apiSos) // SOS (sos.go)
	mux.HandleFunc("/api/sos/{rest...}", s.apiSos)
	mux.HandleFunc("/.well-known/assetlinks.json", s.assetLinks) // lets the app show Nayive full screen

	// --- Chat: the owner signed in, a person by link (see api_chat.go) ----
	mux.HandleFunc("/api/chat", s.apiChatOwner)
	mux.HandleFunc("/api/chat/{rest...}", s.apiChatOwner)
	mux.HandleFunc("/api/chat/via/{owner}", s.apiChatVia) // another user's home, where I am a contact
	mux.HandleFunc("/api/chat/via/{owner}/{rest...}", s.apiChatVia)
	mux.HandleFunc("/api/mail/{rest...}", s.apiMail)      // the eMail app (api_mail.go)
	mux.HandleFunc("/api/calendar/{what}", s.apiCalendar) // the launcher's Planner count (api_calendar.go)
	mux.HandleFunc("/api/search", s.apiSearchAll)         // the launcher's search: contacts, events, chats (search_all.go)
	mux.HandleFunc("/api/c/{token}", s.apiChatGuest)
	mux.HandleFunc("/api/c/{token}/{rest...}", s.apiChatGuest)
	mux.HandleFunc("/c/{token}", s.chatGuestRedirect)
	mux.HandleFunc("/c/{token}/{rest...}", s.chatGuestPage)

	// --- the file API ------------------------------------------------------
	mux.HandleFunc("/api/files", s.apiFiles)
	mux.HandleFunc("/api/watch", s.apiWatch)                // "tell me when this file changes" (api_watch.go)
	mux.HandleFunc("/api/convert", s.apiConvert)            // Go only - see convert.go
	mux.HandleFunc("/api/office", s.apiOffice)              // Go only - see office.go
	mux.HandleFunc("/api/zip", s.apiZip)                    // what is in a .zip, "Extract here"
	mux.HandleFunc("/api/download", s.apiDownload)          // Drive's "Download": a file, or a zip made on the fly
	mux.HandleFunc("/api/bookmarks/{what}", s.apiBookmarks) // a site's icon, a page's title
	mux.HandleFunc("/api/translate/{what}", s.apiTranslate) // Language: Mozilla's model files (api_translate.go)

	// --- the Assistant app, and its Admin tab (api_assistant.go) -----------
	mux.HandleFunc("/api/assistant/{rest...}", s.apiAssistant)

	// Anything else under /api/ is a 404 in JSON, never an HTML error page: the
	// browser apps parse every /api/ answer as JSON.
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		sendError(w, r, http.StatusNotFound, "no such endpoint")
	})

	// "/api" with NO trailing slash has to be registered explicitly, and this is
	// not a stylistic choice. Without it http.ServeMux sees a request for the
	// subtree pattern "/api/" minus its slash and answers its own 307 redirect
	// to "/api/", where "/api" should be the same plain-text 404 as any other
	// unknown URL. Registering the exact pattern is what suppresses the mux's
	// redirect. (Same reason URLPrefix is registered both with and without its
	// slash, a few lines down.)
	mux.HandleFunc("/api", s.handleRoot)

	// --- the static apps ---------------------------------------------------
	mux.HandleFunc(URLPrefix+"/{path...}", s.serveStatic)
	mux.HandleFunc(URLPrefix, s.serveStatic)

	// Old mount point: 301 every /apps/... to the same path under /nayive/, so
	// existing bookmarks and links keep working.
	mux.HandleFunc("/apps/{path...}", func(w http.ResponseWriter, r *http.Request) {
		redirect(w, http.StatusMovedPermanently, URLPrefix+"/"+r.PathValue("path"))
	})
	mux.HandleFunc("/apps", func(w http.ResponseWriter, r *http.Request) {
		redirect(w, http.StatusMovedPermanently, URLPrefix)
	})

	// --- the front door ----------------------------------------------------
	mux.HandleFunc("/", s.handleRoot)

	// Read the chain INSIDE OUT: bodyDeadline runs first, then recoverPanic, then
	// the request log, then the security headers, then the traversal guard, then
	// the mux. The security headers must sit OUTSIDE the guard, or a refused
	// request would go out without them - which is the one response where they
	// matter most. Wrapping in the other order would put the panic guard inside
	// the logger and a panic would skip the log line.
	//
	// collapsePath goes INSIDE refuseTraversal, so the ".." guard still reads the
	// raw path: collapsing first would let "/nayive/..//config" past it.
	var h http.Handler = mux
	h = s.sitesHostFirst(h) // "sites_host": the web sites alone, no Nayive (sites.go)
	h = collapsePath(h)
	h = refuseTraversal(h)
	h = securityHeaders(h)
	h = logRequest(s.log, h)
	h = recoverPanic(s.log, h)
	// Outermost of all: it needs the server's own ResponseWriter to reach the
	// connection (see bodyDeadline), and it does nothing that could panic.
	h = bodyDeadline(h)
	return h
}

// handleRoot sends a visitor to the launcher, or to the login page. Any other
// URL that reaches it is a static web site's (sites.go), or a 404.
func (s *Server) handleRoot(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		if s.serveSite(w, r) {
			return
		}
		sendText(w, r, http.StatusNotFound, "Not found.\n")
		return
	}
	home := URLPrefix + "/"
	if _, signedIn := s.session(r); signedIn {
		redirect(w, http.StatusFound, home)
		return
	}
	redirect(w, http.StatusFound, URLPrefix+"/login.html?return="+quotePath(home))
}

// session resolves the request's cookie.
func (s *Server) session(r *http.Request) (Session, bool) {
	return s.sessions.Get(tokenFrom(r))
}

// requireSession answers 401 and reports false when nobody is signed in. Every
// API route that needs a session starts with it.
func (s *Server) requireSession(w http.ResponseWriter, r *http.Request) (Session, bool) {
	sess, ok := s.session(r)
	if !ok {
		sendError(w, r, http.StatusUnauthorized, "not signed in")
		return Session{}, false
	}
	if s.mustSetPasswordFirst(w, r, sess) { // api_auth.go
		return Session{}, false
	}
	return sess, true
}
