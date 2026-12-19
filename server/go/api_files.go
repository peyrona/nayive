// SEALED - a user-data write path (docs/sealed-crud.md): announce a change, keep it minimal, then `node tools/data-safety-test/run.mjs` must be ALL GREEN.

package main

// =============================================================================
// /api/files - the JSON file API.
// =============================================================================
//
// One route, many shapes. The order below matters: a query parameter is tested
// for PRESENCE, so "?trash=list" is answered before anything else even looks
// at "?file=".
//
//	GET    ?trash=list                 the papelera
//	       ?trash=days                 how long it keeps things
//	       ?tripdays=1                 the trip-reminder lead time
//	       ?stat=disk                  quota / free space / trash size
//	       ?dir=<path>[&recursive=1]   one folder, or its whole subtree
//	       ?tree=dirs                  the folders-only tree
//	       ?find=<glob>                a flat name search
//	       ?search=1&name=&ext=...     the advanced search (search.go)
//	       ?big=<n>                    the n biggest files (the "space almost full" warning)
//	       ?shortcuts=1                every Drive shortcut (links.go); &links=1 on
//	                                   ?dir= / ?find= / ?search= lists them, else hidden
//	       ?file=<path>                the file itself
//	       (nothing)                   the whole tree
//	POST   ?old=&new=                  rename / move
//	       ?from=&new=                 copy (copy.go)
//	       ?link=&into=                a Drive shortcut (links.go)
//	       ?from=&bak=1                the file's .bak/ copy, replaced (copy.go)
//	       ?trash=restore|empty        undelete / empty (&ids=a;b: only those)
//	PUT    ?type=dir&name=&parent=     mkdir
//	       ?file=<path>                upload (If-None-Match: * = only a new file;
//	                                   If-Match: <ETag> = only over that version, etag.go)
//	DELETE ?paths=a&paths=b            move to the trash
//	       &purge=1                    really delete (a user's data/ only)
//	       ?trash=&ids=a;b             purge from the trash

import (
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// searchLimit caps a ?find= / ?search= walk. `truncated` in the answer says it stopped early.
const searchLimit = 500

// bigLimit caps ?big=<n>: a list to pick from, not a report.
const bigLimit = 200

func (s *Server) apiFiles(w http.ResponseWriter, r *http.Request) {
	sess, ok := s.requireSession(w, r)
	if !ok {
		return
	}
	role, user := sess.Role, sess.User
	q := cleanQuery(r)

	// Every request here that changes something - a save, a move, a delete,
	// a purge, a bin restore or empty, a new folder, a copy, a setting - from
	// a page of another account: 423, nothing done (L5, store_owner.go). A tab
	// left open after someone else signed in on this browser would otherwise
	// move, bin or overwrite THEIR files with this session's cookie. Reads are
	// the session's own, whoever's page asks.
	if r.Method != http.MethodGet && r.Method != http.MethodHead && !s.saveOwnerOK(w, r, role, user) {
		return
	}

	// ---- the trash can (papelera) -----------------------------------------
	if q.Has("trash") {
		s.filesTrash(w, r, role, user, q)
		return
	}

	// ---- trip-reminder lead time (read by the Tasks app) ------------------
	if q.Has("tripdays") {
		var def *int
		s.cfg.Read(func(c *ServerConfig) { def = c.TripReminderDays })
		s.daysSetting(w, r, role, user, q, intOr(def, TripDaysDefault),
			func(u string) *int {
				d := s.users.UserTripReminderDays(u)
				return &d
			},
			s.users.SetUserTripReminderDays)
		return
	}

	// ---- GET ?stat=disk ---------------------------------------------------
	if r.Method == http.MethodGet && q.Has("stat") {
		if q.Get("stat") != "disk" {
			sendError(w, r, http.StatusBadRequest, "unknown stat")
			return
		}
		s.filesStat(w, r, role, user)
		return
	}

	// ---- PUT ?type=dir&name=&parent=  -> mkdir ----------------------------
	if r.Method == http.MethodPut && q.Get("type") == "dir" {
		s.filesMkdir(w, r, role, user, q)
		return
	}

	// ---- POST ?from=&bak=1  -> the file's .bak, replaced (copy.go) ---------
	if r.Method == http.MethodPost && q.Has("from") && q.Get("bak") == "1" {
		s.filesBak(w, r, role, user, q)
		return
	}

	// ---- POST ?link=&into=  -> a Drive shortcut (links.go) ----------------
	if r.Method == http.MethodPost && q.Has("link") && q.Has("into") {
		s.filesLink(w, r, role, user, q)
		return
	}

	// ---- GET ?shortcuts=1  -> every Drive shortcut (links.go) -------------
	if r.Method == http.MethodGet && q.Has("shortcuts") {
		s.linkList(w, r, role, user)
		return
	}

	// ---- POST ?from=&new=  -> copy (copy.go) ------------------------------
	// Not ?old=&copy=1: a server older than the copy would read that as a
	// MOVE. Without ?old= an old server answers 400 and nothing moves.
	if r.Method == http.MethodPost && q.Has("from") && q.Has("new") {
		s.filesCopy(w, r, role, user, q)
		return
	}

	// ---- POST ?old=&new=  -> rename / move --------------------------------
	if r.Method == http.MethodPost && q.Has("old") && q.Has("new") {
		s.filesMove(w, r, role, user, q)
		return
	}

	// ---- DELETE ?paths=  -> the trash, or a real delete -------------------
	if r.Method == http.MethodDelete {
		s.filesDelete(w, r, role, user, q)
		return
	}

	// ---- GET ?dir=<path>  -> ONE level, or the whole subtree --------------
	if r.Method == http.MethodGet && q.Has("dir") {
		s.filesListDir(w, r, role, user, q)
		return
	}

	// ---- GET ?tree=dirs  -> the folders-only tree -------------------------
	if r.Method == http.MethodGet && q.Get("tree") == "dirs" {
		sendJSON(w, r, http.StatusOK, s.tree.DirTree(role, user))
		return
	}

	// ---- GET ?find=<glob>[&in=<folder>]  -> a flat name search -------------
	if r.Method == http.MethodGet && q.Has("find") {
		pat := strings.TrimSpace(q.Get("find"))
		if pat == "" {
			sendError(w, r, http.StatusBadRequest, "patrón vacío")
			return
		}
		roots, ok := s.searchRootsIn(w, r, role, user, q)
		if !ok {
			return
		}
		nodes, truncated := Search(roots, pat, searchLimit)
		sendJSON(w, r, http.StatusOK, map[string]any{
			"pattern": pat, "role": role, "user": user,
			"nodes": s.withLinks(role, user, q, nodes), "truncated": truncated,
		})
		return
	}

	// ---- GET ?search=1&name=&ext=&folders=&since=&until=[&in=]  -> the advanced search
	if r.Method == http.MethodGet && q.Has("search") {
		spec, err := parseSearchSpec(q)
		if err != nil {
			sendError(w, r, http.StatusBadRequest, err.Error())
			return
		}
		roots, ok := s.searchRootsIn(w, r, role, user, q)
		if !ok {
			return
		}
		nodes, truncated := SearchBy(roots, searchLimit, spec.keep)
		sendJSON(w, r, http.StatusOK, map[string]any{
			"role": role, "user": user,
			"nodes": s.withLinks(role, user, q, nodes), "truncated": truncated,
		})
		return
	}

	// ---- GET ?big=<n>  -> the n biggest files, biggest first ---------------
	if r.Method == http.MethodGet && q.Has("big") {
		n, err := strconv.Atoi(q.Get("big"))
		if err != nil || n < 1 {
			sendError(w, r, http.StatusBadRequest, "bad big")
			return
		}
		sendJSON(w, r, http.StatusOK, map[string]any{
			"role": role, "user": user,
			"nodes": dropLinks(Biggest(s.searchRoots(role, user), min(n, bigLimit))), "truncated": false,
		})
		return
	}

	// ---- the file itself, or the whole tree -------------------------------
	if !q.Has("file") {
		if r.Method == http.MethodGet {
			tree := s.tree.UserTree(role, user, false)
			tree.Nodes = dropLinks(tree.Nodes)
			sendJSON(w, r, http.StatusOK, tree)
			return
		}
		sendError(w, r, http.StatusBadRequest, "missing ?file=")
		return
	}
	fileRel := q.Get("file")

	target, ok := s.users.Resolve(role, user, fileRel)
	if !ok {
		sendError(w, r, http.StatusForbidden, "forbidden")
		return
	}

	switch r.Method {
	case http.MethodGet, http.MethodHead:
		if s.inConfig(target.Abs) { // G1: config/ is never read through Drive
			sendError(w, r, http.StatusForbidden, "forbidden")
			return
		}
		// A shortcut is its owner's own: never read through a share.
		if IsSharedPath(fileRel) && isLinkName(path.Base(fileRel)) {
			sendError(w, r, http.StatusNotFound, "not found")
			return
		}
		s.filesRead(w, r, target, q)
	case http.MethodPut: // its owner was checked at the top (saveOwnerOK)
		s.filesWrite(w, r, role, user, fileRel, target)
	default:
		sendError(w, r, http.StatusMethodNotAllowed, r.Method+" not allowed")
	}
}

// -----------------------------------------------------------------------------
// reading
// -----------------------------------------------------------------------------

func (s *Server) filesRead(w http.ResponseWriter, r *http.Request, target Resolved, q Query) {
	// What goes out is what was OPENED (OpenRegular). A home the admin moved
	// under this read is 503, never 404 "empty" (sendMissing).
	file, info, err := target.OpenRegular()
	if err != nil {
		sendMissing(w, r, err, "not found")
		return
	}
	defer file.Close()
	// ?immutable=1 -> the CLIENT promises this URL's content never changes (it
	// names files by size+mtime, e.g. the Photos thumbnails), so the browser may
	// cache it for good instead of revalidating on every render.
	if isTrue(q.Get("immutable")) {
		w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	}
	ctype := ContentType(target.Abs)
	// A user's HTML or SVG, opened in a tab, would run its script on Nayive's
	// own origin, as whoever opened it - and it may be somebody else's: a file
	// in a share, a picture dropped into an "add" album. The sandbox gives the
	// page an origin of its own and no script at all. The apps read these files
	// with fetch() (Text edits them), which a response's CSP does not touch.
	if scriptable(ctype) {
		w.Header().Set("Content-Security-Policy", "sandbox")
	}
	// The version tag of what was opened (etag.go): the page's next save sends
	// it back as If-Match. Set before serving, so a conditional GET is judged
	// by it in both tiers (ServeContent, serveGzipTier).
	w.Header().Set("ETag", fileETag(info))
	// NEVER A 304 BY DATE here. A copy the browser cached before the tag
	// revalidates by If-Modified-Since alone; after a change inside that
	// second (a restore, a server write) a 304 would hand out the CURRENT
	// file's tag for the OLD body it keeps, and its next save - If-Match with
	// that tag - would pass over the change. Without If-None-Match the file
	// goes out whole: the browser gets the bytes the tag names. Static assets
	// and sites have no tag and keep their 304 by date.
	if r.Header.Get("If-None-Match") == "" {
		r.Header.Del("If-Modified-Since")
	}
	// NO .gz SIDECAR here: a user's own "foo.txt.gz" must stay a file. Only the
	// static apps use sidecars.
	serveFileFrom(w, r, file, ctype, info)
}

// scriptable reports a Content-Type a browser runs script in when it opens it
// as a page: HTML, and any XML - SVG, XHTML, a plain .xml that holds XHTML.
// Never a PDF: Chrome will not show one under a sandbox.
func scriptable(ctype string) bool {
	mt := strings.ToLower(strings.TrimSpace(strings.SplitN(ctype, ";", 2)[0]))
	return mt == "text/html" || strings.Contains(mt, "xml")
}

// filesListDir answers ?dir=<path>, and ?dir=<path>&recursive=1.
//
// The recursive GET /api/files still works unchanged; this is the cheap call
// the Drive tree (expand-on-click) and the Photos app should use, so opening one
// folder never ships the whole tree (~700 KB once there are thousands of
// photos).
//
// The recursive form is what the Music app wants: every audio file under the
// chosen folder, subfolders included, in one call. It is NOT offered on the
// virtual root - callers that want the whole root already have plain
// GET /api/files.
func (s *Server) filesListDir(w http.ResponseWriter, r *http.Request, role, user string, q Query) {
	rel := strings.Trim(q.Get("dir"), "/")
	recursive := isTrue(q.Get("recursive"))

	var nodes []Node
	switch {
	case rel == "":
		if recursive {
			sendError(w, r, http.StatusBadRequest,
				"recursive necesita ?dir= distinto de la raíz")
			return
		}
		nodes = s.rootChildren(role, user)

	case rel == "shared" && role != "admin":
		// The "Compartido conmigo" folder exists only in shares.go - there is no
		// such directory on disk for ResolvePath to find.
		if recursive {
			if node := s.tree.SharedNode(user, false); node != nil {
				nodes = node.Nodes
			} else {
				nodes = []Node{}
			}
		} else {
			nodes = s.shares.RootNodes(user)
		}

	default:
		target, ok := s.users.Resolve(role, user, rel)
		if !ok || s.inHomeDir(target.Abs, asstOwnDir) { // the Assistant keys: never listed
			sendError(w, r, http.StatusForbidden, "forbidden")
			return
		}
		// Through the sandbox, not by path: a home the admin moved under
		// this request is 503 (sendMissing), never an empty-looking 404.
		info, err := target.Stat()
		if err != nil {
			sendMissing(w, r, err, "no such folder")
			return
		}
		if !info.IsDir() {
			sendError(w, r, http.StatusNotFound, "no such folder")
			return
		}
		if recursive {
			nodes = BuildTree(target.Abs, rel, false).Nodes
		} else {
			nodes = ListChildren(target.Abs, rel)
		}
	}

	// Shortcuts: only for Drive (&links=1), one level, and never in a share.
	if IsSharedPath(rel) || recursive {
		nodes = dropLinks(nodes)
	} else {
		nodes = s.withLinks(role, user, q, nodes)
	}
	sendJSON(w, r, http.StatusOK, map[string]any{
		"path": rel, "role": role, "user": user, "nodes": nodes,
	})
}

// withLinks is a one-level answer as the caller asked it: its shortcuts
// resolved for Drive (&links=1), else left out (links.go).
func (s *Server) withLinks(role, user string, q Query, nodes []Node) []Node {
	if isTrue(q.Get("links")) {
		return s.resolveLinks(role, user, nodes)
	}
	return dropLinks(nodes)
}

// rootChildren is the virtual root listed ONE level deep: the admin sees the
// base dir's children, a regular user sees their data/ and files/ folders -
// whichever exist - plus the virtual "shared" one.
func (s *Server) rootChildren(role, user string) []Node {
	if role == "admin" {
		return ListChildren(s.cfg.BaseDir, "")
	}
	out := []Node{}
	for _, sub := range []string{"data", "files"} {
		p := filepath.Join(s.cfg.HomesDir, user, sub)
		if info, err := os.Stat(p); err == nil && info.IsDir() {
			out = append(out, Node{Path: sub, Nodes: []Node{}})
		}
	}
	if s.shares.HasAny(user) {
		out = append(out, Node{Path: "shared", Nodes: []Node{}})
	}
	return out
}

// searchRoots are the (directory, prefix) pairs ?find= and ?search= walk. For
// a regular user that is files/ only: Drive never shows the data/ folder (the
// apps' own files), and walking it first let its photo thumbnails fill the
// searchLimit, so a search for images came back with nothing to show.
func (s *Server) searchRoots(role, user string) []SearchRoot {
	if role == "admin" {
		return []SearchRoot{{Dir: s.cfg.BaseDir, Prefix: ""}}
	}
	p := filepath.Join(s.cfg.HomesDir, user, "files")
	if info, err := os.Stat(p); err == nil && info.IsDir() {
		return []SearchRoot{{Dir: p, Prefix: "files"}}
	}
	return []SearchRoot{}
}

// searchRootsIn is searchRoots, or - with ?in=<folder> - that one folder and
// everything under it (Drive searches the folder it shows). The folder goes
// through Resolve like any listing, so ?in= reaches nothing ?dir= cannot.
func (s *Server) searchRootsIn(w http.ResponseWriter, r *http.Request, role, user string, q Query) ([]SearchRoot, bool) {
	in := strings.Trim(q.Get("in"), "/")
	if in == "" {
		return s.searchRoots(role, user), true
	}
	target, ok := s.users.Resolve(role, user, in)
	if !ok || s.inHomeDir(target.Abs, asstOwnDir) { // the Assistant keys: never searched
		sendError(w, r, http.StatusForbidden, "forbidden")
		return nil, false
	}
	info, err := target.Stat()
	if err != nil {
		sendMissing(w, r, err, "no such folder")
		return nil, false
	}
	if !info.IsDir() {
		sendError(w, r, http.StatusNotFound, "no such folder")
		return nil, false
	}
	return []SearchRoot{{Dir: target.Abs, Prefix: in}}, true
}

// -----------------------------------------------------------------------------
// disk usage
// -----------------------------------------------------------------------------

// filesStat answers ?stat=disk.
//
// "trash" is the bytes the papelera is holding. They are part of "used", so
// emptying it is the quickest way to make room, and the apps offer exactly that
// when an upload does not fit. "user" is the caller's own name: the "space
// almost full" warning remembers per account that it has been shown.
func (s *Server) filesStat(w http.ResponseWriter, r *http.Request, role, user string) {
	held := s.trash.Size(role, user)

	var quota *int64
	if role != "admin" {
		quota = s.users.UserQuotaBytes(user)
	}
	if quota == nil { // admin, or no quota set: the real disk
		total, free := diskUsage(s.cfg.BaseDir)
		sendJSON(w, r, http.StatusOK,
			map[string]any{"total": total, "usable": free, "trash": held, "user": user})
		return
	}
	used := s.users.UserUsageBytes(user)
	usable := *quota - used
	if usable < 0 {
		usable = 0
	}
	sendJSON(w, r, http.StatusOK,
		map[string]any{"total": *quota, "usable": usable, "trash": held, "user": user})
}

// diskUsage is shutil.disk_usage: (total bytes, bytes free to a non-root user).
//
// java: syscall.Statfs is Linux-specific, which this server has always been -
// it is deployed to one Ubuntu VPS and run on one Ubuntu laptop. Bavail rather
// than Bfree is the right field: Bfree counts the blocks reserved for root,
// which nobody here can actually use.
func diskUsage(path string) (int64, int64) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return 0, 0
	}
	return int64(st.Blocks) * st.Bsize, int64(st.Bavail) * st.Bsize
}

// -----------------------------------------------------------------------------
// mkdir, move, delete
// -----------------------------------------------------------------------------

func (s *Server) filesMkdir(w http.ResponseWriter, r *http.Request, role, user string, q Query) {
	name := q.Get("name")
	parent := q.Get("parent")
	rel := name
	if parent != "" {
		rel = strings.Trim(parent+"/"+name, "/")
	}

	target, ok := s.users.Resolve(role, user, rel)
	// "add" lends you the folder to drop files in, not to reshape; data/chat
	// and data/mail belong to their servers (isServerData).
	if !ok || !target.Writable || IsSharedPath(rel) || s.isServerData(target.Abs) || s.isAccountFile(target.Abs) {
		sendError(w, r, http.StatusForbidden, "forbidden")
		return
	}
	if err := target.MkdirAll(); err != nil {
		sendError(w, r, http.StatusInternalServerError, "no se pudo crear la carpeta")
		return
	}
	sendJSON(w, r, http.StatusCreated, map[string]string{"message": "directory created"})
}

func (s *Server) filesMove(w http.ResponseWriter, r *http.Request, role, user string, q Query) {
	oldRel, newRel := q.Get("old"), q.Get("new")
	src, srcOK := s.users.Resolve(role, user, oldRel)
	dst, dstOK := s.users.Resolve(role, user, newRel)
	if !srcOK || !dstOK || !src.Writable || !dst.Writable {
		sendError(w, r, http.StatusForbidden, "forbidden")
		return
	}
	// Nothing shared is ever renamed or moved, in or out: an "add" grant only
	// ever GROWS the folder.
	if IsSharedPath(oldRel) || IsSharedPath(newRel) {
		sendError(w, r, http.StatusForbidden, "no se puede mover nada compartido")
		return
	}
	if s.isStructuralDir(role, user, src.Abs) || s.isStructuralDir(role, user, dst.Abs) {
		sendError(w, r, http.StatusForbidden, "no se puede mover esa carpeta")
		return
	}
	// os.Root renames only inside ONE root. Nothing allowed above can differ -
	// data/ and files/ share the home, the admin has the base - so this only
	// writes the assumption down.
	if src.Root != dst.Root {
		sendError(w, r, http.StatusForbidden, "forbidden")
		return
	}
	if _, err := src.Lstat(); err != nil {
		sendMissing(w, r, err, "source not found") // 503 when the home moved under it
		return
	}
	// Never let a move land on top of something already there: rename would
	// delete it outright, with no trip through the papelera. (sameResolved
	// guards a pure case-change on a case-insensitive filesystem, where src and
	// dst are the same inode.)
	const taken = "ya existe un archivo o carpeta con ese nombre en el destino"
	caseOnly := sameResolved(src, dst)
	if dst.Exists() && !caseOnly {
		sendError(w, r, http.StatusConflict, taken)
		return
	}

	dst.MkdirParent()
	// The check above is not enough on its own: a file saved or uploaded to
	// dst a moment after it would be replaced by a plain rename (D10). Only a
	// case-only rename - one file under two spellings - renames plainly.
	// The source's upload stripe: a save of it cannot land between the
	// link and the unlink of renameNoReplace and be unlinked with it.
	unlock := lockPath(src.Abs)
	var err error
	if caseOnly {
		err = renameResolved(src, dst)
	} else {
		err = renameResolvedNoReplace(src, dst)
	}
	unlock()
	if errors.Is(err, fs.ErrExist) {
		sendError(w, r, http.StatusConflict, taken)
		return
	}
	if err != nil {
		sendError(w, r, http.StatusInternalServerError, "no se pudo mover")
		return
	}
	// What the owner lent (shares, public trip links) goes with it (S2-#7).
	if owner, from, to := s.movedInHome(role, user, oldRel, newRel); owner != "" {
		s.shares.MoveRoot(owner, from, to)
	}
	if role == "admin" { // may have crossed from one home to another
		for _, owner := range []string{s.users.HomeOwner(src.Abs), s.users.HomeOwner(dst.Abs)} {
			if owner != "" {
				s.users.ForgetUsage(owner)
			}
		}
	}
	sendJSON(w, r, http.StatusOK, map[string]string{"message": "moved"})
}

// movedInHome turns a move's two API paths into the home owner and the two
// home-relative paths grants are keyed by. A user's paths already are; the
// admin's carry "homes/<owner>/" in front, and a move from one home to another
// takes nothing lent along (the grant belongs to the first owner). "" when
// there is no one owner.
func (s *Server) movedInHome(role, user, oldRel, newRel string) (owner, from, to string) {
	if role != "admin" {
		return user, oldRel, newRel
	}
	a, b := splitPath(oldRel), splitPath(newRel)
	if len(a) < 3 || len(b) < 3 || a[0] != "homes" || b[0] != "homes" || a[1] != b[1] {
		return "", "", ""
	}
	return a[1], strings.Join(a[2:], "/"), strings.Join(b[2:], "/")
}

// filesDelete moves paths to the trash can, or - with &purge=1 - really deletes
// them.
//
// ONE `paths=` PARAMETER PER PATH, never one string joined by a separator: a
// filename may legally contain any character except "/", so any separator we
// picked would eventually appear inside a real name and split it into two bogus
// paths (a ";" in a name used to trash a SIBLING and report success).
//
// &purge=1 is only for a regular user's own data/ tree: the app-owned sidecars
// (scan caches, Photos thumbnails) that Drive never shows and an app can
// rebuild. Trashing those would just fill the papelera with noise.
func (s *Server) filesDelete(w http.ResponseWriter, r *http.Request, role, user string, q Query) {
	targets := q.All("paths")
	if len(targets) == 0 {
		targets = q.All("file") // the legacy ?file=
	}
	if len(targets) == 0 {
		sendError(w, r, http.StatusBadRequest, "no paths")
		return
	}
	purge := isTrue(q.Get("purge"))
	if purge && role != "user" {
		sendError(w, r, http.StatusForbidden, "purge solo para los datos de un usuario")
		return
	}

	// Resolve and vet EVERYTHING first, so one bad path never leaves the batch
	// half-trashed.
	type job struct {
		rel string
		p   Resolved
	}
	resolved := make([]job, 0, len(targets))
	for _, rel := range targets {
		target, ok := s.users.Resolve(role, user, rel)
		if !ok || !target.Writable || s.isStructuralDir(role, user, target.Abs) {
			sendError(w, r, http.StatusForbidden, "forbidden: "+rel)
			return
		}
		// Even on an "add" grant: you put photos in, you never take any out -
		// not your own, and certainly not the owner's. Deleting would also fill
		// THEIR papelera, which they alone can empty.
		if IsSharedPath(rel) {
			sendError(w, r, http.StatusForbidden, "no puedes borrar nada compartido: "+rel)
			return
		}
		if purge {
			parts := splitPath(rel)
			if len(parts) == 0 || parts[0] != "data" {
				sendError(w, r, http.StatusForbidden, "purge solo bajo data/: "+rel)
				return
			}
			// Inside data/, only what an app can make again: the Photos
			// thumbnails, the one thing any app purges. tasks.json,
			// calendar.ics, contacts.vcf and the trips live in data/ too, and
			// one wrong path from an app must never erase them with no
			// papelera. Asked of the RESOLVED path, so a symlink named
			// "thumbs" cannot lead back to them.
			if !isPurgeable(target.Rel) {
				sendError(w, r, http.StatusForbidden, "purge solo para miniaturas: "+rel)
				return
			}
		}
		resolved = append(resolved, job{rel, target})
	}

	done := 0
	ids := []string{}    // the bin entry of each item trashed, so an app's Undo can restore it
	failed := []string{} // the items the bin could not take, or a purge delete (they stay put)
	damaged := false     // ...because the bin's index cannot be read
	for _, j := range resolved {
		info, err := j.p.Lstat()
		if errors.Is(err, errRootGone) {
			// The home moved under the request: not "already gone" - it
			// is still there, in the renamed home, and stays unbinned.
			failed = append(failed, j.rel)
			continue
		}
		if err != nil {
			continue
		}
		owner := s.users.HomeOwner(j.p.Abs)
		var freed int64

		if purge {
			// Files only (a sidecar is always a file); a folder would need a
			// recursive delete and nothing in the apps asks for that.
			if !info.Mode().IsRegular() {
				continue
			}
			freed = info.Size()
			if err := j.p.Remove(); err != nil {
				// Not deleted: never answered "purged". A file gone since
				// the look is simply gone - but not one whose home moved
				// under the request (errRootGone reads as "not there" too):
				// it is still in the renamed home.
				if errors.Is(err, errRootGone) || !errors.Is(err, fs.ErrNotExist) {
					failed = append(failed, j.rel)
				}
				continue
			}
		} else {
			// Into the papelera. For a regular user that trash sits inside their
			// own home, so the bytes still count and the cached figure stays
			// exactly as it is - only Trash.Purge frees space. The ADMIN trash is
			// <base>/.trash, outside every home, so an admin trashing someone's
			// file really does shrink that home: re-measure it.
			id, err := s.trash.MoveIn(role, user, j.p, j.rel)
			if err != nil {
				// Not binned: it stays where it is. Never answered as binned -
				// an app that replaces a file after "trashed" would then write
				// over one that has no copy in the bin (F2).
				failed = append(failed, j.rel)
				damaged = damaged || errors.Is(err, errTrashDamaged)
				continue
			}
			ids = append(ids, id)
			// What the owner lent of it goes into the bin with it (T10).
			if gOwner, rel, _ := s.movedInHome(role, user, j.rel, j.rel); gOwner != "" {
				s.shares.Park(gOwner, rel, id)
			}
			if role == "admin" && owner != "" {
				s.users.ForgetUsage(owner)
			}
		}
		done++
		if owner != "" && freed > 0 {
			s.users.AdjustUsage(owner, -freed)
		}
	}

	if len(failed) > 0 {
		// An error, with what DID go to the bin (its ids, for an Undo) and
		// what did not: those stay in their folders. A purge too: what it
		// could not delete is never answered "purged".
		msg := "no se pudo llevar a la papelera: " + strings.Join(failed, ", ")
		if purge {
			msg = "no se pudo borrar: " + strings.Join(failed, ", ")
		} else if damaged {
			msg = errTrashText
		}
		sendJSON(w, r, http.StatusInternalServerError,
			map[string]any{"error": msg, "count": done, "ids": ids, "failed": failed})
		return
	}
	if purge {
		sendJSON(w, r, http.StatusOK, map[string]any{"message": "purged", "count": done})
		return
	}
	sendJSON(w, r, http.StatusOK, map[string]any{"message": "trashed", "count": done, "ids": ids})
}

// -----------------------------------------------------------------------------
// the trash routes
// -----------------------------------------------------------------------------

// errTrashText answers any bin operation refused because the bin's index.json
// cannot be read (errTrashDamaged): what it was asked to move, list or delete
// stays as it was.
const errTrashText = "la papelera está dañada: no se ha hecho nada (avisa al administrador)"

func (s *Server) filesTrash(w http.ResponseWriter, r *http.Request, role, user string, q Query) {
	mode := q.Get("trash")
	// The ids of a trash operation DO travel joined by ";" - unlike ?paths=,
	// because an entryId is server-made and can only be digits, a dash and hex.
	ids := []string{}
	for _, id := range strings.Split(q.Get("ids"), ";") {
		if id != "" {
			ids = append(ids, id)
		}
	}

	switch {
	case r.Method == http.MethodGet && mode == "list":
		items, err := s.trash.List(role, user)
		if err != nil {
			sendError(w, r, http.StatusInternalServerError, errTrashText)
			return
		}
		sendJSON(w, r, http.StatusOK, map[string]any{"items": items})

	case mode == "days":
		var def *int
		s.cfg.Read(func(c *ServerConfig) { def = c.TrashDays })
		s.daysSetting(w, r, role, user, q, intOr(def, s.cfg.TrashDays),
			s.users.UserTrashDays, s.users.SetUserTrashDays)

	case r.Method == http.MethodPost && mode == "restore":
		renamed, err := s.trash.Restore(role, user, ids)
		if err != nil {
			sendError(w, r, http.StatusInternalServerError, errTrashText)
			return
		}
		// A user's own trash lives INSIDE their home, so restoring from it moves
		// no total: the bytes already counted. The admin trash is <base>/.trash,
		// outside every home, so a restore from there adds bytes to whichever
		// home the file lands in - and we cannot tell which from here, so drop
		// every cached figure.
		if role == "admin" {
			s.users.ForgetUsage("")
		}
		sendJSON(w, r, http.StatusOK,
			map[string]any{"message": "restored", "renamed": renamed})

	case r.Method == http.MethodPost && mode == "empty":
		// &ids=: empty only the items the user was shown and confirmed - one
		// deleted on another device after that look (a phone's Undo toast
		// still up) stays in the bin (G4). An empty list purges nothing - so
		// presence is read off the raw query, where a blank "ids=" still
		// counts. No ids parameter at all is an older page: the whole bin.
		var wanted []string
		if _, sent := r.URL.Query()["ids"]; sent {
			wanted = ids
		}
		n, err := s.trash.Purge(role, user, wanted)
		if err != nil {
			sendError(w, r, http.StatusInternalServerError, errTrashText)
			return
		}
		sendJSON(w, r, http.StatusOK, map[string]any{"message": "emptied", "count": n})

	case r.Method == http.MethodDelete:
		n, err := s.trash.Purge(role, user, ids)
		if err != nil {
			sendError(w, r, http.StatusInternalServerError, errTrashText)
			return
		}
		sendJSON(w, r, http.StatusOK, map[string]any{"message": "purged", "count": n})

	default:
		sendError(w, r, http.StatusBadRequest, "bad trash request")
	}
}

// daysSetting is the shared body of ?trash=days and ?tripdays=1.
//
// GET answers {"days", "default"} - the admin sees the server-wide default, a
// user their own value or the default when unset. POST &value=N stores it.
//
// java: `getter` and `setter` are FUNCTION VALUES, so the branch logic exists
// once for two settings. Java would need an interface or a pair of lambdas;
// here the call sites pass methods directly.
func (s *Server) daysSetting(w http.ResponseWriter, r *http.Request, role, user string,
	q Query, def int, getter func(string) *int, setter func(string, string, string) (int, bool)) {

	switch r.Method {
	case http.MethodGet:
		days := def
		if role != "admin" {
			if cur := getter(user); cur != nil {
				days = *cur
			}
		}
		sendJSON(w, r, http.StatusOK, map[string]int{"days": days, "default": def})

	case http.MethodPost:
		stored, ok := setter(role, user, q.Get("value"))
		if !ok && role == "user" && s.users.ConfigDamaged(user) {
			sendError(w, r, http.StatusInternalServerError, errAccountDamaged) // never written over (F1)
			return
		}
		if !ok {
			sendError(w, r, http.StatusBadRequest, "valor no válido")
			return
		}
		sendJSON(w, r, http.StatusOK, map[string]any{"message": "ok", "days": stored})

	default:
		sendError(w, r, http.StatusBadRequest, "use GET o POST")
	}
}

// -----------------------------------------------------------------------------
// the structural-folder guard
// -----------------------------------------------------------------------------

// isStructuralDir reports a path that must NEVER be renamed or trashed through
// the file API: a virtual root (data/ or files/), or - for the admin - the base
// directory, homes/ and every user home, config/ and everything in it, and the
// whole of apps/.
//
// Deleting one of these wipes an account, unlocks the admin panel, or takes the
// apps offline; an admin deletes a user through the admin panel, not the file
// API.
//
// The admin's Drive is rooted at the base directory, so all of this really is
// one click and one Delete away - the guard has to cover the CONTENTS of these
// folders, not just the folders themselves:
//
//	apps/**              arrives only by deploy.sh rsync; no app ever writes
//	                     there. Trashing apps/shared/ui.js breaks all the apps
//	                     at once, Drive included - so nothing could undo it.
//	                     (Only when apps_dir is unset: an install puts the
//	                     apps outside the base dir, out of the Drive.)
//	config/*             server.json holds the admin account; without it the
//	                     admin panel opens with NO login at all. shares.json
//	                     holds every grant.
//	homes/<u>/{data,files}
//	                     one of these IS that account's whole content.
//	homes/<u>/data/config.json
//	                     IS the account: its password and quota. Gone, the
//	                     user cannot sign in - not even to restore it.
//
// The last one is a FILE, and a user is also refused a plain overwrite of it -
// see isProtectedFile.
func (s *Server) isStructuralDir(role, user, target string) bool {
	if target == "" {
		return false
	}
	t, err := resolveExisting(target)
	if err != nil {
		return true // cannot tell -> refuse, the safe default
	}
	if s.isAccountFile(t) || s.isServerData(t) {
		return true // for the admin as much as for the user
	}

	if role != "admin" {
		home, err := resolveExisting(filepath.Join(s.cfg.HomesDir, user))
		if err != nil {
			return true
		}
		return t == home ||
			t == filepath.Join(home, "data") ||
			t == filepath.Join(home, "files")
	}

	base, _ := resolveExisting(s.cfg.BaseDir)
	apps, _ := resolveExisting(s.cfg.AppsDir)
	homes, _ := resolveExisting(s.cfg.HomesDir)
	config, _ := resolveExisting(s.cfg.ConfigDir)

	if t == base || t == apps || t == homes || t == config {
		return true
	}
	if apps != "" && isInside(apps, t) {
		return true // anywhere inside apps/, at any depth
	}
	if filepath.Dir(t) == config {
		return true // config/server.json, config/shares.json, config/vapid.json
	}
	parent := filepath.Dir(t)
	if filepath.Dir(parent) == homes {
		if name := filepath.Base(t); name == "data" || name == "files" {
			return true
		}
	}
	// A whole user home - homes/<name>, a DIRECT child of homes/.
	return parent == homes
}

// isAccountFile is homes/<someone>/data/config.json - the file that IS an
// account - or data/passkeys.json, its sign-in passkeys (login_passkey.go):
// a session alone must never add a way in. `t` must already be resolved.
func (s *Server) isAccountFile(t string) bool {
	homes, err := resolveExisting(s.cfg.HomesDir)
	if err != nil {
		return false
	}
	data := filepath.Dir(t)
	base := filepath.Base(t)
	return (base == "config.json" || base == "passkeys.json") && filepath.Base(data) == "data" &&
		filepath.Dir(filepath.Dir(data)) == homes
}

// isProtectedFile is a file the file API must not even REPLACE: a user's own
// config.json (a user who could write it could lift their own quota), and
// every file directly in config/. The admin panel is the way to change them.
// `t` must already be resolved.
//
// The admin is refused an account's config.json too (B5): the server rewrites
// that file itself (password, language, time zone - even the launcher's
// automatic one) under its own lock, so a copy saved from Text or Drive races
// it - the admin's edit or the person's new password is silently undone - and
// one stray comma there is a damaged account (F1).
func (s *Server) isProtectedFile(role, t string) bool {
	return s.isAccountFile(t) || s.isServerData(t) || s.isServerConfig(t)
}

// isServerConfig is config/<anything> - server.json, shares.json, mail.key,
// turn_secret... - the same rule isStructuralDir applies to move and delete.
// The server reads them once and keeps them in memory, so a copy PUT from
// Drive is never seen, and the next save from the admin panel writes the old
// one back over it; a key replaced under a running server breaks what it
// signs. `t` need not exist yet: a new file there is refused too.
func (s *Server) isServerConfig(t string) bool {
	dir, err := resolveExisting(filepath.Dir(t))
	if err != nil {
		return false
	}
	config, err := resolveExisting(s.cfg.ConfigDir)
	return err == nil && dir == config
}

// inConfig is config/ itself or anything at any depth inside it (G1): the
// file API must never READ there either. It holds what a session alone must
// not get - the SSH tab's setup code and authenticator secret, mail.key,
// sessions.json, the app signing key. The admin panel is the way in.
// Also a home's data/assistant/own (asstOwnDir): the Assistant keys.
// `t` must already be resolved.
func (s *Server) inConfig(t string) bool {
	config, err := resolveExisting(s.cfg.ConfigDir)
	return err == nil && t != "" && (isInside(config, t) || s.inHomeDir(t, asstOwnDir))
}

// asstOwnDir holds a user's own Assistant model and keys (own/key, own/
// search-key, assistant_store.go): the server alone reads and writes it; the
// app's ⚙ is the way in (/api/assistant/own), never shows a key.
var asstOwnDir = []string{"data", "assistant", "own"}

// inHomeDir: t is the folder sub (from the home) of some home, or inside it.
// `t` must already be resolved.
func (s *Server) inHomeDir(t string, sub []string) bool {
	owner := homeOwner(s.cfg.HomesDir, t)
	if owner == "" {
		return false
	}
	home, err := resolveExisting(filepath.Join(s.cfg.HomesDir, owner))
	if err != nil {
		return false
	}
	return isInside(filepath.Join(append([]string{home}, sub...)...), t)
}

// isServerData is anything under homes/<someone>/data/chat or data/mail: the
// Chat and eMail servers keep it in memory and write it themselves (chat.go,
// mail.go), so a copy written, moved or trashed from Drive would only be
// overwritten - or lose a conversation, or an account. Also data/assistant/own
// (asstOwnDir): a key put there from Drive would be sent to a model; and
// data/assistant itself, so moving or binning it never carries the keys out
// to where they can be read. `t` must already be resolved.
func (s *Server) isServerData(t string) bool {
	owner := homeOwner(s.cfg.HomesDir, t)
	if owner == "" {
		return false
	}
	home, err := resolveExisting(filepath.Join(s.cfg.HomesDir, owner))
	if err != nil {
		return false
	}
	if asst := filepath.Join(home, "data", "assistant"); t == asst || isInside(filepath.Join(home, filepath.Join(asstOwnDir...)), t) {
		return true
	}
	for _, app := range []string{"chat", "mail"} {
		dir := filepath.Join(home, "data", app)
		if t == dir || isInside(dir, t) {
			return true
		}
	}
	return false
}

// purgeable is the one folder whose files may be deleted for good, skipping
// the papelera: derived data an app makes again on its own.
var purgeable = []string{"data", "photos", "thumbs"}

// isPurgeable reports a path (relative to the user's home) strictly inside
// that folder.
func isPurgeable(rel string) bool {
	parts := strings.Split(filepath.ToSlash(rel), "/")
	if len(parts) <= len(purgeable) {
		return false
	}
	for i, seg := range purgeable {
		if parts[i] != seg {
			return false
		}
	}
	return true
}

// -----------------------------------------------------------------------------
// small helpers
// -----------------------------------------------------------------------------

func pathExists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

// isTrue is the "1" / "true" query flag the apps send.
func isTrue(v string) bool { return v == "1" || v == "true" }
