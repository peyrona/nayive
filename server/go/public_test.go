package main

// =============================================================================
// Public trip links: what a stranger with the link gets, and what they never do.
// =============================================================================

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"hash/crc32"
	"image"
	"image/png"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

const publicTripDir = "data/trips/portugal-2026"

// LinksByOwner is every public link `user` has made.
func (s *Shares) LinksByOwner(user string) []Grant {
	return s.filter(func(g *Grant) bool { return g.Token != "" && g.Owner == user })
}

// publicFixture is ana's trip: two stages already started, one still to come,
// one switched off, private fields that must never leave, and a photo folder
// with a GPS-tagged JPEG, a PNG, things that are not photos, and a sub-folder.
func publicFixture(t *testing.T, srv *Server) {
	t.Helper()
	home := filepath.Join(srv.cfg.HomesDir, "ana")
	writeJSON := func(rel string, v any) {
		path := filepath.Join(home, rel)
		os.MkdirAll(filepath.Dir(path), 0o755)
		raw, _ := json.Marshal(v)
		if err := os.WriteFile(path, raw, 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	writeFile := func(rel string, data []byte) {
		path := filepath.Join(home, rel)
		os.MkdirAll(filepath.Dir(path), 0o755)
		if err := os.WriteFile(path, data, 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}

	writeTripDates(t, srv, -2, 2)

	photo, _ := gpsJPEG(t)
	writeFile("files/fotos/porto/a.jpg", photo)
	writeFile("files/fotos/porto/b.png", tinyPNG) // a PNG inside, or it is not lent
	writeFile("files/fotos/porto/notas.txt", []byte("not a photo"))
	writeFile("files/fotos/porto/dibujo.svg", []byte("<svg onload='alert(1)'/>"))
	writeFile("files/fotos/porto/sub/c.jpg", plainJPEG(t))
	writeFile("files/secreto.jpg", plainJPEG(t))
	os.Symlink(filepath.Join(home, "files", "secreto.jpg"),
		filepath.Join(home, "files", "fotos", "porto", "enlace.jpg"))

	info, err := os.Stat(filepath.Join(home, "files/fotos/porto/a.jpg"))
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	size, mtime := info.Size(), info.ModTime().Unix()
	writeJSON("data/photos/scan-cache.json", map[string]any{
		"files/fotos/porto/a.jpg": map[string]any{"size": size, "mtime": mtime, "ts": 1757000000000,
			"lat": 41.157944, "lon": -8.629105},
		"files/fotos/porto/b.png": map[string]any{"size": 999, "mtime": 1, "lat": 10.5, "lon": 10.5}, // stale
	})
	writeJSON("data/photos/comments.json", map[string]any{"files/fotos/porto/a.jpg": "Hola desde Porto"})
	writeFile("data/photos/thumbs/"+thumbName(size, mtime), []byte("THUMB"))
}

// writeTripDates (re)writes the trip so it runs from today+from to today+to.
func writeTripDates(t *testing.T, srv *Server, from, to int) {
	t.Helper()
	day := func(d int) string { return time.Now().AddDate(0, 0, d).Format("2006-01-02") }
	trip := map[string]any{
		"id": "t1", "destination": "Portugal", "startDate": day(from), "endDate": day(to),
		"photosDir": "files/fotos/porto",
		"notes":     "SECRETO-NOTA",
		"documents": []any{map[string]any{"kind": "link", "path": "files/mio.txt", "name": "SECRETO-BILLETE"}},
		"stages": []any{
			map[string]any{"id": "s1", "location": "Porto", "startDate": day(from), "endDate": day(from + 1),
				"lat": 41.157944, "lon": -8.629105, "accommodation": "SECRETO-HOTEL"},
			map[string]any{"id": "s2", "location": "Lisboa", "startDate": day(from + 2), "endDate": day(from + 3),
				"startTime": "10:00", "lat": 38.722252, "lon": -9.139337},
			map[string]any{"id": "s3", "location": "SECRETO-FUTURO", "startDate": day(from + 3), "endDate": day(to),
				"lat": 37.0194, "lon": -7.9304},
			map[string]any{"id": "s4", "location": "SECRETO-APAGADO", "startDate": day(from), "endDate": day(from),
				"lat": 40.0, "lon": -8.0, "enabled": false},
		},
	}
	dir := filepath.Join(srv.cfg.HomesDir, "ana", publicTripDir)
	os.MkdirAll(dir, 0o755)
	raw, _ := json.Marshal(trip)
	if err := os.WriteFile(filepath.Join(dir, "trip.json"), raw, 0o644); err != nil {
		t.Fatalf("write trip: %v", err)
	}
}

// anonymous is a browser with no session at all.
func anonymous() *http.Client {
	return &http.Client{
		Transport:     &http.Transport{DisableCompression: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// readBody drains and closes a response.
func readBody(t *testing.T, resp *http.Response) []byte {
	t.Helper()
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	return raw
}

// makeLink signs ana in and asks for the trip's link.
func makeLink(t *testing.T) (*Server, string, *http.Client, shareOut) {
	t.Helper()
	srv, ts, client := newTestServer(t)
	publicFixture(t, srv)
	signIn(t, client, ts.URL, "ana", "abc")

	resp := do(t, client, "POST", ts.URL+"/api/shares",
		strings.NewReader(`{"link":true,"root":"`+publicTripDir+`","title":"Portugal"}`),
		map[string]string{"Content-Type": "application/json"})
	raw := readBody(t, resp)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create link: %d %s", resp.StatusCode, raw)
	}
	var link shareOut
	json.Unmarshal(raw, &link)
	if len(link.Token) < 40 || link.URL != "/s/"+link.Token {
		t.Fatalf("bad link answer: %s", raw)
	}
	return srv, ts.URL, client, link
}

func getTrip(t *testing.T, base, token string) (publicTrip, string) {
	t.Helper()
	resp := do(t, anonymous(), "GET", base+"/api/public/"+token, nil, nil)
	raw := readBody(t, resp)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("manifest: %d %s", resp.StatusCode, raw)
	}
	var trip publicTrip
	if err := json.Unmarshal(raw, &trip); err != nil {
		t.Fatalf("manifest JSON: %v", err)
	}
	return trip, string(raw)
}

// -----------------------------------------------------------------------------
// making a link
// -----------------------------------------------------------------------------

func TestPublicLinkCreate(t *testing.T) {
	srv, base, client, link := makeLink(t)

	// One link per trip: asking again hands back the same one.
	resp := do(t, client, "POST", base+"/api/shares",
		strings.NewReader(`{"link":true,"root":"`+publicTripDir+`/"}`),
		map[string]string{"Content-Type": "application/json"})
	raw := readBody(t, resp)
	var again shareOut
	json.Unmarshal(raw, &again)
	if resp.StatusCode != http.StatusOK || again.Token != link.Token {
		t.Errorf("second request: %d, token %q, want 200 and the same token", resp.StatusCode, again.Token)
	}

	for root, want := range map[string]int{
		"files/fotos/porto":         http.StatusBadRequest, // not a trip
		"data/trips":                http.StatusBadRequest,
		"data/trips/nada":           http.StatusNotFound,
		"data/trips/../../beto/x":   http.StatusBadRequest,
		"shared/algo/trip":          http.StatusBadRequest,
		"data/trips/portugal-2026x": http.StatusNotFound,
	} {
		resp := do(t, client, "POST", base+"/api/shares",
			strings.NewReader(`{"link":true,"root":"`+root+`"}`),
			map[string]string{"Content-Type": "application/json"})
		readBody(t, resp)
		if resp.StatusCode != want {
			t.Errorf("link for %q: %d, want %d", root, resp.StatusCode, want)
		}
	}

	// The link is not a share with anybody: it never resolves as shared/<slug>.
	for _, g := range srv.shares.LinksByOwner("ana") {
		for _, who := range []string{"", "ana", "beto"} {
			if got, _ := srv.users.ResolvePath("user", who, "shared/"+g.Slug); got != "" {
				t.Errorf("the link resolved as a share for %q: %s", who, got)
			}
		}
	}
	if len(srv.shares.ForUser("")) != 0 {
		t.Error("a link shows up as shared with the empty user")
	}

	// The admin has no trips to link.
	admin := signedInClient(t, base, "jefe", "secreto")
	resp = do(t, admin, "POST", base+"/api/shares",
		strings.NewReader(`{"link":true,"root":"`+publicTripDir+`"}`),
		map[string]string{"Content-Type": "application/json"})
	readBody(t, resp)
	if resp.StatusCode != http.StatusForbidden {
		t.Errorf("admin link: %d, want 403", resp.StatusCode)
	}
}

// -----------------------------------------------------------------------------
// what the page gets
// -----------------------------------------------------------------------------

func TestPublicTripManifest(t *testing.T) {
	srv, base, _, link := makeLink(t)

	resp := do(t, anonymous(), "GET", base+"/api/public/"+link.Token, nil, nil)
	readBody(t, resp)
	if got := resp.Header.Get("X-Robots-Tag"); !strings.Contains(got, "noindex") {
		t.Errorf("X-Robots-Tag = %q", got)
	}
	if got := resp.Header.Get("Cache-Control"); got != "no-cache" {
		t.Errorf("Cache-Control = %q, want no-cache", got)
	}

	trip, raw := getTrip(t, base, link.Token)
	for _, secret := range []string{"SECRETO", `"ana"`, "files/", "mio.txt", "notas.txt", "dibujo.svg", "c.jpg", "enlace.jpg"} {
		if strings.Contains(raw, secret) {
			t.Errorf("the manifest gives away %q: %s", secret, raw)
		}
	}
	if trip.Title != "Portugal" {
		t.Errorf("title %q", trip.Title)
	}
	if len(trip.Stages) != 2 || trip.Stages[0].Location != "Porto" || trip.Stages[1].Location != "Lisboa" {
		t.Fatalf("stages %+v, want Porto and Lisboa only", trip.Stages)
	}
	if *trip.Stages[0].Lat != 41.158 || *trip.Stages[0].Lon != -8.629 {
		t.Errorf("Porto at %v,%v - not rounded to 3 decimals", *trip.Stages[0].Lat, *trip.Stages[0].Lon)
	}
	if len(trip.Route) != 2 || trip.Route[0].Place != "Porto" {
		t.Errorf("route %+v", trip.Route)
	}
	if trip.Now == nil || trip.Now.Source != "plan" || trip.Now.Place != "Lisboa" {
		t.Errorf("now = %+v, want the plan's Lisboa", trip.Now)
	}

	if len(trip.Photos) != 2 {
		t.Fatalf("photos %+v, want a.jpg and b.png", trip.Photos)
	}
	a, b := trip.Photos[0], trip.Photos[1]
	if a.Name != "a.jpg" || a.Comment != "Hola desde Porto" || !a.Thumb || a.TS != 1757000000000 {
		t.Errorf("a.jpg = %+v", a)
	}
	if a.Lat == nil || *a.Lat != 41.158 || *a.Lon != -8.629 {
		t.Errorf("a.jpg spot not rounded: %+v", a)
	}
	if b.Name != "b.png" || b.Thumb || b.Lat != nil {
		t.Errorf("b.png = %+v (its cache entry is stale, it has no thumbnail)", b)
	}

	// A fresh phone position is "now"; a stale one hands back to the plan.
	positions := filepath.Join(srv.cfg.HomesDir, "ana", publicTripDir, tripPositionsFile)
	writePositions := func(age time.Duration) {
		doc := positionsDoc{Positions: []tripPosition{
			{Lat: 41.14, Lon: -8.61, Place: "Oporto", At: time.Now().Add(-age).Unix()},
		}}
		raw, _ := json.Marshal(doc)
		os.WriteFile(positions, raw, 0o644)
	}
	writePositions(time.Hour)
	trip, _ = getTrip(t, base, link.Token)
	if trip.Now == nil || trip.Now.Source != "phone" || trip.Now.Place != "Oporto" {
		t.Errorf("now = %+v, want the phone's Oporto", trip.Now)
	}
	// The route is chronological, so WHERE the phone point lands depends on the
	// clock: Lisboa's stage starts at 10:00 today, and before that hour a
	// position taken a moment ago still comes first. Assert the order itself,
	// not an index (it made this test fail every morning).
	phones := 0
	for i, p := range trip.Route {
		if p.Kind == "phone" && p.Place == "Oporto" {
			phones++
		}
		if i > 0 && trip.Route[i-1].At > p.At {
			t.Errorf("route out of time order at %d: %+v", i, trip.Route)
			break
		}
	}
	if len(trip.Route) != 3 || phones != 1 {
		t.Errorf("route %+v, want the two stages and the phone, in time order", trip.Route)
	}
	writePositions(13 * time.Hour)
	trip, _ = getTrip(t, base, link.Token)
	if trip.Now == nil || trip.Now.Source != "plan" {
		t.Errorf("now = %+v, want the plan once the phone is 13 h old", trip.Now)
	}

	// Once the trip is over there is no "now"; the route and photos stay.
	writeTripDates(t, srv, -10, -5)
	trip, _ = getTrip(t, base, link.Token)
	if trip.Now != nil {
		t.Errorf("now = %+v after the trip ended", trip.Now)
	}
	if len(trip.Photos) != 2 || len(trip.Stages) != 3 {
		t.Errorf("after the trip: %d photos, %d stages", len(trip.Photos), len(trip.Stages))
	}
}

func TestPublicPhotos(t *testing.T) {
	srv, base, _, link := makeLink(t)
	anon := anonymous()
	url := base + "/api/public/" + link.Token
	porto := filepath.Join(srv.cfg.HomesDir, "ana", "files", "fotos", "porto")

	// A photo goes out as it is, its GPS included: sharing is sharing.
	resp := do(t, anon, "GET", url+"/photo/a.jpg", nil, nil)
	body := readBody(t, resp)
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "image/jpeg" {
		t.Fatalf("a.jpg: %d %s", resp.StatusCode, resp.Header.Get("Content-Type"))
	}
	if disk, _ := os.ReadFile(filepath.Join(porto, "a.jpg")); !bytes.Equal(body, disk) {
		t.Errorf("a.jpg was not sent as it is (%d bytes, %d on disk)", len(body), len(disk))
	}
	if n := binary.LittleEndian.Uint16(exifTIFF(t, body)[testGPSIFD:]); n == 0 {
		t.Error("a.jpg lost its GPS on the way out")
	}

	// A HEIC: listed once it has a thumbnail (a browser shows that), and sent
	// as it is. One with no thumbnail yet is not listed.
	heic := heicWith(jpegTIFF(exifJPEG(t, nil, gpsEntries(41.15, -8.61, time.Now(), 5))), true, false)
	os.WriteFile(filepath.Join(porto, "h.heic"), heic, 0o644)
	os.WriteFile(filepath.Join(porto, "sin.heic"), append(append([]byte{}, heic...), heic[:8]...), 0o644)
	hi, _ := os.Stat(filepath.Join(porto, "h.heic"))
	os.WriteFile(filepath.Join(srv.cfg.HomesDir, "ana", "data", "photos", "thumbs", thumbName(hi.Size(), hi.ModTime().Unix())),
		[]byte("HEIC-THUMB"), 0o644)
	trip, _ := getTrip(t, base, link.Token)
	var names []string
	for _, p := range trip.Photos {
		names = append(names, p.Name)
		if p.Name == "h.heic" && !p.Thumb {
			t.Errorf("h.heic listed without its thumbnail: %+v", p)
		}
	}
	if got := strings.Join(names, ","); got != "a.jpg,b.png,h.heic" {
		t.Errorf("photos %s, want a.jpg,b.png,h.heic (sin.heic has no thumbnail)", got)
	}
	resp = do(t, anon, "GET", url+"/photo/h.heic", nil, nil)
	if got := readBody(t, resp); resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Type") != "image/heic" || !bytes.Equal(got, heic) {
		t.Errorf("photo/h.heic: %d %s, as it is: %v", resp.StatusCode, resp.Header.Get("Content-Type"), bytes.Equal(got, heic))
	}
	resp = do(t, anon, "GET", url+"/thumb/h.heic", nil, nil)
	if got := readBody(t, resp); resp.StatusCode != http.StatusOK || string(got) != "HEIC-THUMB" {
		t.Errorf("thumb/h.heic: %d %q", resp.StatusCode, got)
	}

	resp = do(t, anon, "GET", url+"/photo/a.jpg", nil, map[string]string{"Range": "bytes=0-3"})
	part := readBody(t, resp)
	if resp.StatusCode != http.StatusPartialContent || !bytes.Equal(part, body[:4]) {
		t.Errorf("Range: %d %x", resp.StatusCode, part)
	}

	resp = do(t, anon, "GET", url+"/thumb/a.jpg", nil, nil)
	if got := readBody(t, resp); resp.StatusCode != http.StatusOK || string(got) != "THUMB" {
		t.Errorf("thumb/a.jpg: %d %q", resp.StatusCode, got)
	}
	resp = do(t, anon, "GET", url+"/photo/b.png", nil, nil)
	if got := readBody(t, resp); resp.StatusCode != http.StatusOK || !bytes.Equal(got, tinyPNG) {
		t.Errorf("photo/b.png: %d %q", resp.StatusCode, got)
	}

	for _, tail := range []string{
		"/thumb/b.png",            // no thumbnail
		"/photo/notas.txt",        // not a photo
		"/photo/dibujo.svg",       // an SVG runs script
		"/photo/sub%2Fc.jpg",      // not directly in the folder
		"/photo/c.jpg",            // ...nor by its bare name
		"/photo/secreto.jpg",      // elsewhere in files/
		"/photo/enlace.jpg",       // a symlink out of the folder
		"/photo/..%2Fsecreto.jpg", // walking up
		"/video/a.jpg",            // no such kind
		"/photo/.a.jpg",
	} {
		resp := do(t, anon, "GET", url+tail, nil, nil)
		readBody(t, resp)
		if resp.StatusCode != http.StatusNotFound && resp.StatusCode != http.StatusForbidden {
			t.Errorf("%s: %d, want 404", tail, resp.StatusCode)
		}
	}

	for _, method := range []string{"POST", "PUT", "DELETE"} {
		for _, target := range []string{url, url + "/photo/a.jpg"} {
			resp := do(t, anon, method, target, strings.NewReader("x"), nil)
			readBody(t, resp)
			if resp.StatusCode != http.StatusMethodNotAllowed {
				t.Errorf("%s %s: %d, want 405", method, target, resp.StatusCode)
			}
		}
	}
}

func TestPublicPageAndBadTokens(t *testing.T) {
	srv, base, _, link := makeLink(t)
	page := filepath.Join(srv.cfg.AppsDir, "trips", "public.html")
	os.MkdirAll(filepath.Dir(page), 0o755)
	os.WriteFile(page, []byte("<title>viaje</title>"), 0o644)
	anon := anonymous()

	resp := do(t, anon, "GET", base+"/s/"+link.Token, nil, nil)
	if got := readBody(t, resp); resp.StatusCode != http.StatusOK || !strings.Contains(string(got), "viaje") {
		t.Errorf("/s/<token>: %d %q", resp.StatusCode, got)
	}
	if resp.Header.Get("Referrer-Policy") != "no-referrer" {
		t.Errorf("Referrer-Policy = %q: the token would leak to the map tiles", resp.Header.Get("Referrer-Policy"))
	}

	bad := strings.Repeat("A", len(link.Token))
	resp = do(t, anon, "GET", base+"/s/"+bad, nil, nil)
	if got := readBody(t, resp); resp.StatusCode != http.StatusNotFound || !strings.Contains(string(got), "viaje") {
		t.Errorf("/s/<bad>: %d %q, want the page with a 404", resp.StatusCode, got)
	}
	for _, token := range []string{bad, "x", link.Token[:20]} {
		resp := do(t, anon, "GET", base+"/api/public/"+token, nil, nil)
		readBody(t, resp)
		if resp.StatusCode != http.StatusNotFound {
			t.Errorf("token %q: %d, want 404", token, resp.StatusCode)
		}
	}

	// The page and its map load without a session; the rest of Trips does not.
	for path, want := range map[string]int{
		"/nayive/trips/public.html": http.StatusOK,
		"/nayive/trips/index.html":  http.StatusUnauthorized,
	} {
		resp := do(t, anon, "GET", base+path, nil, nil)
		readBody(t, resp)
		if resp.StatusCode != want {
			t.Errorf("%s: %d, want %d", path, resp.StatusCode, want)
		}
	}
}

func TestPublicLinkStop(t *testing.T) {
	srv, base, client, link := makeLink(t)
	positions := filepath.Join(srv.cfg.HomesDir, "ana", publicTripDir, tripPositionsFile)
	os.WriteFile(positions, []byte(`{"positions":[{"lat":41.1,"lon":-8.6,"at":1}]}`), 0o644)

	resp := do(t, client, "DELETE", base+"/api/shares?id="+link.ID, nil, nil)
	readBody(t, resp)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("stop: %d", resp.StatusCode)
	}
	resp = do(t, anonymous(), "GET", base+"/api/public/"+link.Token, nil, nil)
	readBody(t, resp)
	if resp.StatusCode != http.StatusNotFound {
		t.Errorf("stopped link: %d, want 404", resp.StatusCode)
	}
	if _, err := os.Stat(positions); err != nil {
		t.Error("stopping the link deleted the positions: they are the owner's, for their Journey map")
	}
}

// -----------------------------------------------------------------------------
// the owner's Journey map
// -----------------------------------------------------------------------------

func TestJourney(t *testing.T) {
	_, base, client, link := makeLink(t)

	// No link needed: the owner's own trip, with its link stopped.
	resp := do(t, client, "DELETE", base+"/api/shares?id="+link.ID, nil, nil)
	readBody(t, resp)

	get := func(c *http.Client, query string) (int, []byte) {
		t.Helper()
		resp := do(t, c, "GET", base+"/api/journey"+query, nil, nil)
		return resp.StatusCode, readBody(t, resp)
	}

	code, raw := get(client, "?trip=portugal-2026")
	var trip publicTrip
	json.Unmarshal(raw, &trip)
	if code != http.StatusOK || trip.Title != "Portugal" || len(trip.Stages) != 2 || len(trip.Photos) != 2 {
		t.Fatalf("journey: %d %s", code, raw)
	}
	if strings.Contains(string(raw), "SECRETO") {
		t.Errorf("the journey gives away more than a link does: %s", raw)
	}
	resp = do(t, client, "GET", base+"/api/journey/thumb/a.jpg?trip=portugal-2026", nil, nil)
	if got := readBody(t, resp); resp.StatusCode != http.StatusOK || string(got) != "THUMB" {
		t.Errorf("thumb: %d %q", resp.StatusCode, got)
	}

	for query, want := range map[string]int{
		"":                          http.StatusNotFound,
		"?trip=nada":                http.StatusNotFound,
		"?trip=..":                  http.StatusNotFound,
		"?trip=portugal-2026%2F..":  http.StatusNotFound,
		"?trip=.trash":              http.StatusNotFound,
		"?trip=portugal-2026&x=../": http.StatusOK,
	} {
		if code, body := get(client, query); code != want {
			t.Errorf("journey%s: %d %s, want %d", query, code, body, want)
		}
	}

	for name, c := range map[string]*http.Client{
		"anonymous": anonymous(),
		"admin":     signedInClient(t, base, "jefe", "secreto"),
	} {
		if code, _ := get(c, "?trip=portugal-2026"); code != http.StatusUnauthorized && code != http.StatusForbidden {
			t.Errorf("%s: %d", name, code)
		}
	}
}

// pngSignature starts every PNG.
var pngSignature = []byte("\x89PNG\r\n\x1a\n")

// pngChunk is one PNG chunk: length, type, data, CRC.
func pngChunk(typ string, data []byte) []byte {
	out := binary.BigEndian.AppendUint32(nil, uint32(len(data)))
	out = append(out, typ...)
	out = append(out, data...)
	return binary.BigEndian.AppendUint32(out, crc32.ChecksumIEEE(append([]byte(typ), data...)))
}

// gpsPNG is a real 4x4 PNG carrying its position in every text chunk a writer
// may use - eXIf, tEXt, iTXt (XMP), zTXt - and a tail after IEND.
func gpsPNG(t *testing.T, exif []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewGray(image.Rect(0, 0, 4, 4))); err != nil {
		t.Fatal(err)
	}
	raw := buf.Bytes()
	ihdrEnd := 8 + 12 + 13 // signature, then IHDR (13 bytes of data)
	var out []byte
	out = append(out, raw[:ihdrEnd]...)
	out = append(out, pngChunk("eXIf", exif)...)
	out = append(out, pngChunk("tEXt", []byte("Comment\x00GPS-TEXT"))...)
	out = append(out, pngChunk("iTXt", []byte("XML:com.adobe.xmp\x00\x00\x00\x00\x00<x>GPS-XMP</x>"))...)
	out = append(out, pngChunk("zTXt", []byte("Raw\x00\x00GPS-Z"))...)
	out = append(out, raw[ihdrEnd:]...)
	return append(out, "GPS-TAIL"...)
}

// riffChunk is one WebP chunk: FourCC, little-endian size, data, pad to even.
func riffChunk(fourcc string, data []byte) []byte {
	out := append([]byte(fourcc), binary.LittleEndian.AppendUint32(nil, uint32(len(data)))...)
	out = append(out, data...)
	if len(data)%2 == 1 {
		out = append(out, 0)
	}
	return out
}

// gpsWebP is an extended WebP whose VP8X says "EXIF and XMP follow", with both
// chunks, and a tail after the RIFF.
func gpsWebP(exif []byte) []byte {
	vp8x := make([]byte, 10)
	vp8x[0] = 0x20 | 0x10 | 0x08 | 0x04 // ICC, alpha, EXIF, XMP
	body := []byte("WEBP")
	body = append(body, riffChunk("VP8X", vp8x)...)
	body = append(body, riffChunk("VP8 ", []byte("IMAGE"))...) // odd: padded
	body = append(body, riffChunk("EXIF", exif)...)
	body = append(body, riffChunk("XMP ", []byte("<x>GPS-XMP</x>"))...)
	out := append([]byte("RIFF"), binary.LittleEndian.AppendUint32(nil, uint32(len(body)))...)
	return append(append(out, body...), "GPS-TAIL"...)
}

// TestPublicPhotosKeepTheirPosition: a public link hands out PNG and WebP (and
// a JPEG under another name) as they are, their position included - the
// owner's choice (2026-12-12): sharing a trip is sharing its photos.
func TestPublicPhotosKeepTheirPosition(t *testing.T) {
	srv, base, _, link := makeLink(t)
	dir := filepath.Join(srv.cfg.HomesDir, "ana", "files", "fotos", "porto")
	jpg, _ := gpsJPEG(t)
	os.WriteFile(filepath.Join(dir, "g.png"), gpsPNG(t, junkExif), 0o644)
	os.WriteFile(filepath.Join(dir, "g.webp"), gpsWebP(junkExif), 0o644)
	os.WriteFile(filepath.Join(dir, "disfraz.png"), jpg, 0o644) // a JPEG by another name
	url := base + "/api/public/" + link.Token + "/photo/"

	get := func(name string) []byte {
		t.Helper()
		resp := do(t, anonymous(), "GET", url+name, nil, nil)
		body := readBody(t, resp)
		if resp.StatusCode != 200 {
			t.Fatalf("%s: %d", name, resp.StatusCode)
		}
		if cl := resp.Header.Get("Content-Length"); cl != strconv.Itoa(len(body)) {
			t.Errorf("%s: Content-Length %s, body %d", name, cl, len(body))
		}
		if disk, _ := os.ReadFile(filepath.Join(dir, name)); !bytes.Equal(body, disk) {
			t.Errorf("%s was not sent as it is", name)
		}
		return body
	}

	p := get("g.png")
	resp := do(t, anonymous(), "GET", url+"g.png", nil, map[string]string{"Range": "bytes=8-15"})
	if part := readBody(t, resp); resp.StatusCode != 206 || !bytes.Equal(part, p[8:16]) {
		t.Errorf("g.png Range: %d %x", resp.StatusCode, part)
	}
	get("g.webp")
	if n := binary.LittleEndian.Uint16(exifTIFF(t, get("disfraz.png"))[testGPSIFD:]); n == 0 {
		t.Error("a JPEG named .png lost its GPS on the way out")
	}
}

// junkExif is an EXIF chunk with a mark of a position in it (GPS-).
var junkExif = []byte("MM\x00\x2aGPS-EXIF")

// TestPublicPhotoRenamedTIFFAsItIs: through a public link a photo is sent as
// it is - nothing is looked into (the owner's choice, 2026-12-12), so a TIFF
// named .png goes out as the TIFF it is, with its image/png type.
func TestPublicPhotoRenamedTIFFAsItIs(t *testing.T) {
	srv, base, _, link := makeLink(t)
	dir := filepath.Join(srv.cfg.HomesDir, "ana", "files", "fotos", "porto")
	tiff := []byte("MM\x00\x2a\x00\x00\x00\x08GPS-TIFF")
	for _, name := range []string{"falso.png", "falso.webp", "falso.jpg"} {
		os.WriteFile(filepath.Join(dir, name), tiff, 0o644)
		resp := do(t, anonymous(), "GET", base+"/api/public/"+link.Token+"/photo/"+name, nil, nil)
		if body := readBody(t, resp); resp.StatusCode != 200 || !bytes.Equal(body, tiff) {
			t.Errorf("a TIFF named %s = %d %q, want it as it is", name, resp.StatusCode, body)
		}
	}
}

// tinyPNG is a PNG with nothing in it: the signature and IEND.
var tinyPNG = append(append([]byte(nil), pngSignature...), pngChunk("IEND", nil)...)
