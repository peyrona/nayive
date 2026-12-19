package main

// =============================================================================
// assistant_photos.go - the Assistant's tools over the user's photos. READ ONLY.
// =============================================================================
//
// Level 1: the model never sees a picture. A tool answers from what Nayive
// knows ABOUT each photo - its path, size, the day it was taken, where (GPS)
// and the user's note - so only those go to the model.
//
// Which photos: the Photos app's folder (data/photos/config.json "folder";
// files/ when not set) and all below it - pictures and videos, as Photos
// lists them. Never an album lent by somebody else, a shortcut or the bin.
//
// When and where, in this order:
//  1. Photos' own cache, data/photos/scan-cache.json, while the entry still
//     describes the file (same size and mtime) - as publicPhotos does
//     (api_public.go).
//  2. A JPEG or HEIC not in it (a folder never opened in Photos): its EXIF is
//     read here (readPhotoMeta) and remembered IN MEMORY only. That reading
//     stops after asstExifBudget; what was left is counted as "unread" and
//     the next call goes on from there.
//  3. No camera date: the file's own date, marked file_date.
//
// Nothing is written: not Photos' cache, not a note, not a photo.

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"math"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	asstPhotosMax   = 200000           // photos looked at, at most
	asstPhotoRows   = 30               // photos listed in one answer
	asstPhotoDirs   = 15               // folders counted in one answer
	asstDupGroups   = 20               // groups of repeated photos in one answer
	asstExifBudget  = 15 * time.Second // of asstToolMax: reading EXIF not in Photos' cache
	asstExifWorkers = 8
	asstExifKept    = 300000 // entries the in-memory EXIF cache may hold
)

// What Photos lists (photos/index.html: IMG_EXT, HEIC_EXT, VIDEO_EXT).
var (
	asstPictureExt = map[string]bool{".jpg": true, ".jpeg": true, ".png": true, ".gif": true, ".webp": true,
		".bmp": true, ".avif": true, ".heic": true, ".heif": true}
	asstVideoExt = map[string]bool{".mp4": true, ".m4v": true, ".webm": true, ".ogv": true, ".mov": true}
)

type asstPhoto struct {
	Path     string
	Size     int64
	MTime    int64
	Taken    string // "2006-01-02 15:04:05", the camera's wall time; else the file's date
	FileDate bool   // Taken is the file's date: the camera wrote none
	HasGPS   bool
	Lat, Lon float64
	Note     string
	Video    bool
	Unread   bool // its EXIF was not read in time: date and position not known yet
}

// The EXIF read here, kept in memory while the file stays as it was.
type asstExifHit struct {
	size, mtime int64
	meta        jpegMeta
}

var (
	asstExifMu sync.Mutex
	asstExif   = map[string]asstExifHit{}
)

// asstTaken is a camera date ("2006:01:02 15:04:05") as "2006-01-02 15:04:05",
// or "" when it is none (a zeroed one, as Photos' exifTime refuses).
func asstTaken(dt string) string {
	if len(dt) < 19 {
		return ""
	}
	t, err := time.Parse("2006:01:02 15:04:05", dt[:10]+" "+dt[11:19])
	if err != nil || t.Year() < 1900 {
		return ""
	}
	return t.Format("2006-01-02 15:04:05")
}

// asstPhotoRoot is the folder the photo tools walk: `folder` when the model
// names one, else the Photos app's own. Only the user's Drive (files/...).
func asstPhotoRoot(s *Server, user, folder string) (string, Resolved, error) {
	root := "files"
	if folder = strings.TrimSpace(folder); folder != "" {
		root = path.Clean("/" + folder)[1:]
		if root != "files" && !strings.HasPrefix(root, "files/") {
			return "", Resolved{}, errors.New("only folders of Drive (files/...)")
		}
	} else {
		var cfg struct {
			Folder string `json:"folder"`
		}
		if p := s.ownerFile(user, []string{"data", "photos", "config.json"}); p != "" {
			loadJSONFile(p, &cfg)
		}
		if f := path.Clean("/" + cfg.Folder)[1:]; strings.HasPrefix(f, "files/") {
			root = f
		}
	}
	target, ok := s.users.Resolve("user", user, root)
	if !ok || s.inConfig(target.Abs) {
		return "", Resolved{}, errors.New("no such folder")
	}
	if info, err := os.Stat(target.Abs); err != nil || !info.IsDir() {
		return "", Resolved{}, errors.New("no such folder")
	}
	return root, target, nil
}

// asstPhotoList is every photo and video under the folder, with what is known
// about each, and how many could not be read in time.
func asstPhotoList(ctx context.Context, s *Server, user, folder string) (string, []asstPhoto, int, error) {
	root, target, err := asstPhotoRoot(s, user, folder)
	if err != nil {
		return "", nil, 0, err
	}
	nodes, _ := SearchBy([]SearchRoot{{Dir: target.Abs, Prefix: root}}, asstPhotosMax, func(name string, d fs.DirEntry) bool {
		ext := strings.ToLower(filepath.Ext(name))
		return !d.IsDir() && (asstPictureExt[ext] || asstVideoExt[ext])
	})

	loc := Location(s.users.UserTZ("user", user))
	if loc == nil {
		loc = time.Local // no zone set: the server's, as Assistant.userLoc
	}
	scan := readJSONMap(s.ownerFile(user, []string{"data", "photos", "scan-cache.json"}))
	notes := readJSONMap(s.ownerFile(user, []string{"data", "photos", "comments.json"}))

	photos := make([]asstPhoto, 0, len(nodes))
	var todo []int // photos whose EXIF is not in Photos' cache
	for _, n := range nodes {
		if n.Size == nil || n.MTime == nil {
			continue
		}
		ext := strings.ToLower(filepath.Ext(n.Path))
		p := asstPhoto{Path: n.Path, Size: *n.Size, MTime: *n.MTime, Video: asstVideoExt[ext]}
		if raw, ok := notes[n.Path]; ok {
			json.Unmarshal(raw, &p.Note) // a note that is not a string is no note
		}
		var e struct {
			Size  float64  `json:"size"`
			MTime float64  `json:"mtime"`
			TS    float64  `json:"ts"`
			DT    string   `json:"dt"`
			Lat   *float64 `json:"lat"`
			Lon   *float64 `json:"lon"`
		}
		hit := false
		if raw, ok := scan[n.Path]; ok && json.Unmarshal(raw, &e) == nil &&
			int64(e.Size) == p.Size && int64(e.MTime) == p.MTime {
			hit = true
			// the camera's wall time first, as Photos does (scanExif)
			if p.Taken = asstTaken(e.DT); p.Taken == "" && e.TS > 0 {
				p.Taken = time.UnixMilli(int64(e.TS)).In(loc).Format("2006-01-02 15:04:05")
			}
			if e.Lat != nil && e.Lon != nil && validLatLon(*e.Lat, *e.Lon) {
				p.HasGPS, p.Lat, p.Lon = true, *e.Lat, *e.Lon
			}
		}
		photos = append(photos, p)
		if !hit && isPhotoName(n.Path) {
			todo = append(todo, len(photos)-1)
		}
	}

	// EXIF of the rest, a few at a time, until the budget ends.
	var unread atomic.Int64
	deadline := time.Now().Add(asstExifBudget)
	jobs := make(chan int)
	var wg sync.WaitGroup
	for range asstExifWorkers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range jobs {
				p := &photos[i]
				meta, ok := asstPhotoExif(ctx, s, user, p, deadline)
				if !ok {
					p.Unread = true
					unread.Add(1)
					continue
				}
				p.Taken = asstTaken(meta.Taken)
				if meta.HasGPS && validLatLon(meta.Lat, meta.Lon) {
					p.HasGPS, p.Lat, p.Lon = true, meta.Lat, meta.Lon
				}
			}
		}()
	}
	for _, i := range todo {
		jobs <- i
	}
	close(jobs)
	wg.Wait()

	for i := range photos {
		if photos[i].Taken == "" {
			photos[i].Taken = time.Unix(photos[i].MTime, 0).In(loc).Format("2006-01-02 15:04:05")
			photos[i].FileDate = true
		}
	}
	return root, photos, int(unread.Load()), nil
}

// asstPhotoExif is one photo's EXIF: from memory while the file is the same,
// else read from the file. False: out of time, or the file cannot be opened.
// A file that opens but holds no EXIF is an empty jpegMeta, and is remembered.
func asstPhotoExif(ctx context.Context, s *Server, user string, p *asstPhoto, deadline time.Time) (jpegMeta, bool) {
	key := user + "\x00" + p.Path
	asstExifMu.Lock()
	hit, ok := asstExif[key]
	asstExifMu.Unlock()
	if ok && hit.size == p.Size && hit.mtime == p.MTime {
		return hit.meta, true
	}
	if ctx.Err() != nil || time.Now().After(deadline) {
		return jpegMeta{}, false
	}
	target, ok := s.users.Resolve("user", user, p.Path)
	if !ok {
		return jpegMeta{}, false
	}
	f, info, err := target.OpenRegular()
	if err != nil {
		return jpegMeta{}, false
	}
	defer f.Close()
	meta, _ := readPhotoMeta(f, info.Size()) // unreadable EXIF = none

	asstExifMu.Lock()
	if len(asstExif) >= asstExifKept {
		clear(asstExif)
	}
	asstExif[key] = asstExifHit{size: p.Size, mtime: p.MTime, meta: meta}
	asstExifMu.Unlock()
	return meta, true
}

// asstKm is the distance between two positions, in km (haversine).
func asstKm(lat1, lon1, lat2, lon2 float64) float64 {
	rad := func(d float64) float64 { return d * math.Pi / 180 }
	dLat, dLon := rad(lat2-lat1), rad(lon2-lon1)
	a := math.Sin(dLat/2)*math.Sin(dLat/2) + math.Cos(rad(lat1))*math.Cos(rad(lat2))*math.Sin(dLon/2)*math.Sin(dLon/2)
	return 6371 * 2 * math.Atan2(math.Sqrt(a), math.Sqrt(1-a))
}

func asstDay(s string) (string, error) {
	if s = strings.TrimSpace(s); s == "" {
		return "", nil
	}
	if _, err := time.Parse("2006-01-02", s); err != nil {
		return "", errors.New("a day is written YYYY-MM-DD")
	}
	return s, nil
}

func toolPhotosFind(ctx context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct {
		Query, From, To, Place, Folder, Missing, Sort string
		Km                                            *float64
	}
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	from, err := asstDay(a.From)
	if err != nil {
		return nil, err
	}
	to, err := asstDay(a.To)
	if err != nil {
		return nil, err
	}
	if a.Missing != "" && a.Missing != "date" && a.Missing != "place" {
		return nil, errors.New(`missing is "date" or "place"`)
	}
	if a.Sort != "" && a.Sort != "newest" && a.Sort != "oldest" && a.Sort != "biggest" {
		return nil, errors.New(`sort is "newest", "oldest" or "biggest"`)
	}
	rules := asstRules(a.Query)

	var lat, lon float64
	km, label := 25.0, ""
	if name := strings.TrimSpace(a.Place); name != "" {
		if lat, lon, label, err = asstPlace(ctx, name); err != nil {
			return nil, err
		}
		if a.Km != nil && *a.Km > 0 {
			km = *a.Km
		}
	}

	root, all, unread, err := asstPhotoList(ctx, s, user, a.Folder)
	if err != nil {
		return nil, err
	}

	var found []asstPhoto
	for _, p := range all {
		day := p.Taken[:10]
		if (from != "" && day < from) || (to != "" && day > to) {
			continue
		}
		if label != "" && (!p.HasGPS || asstKm(lat, lon, p.Lat, p.Lon) > km) {
			continue
		}
		// "missing" is about pictures whose EXIF was read: a video carries none
		// here, and an unread one is not known yet.
		if a.Missing != "" && (p.Video || p.Unread) {
			continue
		}
		if (a.Missing == "date" && !p.FileDate) || (a.Missing == "place" && p.HasGPS) {
			continue
		}
		if len(rules) > 0 {
			forms := foldForms(p.Path + " " + p.Note)
			ok := true
			for _, r := range rules {
				ok = ok && r.match(forms)
			}
			if !ok {
				continue
			}
		}
		found = append(found, p)
	}

	sort.SliceStable(found, func(i, j int) bool {
		switch a.Sort {
		case "oldest":
			return found[i].Taken < found[j].Taken
		case "biggest":
			return found[i].Size > found[j].Size
		}
		return found[i].Taken > found[j].Taken
	})

	years := map[string]int{}
	dirs := map[string]int{}
	var bytes int64
	for _, p := range found {
		years[p.Taken[:4]]++
		dirs[path.Dir(p.Path)]++
		bytes += p.Size
	}
	type dirRow struct {
		Folder string `json:"folder"`
		Count  int    `json:"count"`
	}
	folders := make([]dirRow, 0, len(dirs))
	for d, n := range dirs {
		folders = append(folders, dirRow{d, n})
	}
	sort.Slice(folders, func(i, j int) bool {
		if folders[i].Count != folders[j].Count {
			return folders[i].Count > folders[j].Count
		}
		return folders[i].Folder < folders[j].Folder
	})
	moreFolders := len(folders) > asstPhotoDirs
	if moreFolders {
		folders = folders[:asstPhotoDirs]
	}

	type row struct {
		Path     string   `json:"path"`
		Taken    string   `json:"taken"`
		FileDate bool     `json:"file_date,omitempty"`
		Lat      *float64 `json:"lat,omitempty"`
		Lon      *float64 `json:"lon,omitempty"`
		Size     int64    `json:"size"`
		Note     string   `json:"note,omitempty"`
		Video    bool     `json:"video,omitempty"`
	}
	rows := []row{}
	for _, p := range found {
		if len(rows) == asstPhotoRows {
			break
		}
		r := row{Path: p.Path, Taken: p.Taken[:16], FileDate: p.FileDate, Size: p.Size,
			Note: ellipsisAt(p.Note, 120), Video: p.Video}
		if p.HasGPS {
			la, lo := math.Round(p.Lat*1e4)/1e4, math.Round(p.Lon*1e4)/1e4
			r.Lat, r.Lon = &la, &lo
		}
		rows = append(rows, r)
	}

	// A struct, the counts first: a result cut at asstResultMax loses rows of
	// photos, never the totals.
	out := struct {
		Folder      string         `json:"folder"`
		Near        string         `json:"near,omitempty"`
		Total       int            `json:"total"`
		TotalBytes  int64          `json:"total_bytes"`
		Unread      int            `json:"unread,omitempty"`
		More        bool           `json:"more"`
		ByYear      map[string]int `json:"by_year"`
		ByFolder    []dirRow       `json:"by_folder"`
		MoreFolders bool           `json:"more_folders,omitempty"`
		Photos      []row          `json:"photos"`
	}{Folder: root, Total: len(found), TotalBytes: bytes, Unread: unread, More: len(found) > len(rows),
		ByYear: years, ByFolder: folders, MoreFolders: moreFolders, Photos: rows}
	if label != "" {
		out.Near = label + ", within " + strconv.FormatFloat(km, 'f', -1, 64) + " km"
	}
	return out, nil
}

func toolPhotosDuplicates(ctx context.Context, s *Server, user string, raw json.RawMessage) (any, error) {
	var a struct{ Folder string }
	if err := asstArgs(raw, &a); err != nil {
		return nil, err
	}
	root, all, unread, err := asstPhotoList(ctx, s, user, a.Folder)
	if err != nil {
		return nil, err
	}
	type group struct {
		Size  int64    `json:"size"`
		Taken string   `json:"taken"`
		Paths []string `json:"paths"`
	}
	byKey := map[string]*group{}
	for _, p := range all {
		if p.FileDate || p.Unread {
			continue // no camera date: nothing sure to compare
		}
		k := strconv.FormatInt(p.Size, 10) + "|" + p.Taken
		g := byKey[k]
		if g == nil {
			g = &group{Size: p.Size, Taken: p.Taken}
			byKey[k] = g
		}
		g.Paths = append(g.Paths, p.Path)
	}
	groups := []group{}
	var spare int64
	for _, g := range byKey {
		if len(g.Paths) > 1 {
			sort.Strings(g.Paths)
			groups = append(groups, *g)
			spare += g.Size * int64(len(g.Paths)-1)
		}
	}
	sort.Slice(groups, func(i, j int) bool {
		if groups[i].Size != groups[j].Size {
			return groups[i].Size > groups[j].Size
		}
		return groups[i].Paths[0] < groups[j].Paths[0]
	})
	total := len(groups)
	if total > asstDupGroups {
		groups = groups[:asstDupGroups]
	}
	return struct {
		Folder      string  `json:"folder"`
		TotalGroups int     `json:"total_groups"`
		SpareBytes  int64   `json:"spare_bytes"`
		Unread      int     `json:"unread,omitempty"`
		More        bool    `json:"more"`
		Groups      []group `json:"groups"`
	}{root, total, spare, unread, total > len(groups), groups}, nil
}
