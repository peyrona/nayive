package main

// The HEIF box readers (exifstrip_avif.go) as readHEIFMeta uses them for Trips:
// synthetic AVIF / HEIC files of every layout, refused shapes, and malformed
// ones that must never panic - every HEIC put in a trip folder is read.

import (
	"bytes"
	"encoding/binary"
	"math"
	"testing"
	"time"
)

// avifOpts shapes one synthetic AVIF.
type avifOpts struct {
	tiff       []byte // the Exif item's TIFF data; nil = avifTIFF()
	brand      string // major brand; "" = avif
	ilocV      byte   // 0, 1 or 2
	infeV      byte   // 2 or 3 (1 = the old layout, refused)
	exifMethod uint16 // construction_method of the Exif item
	offSize    byte   // iloc offset_size; 0 here = 4
	split      bool   // the Exif item in two extents, apart, the cut inside the GPS IFD
	noExif     bool
	noXMP      bool
	mdatZero   bool // the mdat box with size 0 ("to the end")
}

func tbe16(v int) []byte { b := make([]byte, 2); binary.BigEndian.PutUint16(b, uint16(v)); return b }
func tbe32(v int) []byte { b := make([]byte, 4); binary.BigEndian.PutUint32(b, uint32(v)); return b }

func tBox(typ string, parts ...[]byte) []byte {
	body := bytes.Join(parts, nil)
	return append(append(tbe32(8+len(body)), typ...), body...)
}

func tFullBox(typ string, version byte, parts ...[]byte) []byte {
	return tBox(typ, append([][]byte{{version, 0, 0, 0}}, parts...)...)
}

// avifTIFF is an EXIF TIFF block: IFD0 with Orientation 6 and a GPS pointer,
// a GPS IFD at 38 (30 bytes) with one rational triple at 68 (24 bytes).
func avifTIFF() []byte {
	le := binary.LittleEndian
	t := make([]byte, 92)
	copy(t, "II")
	le.PutUint16(t[2:], 42)
	le.PutUint32(t[4:], 8)
	entry := func(at int, tag, typ uint16, count, value uint32) {
		le.PutUint16(t[at:], tag)
		le.PutUint16(t[at+2:], typ)
		le.PutUint32(t[at+4:], count)
		le.PutUint32(t[at+8:], value)
	}
	le.PutUint16(t[8:], 2)
	entry(10, 0x0112, 3, 1, 6)
	entry(22, 0x8825, 4, 1, 38)
	le.PutUint16(t[38:], 2)
	entry(40, 0x0001, 2, 2, 'N')
	entry(52, 0x0002, 5, 3, 68)
	for i, v := range []uint32{41, 1, 9, 1, 2844, 100} {
		le.PutUint32(t[68+4*i:], v)
	}
	return t
}

// buildAVIF answers the file.
func buildAVIF(o avifOpts) []byte {
	if o.brand == "" {
		o.brand = "avif"
	}
	if o.infeV == 0 {
		o.infeV = 2
	}
	if o.offSize == 0 {
		o.offSize = 4
	}
	image := []byte("AV1-PICTURE-BYTES-AV1-PICTURE-BYTES")
	if o.tiff == nil {
		o.tiff = avifTIFF()
	}
	exif := append(tbe32(0), o.tiff...) // exif_tiff_header_offset = 0
	xmp := []byte(`<x:xmpmeta><exif:GPSLatitude>41,9.47N</exif:GPSLatitude></x:xmpmeta>`)
	gap := []byte("--GAP--")
	cut := 4 + 50 // inside the TIFF data

	// The mdat payload, and where each item lies in it.
	type ext struct{ at, n int }
	var mdat []byte
	put := func(b []byte) ext { e := ext{len(mdat), len(b)}; mdat = append(mdat, b...); return e }
	imgExt := put(image)
	var exifExt []ext
	if !o.noExif {
		if o.split {
			exifExt = append(exifExt, put(exif[:cut]))
			put(gap)
			exifExt = append(exifExt, put(exif[cut:]))
		} else {
			exifExt = append(exifExt, put(exif))
		}
	}
	var xmpExt ext
	if !o.noXMP {
		xmpExt = put(xmp)
	}

	infe := func(id int, typ string, extra []byte) []byte {
		idb := tbe16(id)
		if o.infeV == 3 {
			idb = tbe32(id)
		}
		if o.infeV < 2 {
			return tFullBox("infe", o.infeV, idb, tbe16(0), []byte("name\x00"), extra)
		}
		return tFullBox("infe", o.infeV, idb, tbe16(0), []byte(typ), []byte("\x00"), extra)
	}
	idw := tbe16
	if o.ilocV == 2 {
		idw = tbe32
	}
	offb := func(v int) []byte {
		switch o.offSize {
		case 8:
			return append(tbe32(0), tbe32(v)...)
		case 3:
			return tbe32(v)[1:]
		}
		return tbe32(v)
	}

	build := func(base int) []byte {
		entries := [][]byte{infe(1, "av01", nil)}
		items := 1
		if !o.noExif {
			entries = append(entries, infe(2, "Exif", nil))
			items++
		}
		if !o.noXMP {
			entries = append(entries, infe(3, "mime", []byte("application/rdf+xml\x00")))
			items++
		}
		iinf := tFullBox("iinf", 0, append([][]byte{tbe16(len(entries))}, entries...)...)

		item := func(id int, method uint16, exts []ext) []byte {
			b := idw(id)
			if o.ilocV >= 1 {
				b = append(b, tbe16(int(method))...)
			}
			b = append(b, tbe16(0)...) // data_reference_index
			b = append(b, tbe16(len(exts))...)
			for _, e := range exts {
				b = append(b, offb(base+e.at)...)
				b = append(b, tbe32(e.n)...)
			}
			return b
		}
		locs := [][]byte{{o.offSize<<4 | 4, 0}, idw(items), item(1, 0, []ext{imgExt})}
		if !o.noExif {
			locs = append(locs, item(2, o.exifMethod, exifExt))
		}
		if !o.noXMP {
			locs = append(locs, item(3, 0, []ext{xmpExt}))
		}
		iloc := tFullBox("iloc", o.ilocV, locs...)
		hdlr := tFullBox("hdlr", 0, tbe32(0), []byte("pict"), make([]byte, 12), []byte{0})
		pitm := tFullBox("pitm", 0, tbe16(1))
		meta := tFullBox("meta", 0, hdlr, pitm, iinf, iloc)
		compat := "mif1miaf"
		if o.brand == "mp42" {
			compat = "isomiso2"
		}
		ftyp := tBox("ftyp", []byte(o.brand), tbe32(0), []byte(compat))
		mdatBox := tBox("mdat", mdat)
		if o.mdatZero {
			copy(mdatBox, tbe32(0))
		}
		return append(append(ftyp, meta...), mdatBox...)
	}
	first := build(0)
	base := len(first) - len(mdat) // meta's size does not depend on the offsets
	return build(base)
}

// placeTIFF is EXIF TIFF data with a date and a position, for buildAVIF.
func placeTIFF(t *testing.T) []byte {
	fix := time.Date(2026, 9, 14, 13, 45, 30, 0, time.UTC)
	return jpegTIFF(exifJPEG(t, []ifdEntry{asciiEntry(0x9003, "2026:09:14 15:45:31")},
		gpsEntries(41.157944, -8.629105, fix, 0)))
}

func readHEIF(data []byte) (jpegMeta, error) {
	return readHEIFMeta(bytes.NewReader(data), int64(len(data)))
}

func TestHEIFMetaLayouts(t *testing.T) {
	tiff := placeTIFF(t)
	for name, o := range map[string]avifOpts{
		"iloc v0":           {ilocV: 0},
		"iloc v1":           {ilocV: 1},
		"iloc v2, infe v3":  {ilocV: 2, infeV: 3},
		"split exif":        {ilocV: 1, split: true},
		"offset_size 8":     {ilocV: 1, offSize: 8},
		"mdat size 0":       {ilocV: 0, mdatZero: true},
		"heic brand":        {brand: "heic"},
		"exif only, no xmp": {noXMP: true},
	} {
		t.Run(name, func(t *testing.T) {
			o.tiff = tiff
			m, err := readHEIF(buildAVIF(o))
			if err != nil {
				t.Fatalf("readHEIFMeta: %v", err)
			}
			if !m.HasGPS || math.Abs(m.Lat-41.157944) > 1e-5 || math.Abs(m.Lon+8.629105) > 1e-5 || m.Taken != "2026:09:14 15:45:31" {
				t.Errorf("read %+v", m)
			}
		})
	}
}

// No Exif item, or one this does not read (in idat): no position, no error.
func TestHEIFMetaNothingToRead(t *testing.T) {
	tiff := placeTIFF(t)
	for name, o := range map[string]avifOpts{
		"xmp only":                             {noExif: true},
		"no metadata":                          {noExif: true, noXMP: true},
		"exif in idat (construction_method 1)": {ilocV: 1, exifMethod: 1, tiff: tiff},
	} {
		if m, err := readHEIF(buildAVIF(o)); err != nil || m.HasGPS || m.Taken != "" {
			t.Errorf("%s: %+v %v", name, m, err)
		}
	}
}

func TestHEIFMetaRefuses(t *testing.T) {
	for name, o := range map[string]avifOpts{
		"infe version 1":     {infeV: 1},
		"iloc offset_size 3": {ilocV: 1, offSize: 3},
		"not a HEIF brand":   {brand: "mp42"},
	} {
		if _, err := readHEIF(buildAVIF(o)); err == nil {
			t.Errorf("%s: read; want refused", name)
		}
	}
	if _, err := readHEIF([]byte("GIF89a not really")); err == nil {
		t.Error("a GIF read as a HEIF")
	}
}

// Every cut-short file and every flipped header byte: an answer, never a
// panic; one cut inside the mdat is always refused.
func TestHEIFMetaMalformed(t *testing.T) {
	for _, o := range []avifOpts{{ilocV: 1, split: true}, {ilocV: 2, infeV: 3}} {
		good := buildAVIF(o)
		mdatAt := bytes.Index(good, []byte("mdat")) - 4
		for n := 0; n < len(good); n++ {
			_, err := readHEIF(good[:n])
			if n > mdatAt && err == nil {
				t.Errorf("cut at %d of %d: read, want refused", n, len(good))
			}
		}
		for i := 0; i < mdatAt+8; i++ {
			for _, x := range []byte{0xFF, 0x80, 0x01} {
				bad := bytes.Clone(good)
				bad[i] ^= x
				readHEIF(bad) // must not panic
			}
		}
	}
	for _, junk := range [][]byte{
		nil,
		[]byte("\x00\x00\x00\x01ftyp"), // largesize cut short
		[]byte("\x00\x00\x00\x01ftyp\xff\xff\xff\xff\xff\xff\xff\xff"),                                         // largesize huge
		[]byte("\x00\x00\x00\x04ftyp"),                                                                         // size < header
		append(tBox("ftyp", []byte("avif"), tbe32(0)), tFullBox("meta", 0, []byte("\x00\x00\x00\x09iloc"))...), // child past parent
	} {
		if _, err := readHEIF(junk); err == nil {
			t.Errorf("junk %q read, want refused", junk)
		}
	}
}
