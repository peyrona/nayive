// SEALED - a user-data write path (docs/sealed-crud.md): announce a change, keep it minimal, then `node tools/data-safety-test/run.mjs` must be ALL GREEN.

package main

// =============================================================================
// Config - config/server.json, the paths derived from it, and the one atomic
// write every other file uses.
// =============================================================================
//
// There are no globals. Config is a value, built once in main() and passed to
// whoever needs it. That is what lets the tests stand two servers up in one
// process (a restart, two run-roots side by side).
//
// java: Go has no static initializer block and no import side effects worth
// relying on. `func init()` exists; this project does not use it.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// URLPrefix is the public mount point of the static apps in the browser. The
// disk folder stays "apps" (Config.AppsDir); this is only the leading path
// segment in the URL, e.g. https://example.com/nayive/tasks/ . Requests to the
// old "/apps/..." prefix are 301-redirected here.
const URLPrefix = "/nayive"

// CookieName is the session cookie. It must match what the browser apps expect.
const CookieName = "nayive_session"

// Logger is the slice of *slog.Logger this program uses.
//
// java: declaring the interface at the point of use, rather than taking
// *slog.Logger everywhere, is what lets a test pass a silent logger without a
// mocking framework. In Go the CONSUMER declares the interface.
type Logger interface {
	Debug(msg string, args ...any)
	Info(msg string, args ...any)
	Warn(msg string, args ...any)
	Error(msg string, args ...any)
}

// AdminAccount is the "admin" block of config/server.json.
//
// The password is a PBKDF2 hash (password_hash.go); an old plaintext one still
// signs in once and is rewritten hashed then.
type AdminAccount struct {
	Name     string `json:"name"`
	Password string `json:"password"`
}

// ServerConfig is config/server.json.
//
// java: the pointer fields are the nullable ones. A plain `int` cannot tell
// "absent" from "0", and for TrashDays the difference matters (a negative value
// disables the sweep; absent means "use the default"). *int can be nil.
type ServerConfig struct {
	Host             string        `json:"host"`
	Port             int           `json:"port"`
	LogLevel         string        `json:"log_level"`
	BaseDir          string        `json:"base_dir"`
	AppsDir          string        `json:"apps_dir"`
	SitesDir         string        `json:"sites_dir"`
	SitesHost        string        `json:"sites_host"` // a host name that serves ONLY the sites, unsandboxed (sites.go)
	TurnURIs         []string      `json:"turn_uris"`  // Chat calls: coturn (chat_call.go); the secret is config/turn_secret
	TLS              TLSConfig     `json:"tls"`
	Admin            *AdminAccount `json:"admin"`
	AdminLang        *string       `json:"admin_lang"`
	AdminTZ          *string       `json:"admin_tz"`
	TrashDays        *int          `json:"trash_days"`
	SessionHours     *int          `json:"session_hours"`
	RememberDays     *int          `json:"remember_days"`
	TripReminderDays *int          `json:"trip_reminder_days"`
	PushContact      string        `json:"push_contact"`
}

// TLSConfig is the "tls" block. Empty paths mean "serve plain HTTP".
type TLSConfig struct {
	CertFile string `json:"cert_file"`
	KeyFile  string `json:"key_file"`
}

// Config is the running server's settings: the file's contents plus everything
// derived from it, resolved once at startup.
type Config struct {
	// mu guards Server, which the admin panel rewrites at runtime.
	//
	// java: a struct holding a mutex must never be COPIED once in use, so every
	// method below takes a pointer receiver and Config is always passed as *Config.
	mu sync.Mutex

	Server ServerConfig

	// raw is the WHOLE file as it was read, key by key.
	//
	// java: config/server.json is rewritten by the admin panel, and a struct
	// can only write back the fields it knows about. This deployment's file
	// carries a "tz" that no version of the server reads any more - and the
	// first password change would have deleted it. Keeping the raw map, and
	// writing it back with the known fields brought up to date, loses nothing.
	raw *orderedJSON

	Path      string // config/server.json
	Here      string // the run-root: the directory holding server.json's parent
	BaseDir   string
	AppsDir   string
	HomesDir  string
	ConfigDir string

	LogLevel     slog.Level
	LogLevelName string
	SessionTTL   time.Duration
	RememberTTL  time.Duration
	TrashDays    int
}

// LoadConfig reads `path` (config/server.json) and derives every path from it.
//
// A MISSING file is not fatal: the defaults are enough to boot, and the admin panel then opens with no login so the first
// admin can be created. A malformed file IS fatal - a hand-edit that lost the
// admin block must not silently unlock the panel.
func LoadConfig(path string) (*Config, error) {
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	// server.json lives in <run-root>/config/, so two levels up is the run-root.
	configDir := filepath.Dir(abs)
	here := filepath.Dir(configDir)

	cfg := &Config{
		Path:      abs,
		Here:      here,
		ConfigDir: configDir,
		Server: ServerConfig{
			Host:     "0.0.0.0",
			Port:     4343,
			LogLevel: "error",
			BaseDir:  ".",
		},
	}

	cfg.raw = newOrderedJSON()

	raw, err := os.ReadFile(abs)
	if err != nil && !os.IsNotExist(err) {
		return nil, fmt.Errorf("read %s: %w", abs, err)
	}
	if err == nil {
		if err := json.Unmarshal(raw, cfg.raw); err != nil {
			return nil, fmt.Errorf("parse %s: %w", abs, err)
		}
		// Field by field, and a field that does not fit its type is left at its
		// default rather than failing the whole file. Refusing to start over a
		// hand-typed `"port": "4343"` would be a regression, not a safety
		// feature.
		readField(cfg.raw.Fields(), "host", &cfg.Server.Host)
		readField(cfg.raw.Fields(), "log_level", &cfg.Server.LogLevel)
		readField(cfg.raw.Fields(), "base_dir", &cfg.Server.BaseDir)
		readField(cfg.raw.Fields(), "apps_dir", &cfg.Server.AppsDir)
		readField(cfg.raw.Fields(), "sites_dir", &cfg.Server.SitesDir)
		readField(cfg.raw.Fields(), "sites_host", &cfg.Server.SitesHost)
		readField(cfg.raw.Fields(), "turn_uris", &cfg.Server.TurnURIs)
		readField(cfg.raw.Fields(), "push_contact", &cfg.Server.PushContact)
		readField(cfg.raw.Fields(), "tls", &cfg.Server.TLS)
		if port := readNumber[int](cfg.raw.Fields(), "port"); port != nil {
			cfg.Server.Port = *port
		}
		cfg.Server.Admin = readOptional[AdminAccount](cfg.raw.Fields(), "admin")
		cfg.Server.AdminLang = readOptional[string](cfg.raw.Fields(), "admin_lang")
		cfg.Server.AdminTZ = readOptional[string](cfg.raw.Fields(), "admin_tz")
		cfg.Server.TrashDays = readNumber[int](cfg.raw.Fields(), "trash_days")
		cfg.Server.SessionHours = readNumber[int](cfg.raw.Fields(), "session_hours")
		cfg.Server.RememberDays = readNumber[int](cfg.raw.Fields(), "remember_days")
		cfg.Server.TripReminderDays = readNumber[int](cfg.raw.Fields(), "trip_reminder_days")
	}

	base := cfg.Server.BaseDir
	if base == "" {
		base = "."
	}
	if !filepath.IsAbs(base) {
		base = filepath.Join(here, base)
	}
	cfg.BaseDir = filepath.Clean(base)
	cfg.HomesDir = filepath.Join(cfg.BaseDir, "homes")

	// apps_dir keeps the code apart from the data: an install runs inside
	// store/ and says "../client/apps". Unset, the apps sit inside the base dir.
	switch apps := cfg.Server.AppsDir; {
	case apps == "":
		cfg.AppsDir = filepath.Join(cfg.BaseDir, "apps")
	case filepath.IsAbs(apps):
		cfg.AppsDir = filepath.Clean(apps)
	default:
		cfg.AppsDir = filepath.Join(here, apps)
	}

	cfg.LogLevelName = strings.ToLower(strings.TrimSpace(cfg.Server.LogLevel))
	cfg.LogLevel = parseLevel(cfg.LogLevelName)
	cfg.SessionTTL = time.Duration(intOr(cfg.Server.SessionHours, 12)) * time.Hour
	cfg.RememberTTL = time.Duration(intOr(cfg.Server.RememberDays, 30)) * 24 * time.Hour
	cfg.TrashDays = intOr(cfg.Server.TrashDays, 30)
	return cfg, nil
}

// SitesHostName is "sites_host" in lower case, or "" when there is none: the
// host name (e.g. "web.example.com") that serves the web sites ALONE, on an
// origin of their own (sites.go, sitesHostFirst). Hand-set in server.json only,
// read at startup (a change needs a restart); merged() keeps the key, as it
// keeps every key it does not manage.
func (c *Config) SitesHostName() string {
	var host string
	c.Read(func(s *ServerConfig) { host = s.SitesHost })
	return strings.ToLower(strings.TrimSpace(host))
}

// SitesPath is the folder of plain web sites (sites.go), or "" when there are
// none. Resolved on every call: the admin panel can change "sites_dir" at runtime.
func (c *Config) SitesPath() string {
	var raw string
	c.Read(func(s *ServerConfig) { raw = s.SitesDir })
	dir, _ := c.resolveSitesDir(raw)
	return dir
}

// resolveSitesDir turns a "sites_dir" value into an absolute folder: "~/" is
// the home of the user the server runs as, a relative path hangs off the
// run-root. "" is off. A folder that is, holds or sits inside the run-root or
// the base dir is refused - it would publish Nayive's config and users' files.
func (c *Config) resolveSitesDir(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	var dir string
	switch {
	case raw == "":
		return "", nil
	case raw == "~" || strings.HasPrefix(raw, "~/"):
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		dir = filepath.Join(home, raw[1:])
	case filepath.IsAbs(raw):
		dir = filepath.Clean(raw)
	default:
		dir = filepath.Join(c.Here, raw)
	}
	real, err := resolveExisting(dir)
	if err != nil {
		return "", err
	}
	for _, private := range []string{c.Here, c.BaseDir} {
		if p, err := resolveExisting(private); err != nil ||
			isInside(real, p) || isInside(p, real) {
			return "", errSitesOverlap
		}
	}
	return dir, nil
}

var errSitesOverlap = errors.New("sites_dir overlaps Nayive's own data")

// Addr is the "host:port" net/http wants.
func (c *Config) Addr() string {
	return c.Server.Host + ":" + strconv.Itoa(c.Server.Port)
}

// AdminIsConfigured reports whether the admin account has both a name and a
// password. Until it does, the admin panel opens with NO login so the first
// admin can be created.
func (c *Config) AdminIsConfigured() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	a := c.Server.Admin
	return a != nil && a.Name != "" && a.Password != ""
}

// AdminName is the configured admin's name, or "".
func (c *Config) AdminName() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.Server.Admin == nil {
		return ""
	}
	return c.Server.Admin.Name
}

// Update mutates the config under its lock and writes it back to disk.
//
// java: taking a FUNCTION as the argument means the caller cannot forget to
// unlock or forget to save - the whole read-modify-write is one call.
func (c *Config) Update(change func(*ServerConfig)) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	change(&c.Server)

	merged := c.merged()
	if err := atomicWriteJSON(c.Path, merged, 4); err != nil {
		return err
	}
	// Keep the raw copy in step with what is now on disk. Without this, every
	// save would start again from the file as it was AT BOOT, and a key added
	// by one save would be re-appended in a different place by the next. This
	// way a new key lands once and stays put.
	c.raw = merged
	return nil
}

// merged is the file to write: every key that was there, with the ones this
// server manages brought up to date.
//
// java: a field that is a POINTER is written only when it is set, so clearing a
// setting really removes the key rather than storing null.
func (c *Config) merged() *orderedJSON {
	out := c.raw.Clone()
	put := out.Put
	s := &c.Server
	put("host", s.Host)
	put("port", s.Port)
	put("log_level", s.LogLevel)
	put("base_dir", s.BaseDir)
	if s.AppsDir != "" {
		put("apps_dir", s.AppsDir)
	}
	if s.SitesDir != "" {
		put("sites_dir", s.SitesDir)
	} else {
		out.Remove("sites_dir") // cleared in the admin panel
	}
	if len(s.TurnURIs) > 0 {
		put("turn_uris", s.TurnURIs)
	}
	put("tls", s.TLS)
	if s.Admin != nil {
		put("admin", s.Admin)
	}
	if s.AdminLang != nil {
		put("admin_lang", *s.AdminLang)
	}
	if s.AdminTZ != nil {
		put("admin_tz", *s.AdminTZ)
	}
	if s.PushContact != "" {
		put("push_contact", s.PushContact)
	}
	// A fixed order, so two runs of the same change produce the same file.
	for _, pair := range []struct {
		key   string
		value *int
	}{
		{"trash_days", s.TrashDays}, {"session_hours", s.SessionHours},
		{"remember_days", s.RememberDays}, {"trip_reminder_days", s.TripReminderDays},
	} {
		if pair.value != nil {
			put(pair.key, *pair.value)
		}
	}
	return out
}

// Read runs `look` under the lock and is the only safe way to read a field the
// admin panel can rewrite.
func (c *Config) Read(look func(*ServerConfig)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	look(&c.Server)
}

func parseLevel(name string) slog.Level {
	switch name {
	case "debug":
		return slog.LevelDebug
	case "info":
		return slog.LevelInfo
	case "warning", "warn":
		return slog.LevelWarn
	case "critical":
		return slog.LevelError
	default:
		return slog.LevelError
	}
}

// intOr is the "value, or this default when absent" read.
func intOr(p *int, fallback int) int {
	if p == nil {
		return fallback
	}
	return *p
}

// -----------------------------------------------------------------------------
// The atomic write
// -----------------------------------------------------------------------------

// tmpCounter makes two writers racing on the SAME file use distinct temp names.
//
// java: goroutine ids are deliberately not exposed, so there is no thread id
// to put in the name. An atomic counter does the same
// job, and filetree's temp-file regex only cares that there are two numbers.
var tmpCounter atomic.Uint64

// atomicWriteJSON writes `obj` as pretty JSON to `path` via a uniquely-named
// temp file and an atomic rename. THE one copy of the pattern - used for
// config/server.json, every homes/<user>/data/*.json the server writes, and the
// trash index. The caller holds whatever lock guards `path`.
//
// THE ATOMIC-WRITE PATTERN: write the new content to a temp file in the same
// directory, then rename it onto the real name. Rename is atomic on every OS -
// a reader either sees the whole old file or the whole new file, never a
// half-written one, and a crash mid-write leaves only a stray .tmp (swept at
// startup, see sweepStaleTemp). The folder is synced after the rename
// (syncDir), so a nil answer means the new file survives a power cut.
//
// The output: the given indent (four spaces for config/), real UTF-8 rather
// than \uXXXX escapes, and a trailing newline.
func atomicWriteJSON(path string, obj any, indent int) error {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	// java: SetEscapeHTML(false) turns off Go's default < for < > and &.
	// These files are read by people as well as by the server.
	enc.SetEscapeHTML(false)
	enc.SetIndent("", strings.Repeat(" ", indent))
	if err := enc.Encode(obj); err != nil {
		return err
	}
	// Encoder already ends with "\n".
	return atomicWriteFile(path, buf.Bytes(), 0o644)
}

// atomicWriteFile is atomicWriteJSON's write for bytes already made: a temp
// beside `path` (atomicTempName), synced, renamed onto `path`, the folder
// synced. The eMail files (0600) and a card's photo use it too.
func atomicWriteFile(path string, data []byte, perm fs.FileMode) error {
	tmp := atomicTempName(path)

	// Synced before the rename: a power cut right after it must find the new
	// file whole, never an empty shares.json or config.json (S2-#23).
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, perm)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return err
	}
	return syncDir(filepath.Dir(path))
}

// dirSyncs, when set, is told every folder syncDir flushed: the tests' only
// window on a durability step that leaves no trace on disk. Nil in the server.
var dirSyncs atomic.Pointer[func(dir string)]

// syncDir flushes a folder's names to disk. A rename (or link) into place is
// only durable once its FOLDER is synced: until the next journal commit
// (seconds on ext4) a power cut brings the old file back - after the save was
// answered "saved" and the browser dropped its own copy (K1). So every write
// that renames into place calls this before it answers.
func syncDir(dir string) error {
	if seen := dirSyncs.Load(); seen != nil {
		(*seen)(dir)
	}
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	err = dirSyncErr(d.Sync())
	if cerr := d.Close(); err == nil {
		err = cerr
	}
	return err
}

// dirSyncErr drops the refusal of a filesystem that cannot sync a folder at
// all (EINVAL, ENOTSUP: some FUSE and network mounts). There the rename is as
// durable as that filesystem makes it, and a save must never fail for it.
func dirSyncErr(err error) error {
	if errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.ENOTSUP) {
		return nil
	}
	return err
}

// syncRootDir is syncDir for a folder reached through an os.Root (sandbox.go):
// `rel` is that folder, relative to the root ("." for the root itself).
func syncRootDir(root *os.Root, rel string) error {
	if seen := dirSyncs.Load(); seen != nil {
		(*seen)(filepath.Join(root.Name(), rel))
	}
	d, err := root.Open(rel)
	if err != nil {
		return err
	}
	err = dirSyncErr(d.Sync())
	if cerr := d.Close(); err == nil {
		err = cerr
	}
	return err
}

// syncFile flushes one file's bytes to disk, for a temp written by code that
// does not keep it open: it must be whole on disk before it takes its name.
func syncFile(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	err = f.Sync()
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	return err
}

// atomicTempName is the temp atomicWriteJSON writes before the rename, beside
// `path`: "<name>.<pid>.<n>.tmp" - the shape isTempName and the startup sweep
// know (filetree.go).
func atomicTempName(path string) string {
	return filepath.Join(filepath.Dir(path), fmt.Sprintf("%s.%d.%d.tmp",
		filepath.Base(path), os.Getpid(), tmpCounter.Add(1)))
}

// loadJSONFile fills `dst` from the JSON object at `path`. A missing,
// unreadable or malformed file - or valid JSON that is not an object - leaves
// `dst` untouched and reports false, exactly like users.load_json_dict: a
// hand-edited config.json must read as "no settings", never blow up a caller.
func loadJSONFile(path string, dst any) bool {
	raw, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return false
	}
	return true
}

// errDamaged marks a refusal to write over a file that failed to load.
var errDamaged = errors.New("the file on disk cannot be read or parsed; it is kept as it is, not written over")

// readJSONStrict is loadJSONFile for a file that is WRITTEN BACK: it tells
// apart the two cases that one folds together. (false, nil) is "no file yet",
// nothing to lose. (false, err) is a file that is there but cannot be read
// (EIO, EACCES, EMFILE) or does not parse: what memory would write back starts
// empty, and the file still holds the data - so the caller must never write
// over it (refuse, or move it aside first, as saveTable does).
func readJSONStrict(path string, dst any) (bool, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		return false, err
	}
	return true, nil
}

// isReadError tells a readJSONStrict error that came from READING the file
// (EIO, EACCES, EMFILE on a busy server: it may read on the next try) from one
// that came from parsing it (it stays damaged until somebody repairs it).
func isReadError(err error) bool {
	var pe *fs.PathError
	return errors.As(err, &pe)
}

// damagedRetryEvery is how often a file kept read-only because it could not be
// READ is tried again (Chat, eMail): a passing EMFILE must not leave a chat or
// a mailbox read-only until the next restart.
var damagedRetryEvery = 10 * time.Second

// loadTable reads one of the server's own JSON tables (shares.json,
// location.json, devices.json, sessions.json) into `dst`. ok is false when
// there is nothing to use: no file yet - the normal first run - or, with
// broken, one that could not be read. saveTable must then move that one aside
// before it writes: the table in memory starts empty, and writing it straight
// over the file would lose everything the file still holds.
func loadTable(path string, dst any, log Logger, empty string) (ok, broken bool) {
	raw, err := os.ReadFile(path)
	if err == nil {
		if err = json.Unmarshal(raw, dst); err == nil {
			return true, false
		}
	} else if os.IsNotExist(err) {
		return false, false
	}
	log.Error(filepath.Base(path)+" is unreadable - "+empty, "err", err)
	return false, true
}

// saveTable writes a table loadTable read. NEVER OVER A FILE THAT COULD NOT BE
// READ (*broken): that one is moved aside first, dated, where the admin can
// still recover it. False when nothing was written.
func saveTable(path string, broken *bool, v any, log Logger) bool {
	name := filepath.Base(path)
	if *broken {
		aside := path + ".broken-" + time.Now().Format("2006-01-02-150405")
		if err := os.Rename(path, aside); err != nil && !os.IsNotExist(err) {
			log.Error(name+" is unreadable and cannot be moved aside - not saving", "err", err)
			return false
		}
		log.Warn("unreadable "+name+" moved aside", "kept", aside)
		*broken = false
	}
	if err := atomicWriteJSON(path, v, 4); err != nil {
		log.Error("cannot save "+name, "err", err)
		return false
	}
	return true
}

// itoa is Integer.toString, used where importing strconv for one call would be
// noise.
func itoa(n int) string { return strconv.Itoa(n) }
