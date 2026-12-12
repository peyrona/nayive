// ds-heic.mjs - HEIC photos (iPhones, many Androids) where the browser cannot
// draw one: Photos and Drive make their thumbnails from the HEIC's bytes,
// decoded by Ayni (AyniPhoto, libheif). The HEIC itself is never written:
//
//   - Photos: the thumbnail is the one new file; Add uploads a HEIC byte for
//     byte, even with a max photo size (the one case where an upload is
//     re-drawn); the sweep keeps a HEIC's thumbnail.
//   - Drive's icons: the thumbnail is made create-only (one already there is
//     never written over) and is the one new file.
//   - The decoder cannot load: nothing is written at all.
//
// The fixtures are two tiny made-up HEICs (ImageMagick + exiftool): one with
// its meta box after the pixels, as a Samsung writes it, one turned by an
// irot box. heic-test/run.mjs checks how they look.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { server, browser, ok, section, done, sleep } from "./lib.mjs";
import { put, bytesOnDisk } from "./office-lib.mjs";

const FIXTURES = path.join( path.dirname( new URL( import.meta.url ).pathname ), "fixtures" );
const LAST   = fs.readFileSync( path.join( FIXTURES, "heic-meta-last.heic" ) );
const TURNED = fs.readFileSync( path.join( FIXTURES, "heic-turned.heic" ) );

const s = await server();
// A max photo size for the test user (Admin's "max photo size"), before any
// page asks for it.
{
    const cfg = path.join( s.home(), "data/config.json" );
    fs.writeFileSync( cfg, JSON.stringify( Object.assign( JSON.parse( fs.readFileSync( cfg, "utf8" ) ), { photo_max: 300 } ) ) );
}

// Each HEIC its own mtime: a thumbnail's name is size + mtime, and two of the
// same size and second would share one.
let ago = 0;
const putHeic = ( rel, bytes ) =>
{
    put( s, rel, bytes );
    const t = new Date( Date.now() - ( ++ago ) * 120000 );
    fs.utimesSync( path.join( s.home(), rel ), t, t );
};
const thumbOf = rel =>
{
    const st = fs.statSync( path.join( s.home(), rel ) );
    return "data/photos/thumbs/" + st.size + "_" + Math.floor( st.mtimeMs / 1000 ) + ".jpg";
};
// Every file of the home, with a hash of its bytes.
function snapshot()
{
    const out = {};
    const walk = d =>
    {
        for( const e of fs.readdirSync( d, { withFileTypes: true } ) )
        {
            const p = path.join( d, e.name );
            if( e.isDirectory() ) walk( p );
            else out[ path.relative( s.home(), p ) ] = crypto.createHash( "sha1" ).update( fs.readFileSync( p ) ).digest( "hex" );
        }
    };
    walk( s.home() );
    return out;
}
// What changed or went since `before`, leaving out Photos' own JSON (the scan
// cache with the dates and places it read, place names, its settings).
function changes( before )
{
    const after = snapshot();
    const side  = k => /^data\/photos\/[^/]+\.json$/.test( k );
    return { changed: Object.keys( after ).filter( k => ! side( k ) && after[ k ] !== before[ k ] ),
             gone:    Object.keys( before ).filter( k => ! side( k ) && ! ( k in after ) ) };
}
async function untilFile( rel, ms = 40000 )
{
    const end = Date.now() + ms;
    while( Date.now() < end ) { const b = bytesOnDisk( s, rel ); if( b && b.length ) return b; await sleep( 150 ); }
    return null;
}
const same = ( rel, bytes ) => { const b = bytesOnDisk( s, rel ); return !! b && b.equals( bytes ); };

putHeic( "files/Fotos/a.heic", LAST );
const c = await browser( s, { width: 1280, height: 900 } );
await c.evaluate( "localStorage.setItem( 'balata-intro-dismiss:photos', '1' ); localStorage.setItem( 'balata-intro-dismiss:drive', '1' ); true" );

//----------------------------------------------------------------------------//
section( "PHOTOS · A HEIC'S THUMBNAIL IS THE ONE NEW FILE; THE HEIC IS NOT WRITTEN" );
{
    const before = snapshot();
    ok( await c.open( "/nayive/photos/index.html?dir=files/Fotos" ), "Photos opens on Fotos" );
    ok( await c.until( "typeof PHOTOS !== 'undefined' && PHOTOS.length === 1", 20000 ), "the HEIC is a photo" );
    const A = thumbOf( "files/Fotos/a.heic" );
    const made = await untilFile( A );
    ok( made && made[ 0 ] === 0xFF && made[ 1 ] === 0xD8, "its thumbnail is made, a JPEG", A );
    await sleep( 1500 );
    ok( same( "files/Fotos/a.heic", LAST ), "the HEIC itself is untouched" );
    const d = changes( before );
    ok( d.changed.join() === A && ! d.gone.length, "the one new file is that thumbnail; nothing changed or went", d );
}

//----------------------------------------------------------------------------//
section( "PHOTOS · ADD UPLOADS A HEIC BYTE FOR BYTE, WITH A 300 PX LIMIT" );
{
    ok( await c.evaluate( "AyniPhoto.limit()" ) === 300, "the limit is on" );
    const pick = path.join( fs.mkdtempSync( path.join( s.home(), "..", "pick-" ) ), "b.heic" );
    fs.writeFileSync( pick, TURNED );
    const doc = await c.send( "DOM.getDocument", {} );
    const q   = await c.send( "DOM.querySelector", { nodeId: doc.result.root.nodeId, selector: "#addInput" } );
    await c.send( "DOM.setFileInputFiles", { nodeId: q.result.nodeId, files: [ pick ] } );
    const up = await untilFile( "files/Fotos/b.heic" );
    ok( up && up.equals( TURNED ), "Add uploads the HEIC as it is" );
    ok( ! bytesOnDisk( s, "files/Fotos/b.jpg" ), "...no JPEG stored instead" );
    ok( same( "files/Fotos/a.heic", LAST ), "...and the one already there is untouched" );
    ok( await c.until( "PHOTOS.length === 2", 20000 ), "both are listed" );
    // b.heic's thumbnail made before Photos is left: written later, it would
    // count as a change in Drive's section below.
    ok( await c.until( "PHOTOS.every( p => THUMB_STATE.get( thumbKey( p ) ) === 'ok' ) && thumbWorkers === 0 && ! THUMB_QUEUE.length", 40000 ),
        "...and both thumbnails are made" );
}

//----------------------------------------------------------------------------//
section( "PHOTOS · THE SWEEP KEEPS A HEIC'S THUMBNAIL" );
{
    // A HEIC Photos never opened, with a thumbnail Drive made; and an orphan.
    putHeic( "files/Elsewhere/far.heic", TURNED );
    const FAR = thumbOf( "files/Elsewhere/far.heic" );
    put( s, FAR, Buffer.from( "made by Drive" ) );
    const ORPHAN = "data/photos/thumbs/997_1.jpg";
    put( s, ORPHAN, Buffer.from( "no picture has this key" ) );

    ok( await c.until( "typeof SCAN_CACHE === 'object' && SCAN_CACHE.loaded && typeof sweepThumbs === 'function'", 20000 ), "(its scan cache is read)" );
    await c.evaluate( "( async () => { localStorage.removeItem( THUMB_SWEEP_KEY ); await sweepThumbs(); return true; } )()" );
    ok( ! bytesOnDisk( s, ORPHAN ), "the orphan thumbnail goes" );
    ok( bytesOnDisk( s, FAR ) && bytesOnDisk( s, FAR ).toString() === "made by Drive", "a HEIC's thumbnail in a folder Photos never opened stays" );
    ok( bytesOnDisk( s, thumbOf( "files/Fotos/a.heic" ) ), "...and so does the open album's" );
}

//----------------------------------------------------------------------------//
section( "DRIVE · ICONS: A HEIC'S THUMBNAIL IS MADE CREATE-ONLY, THE ONE NEW FILE" );
{
    putHeic( "files/DPics/c.heic", LAST );
    putHeic( "files/DPics/d.heic", TURNED );
    // d.heic already has a "thumbnail" (not even a picture): it must stay as it is.
    const KEEP = Buffer.from( "an existing thumbnail - never written over" );
    put( s, thumbOf( "files/DPics/d.heic" ), KEEP );

    const before = snapshot();
    ok( await c.open( "/nayive/drive/?open=files/DPics", "/nayive/drive/" ) &&
        await c.until( "document.querySelectorAll('#listing .list-rows.is-grid .row[data-path]').length === 2" ), "Drive opens DPics as icons" );
    const C = thumbOf( "files/DPics/c.heic" );
    const made = await untilFile( C );
    ok( made && made[ 0 ] === 0xFF && made[ 1 ] === 0xD8, "c.heic's thumbnail is made, a JPEG", C );
    ok( await c.until( "[ ...document.querySelectorAll( '#listing .row[data-path=\"files/DPics/c.heic\"] img.row-thumb' ) ].some( i => i.naturalWidth > 0 )", 20000 ),
        "...and shown in its tile" );
    const D = thumbOf( "files/DPics/d.heic" );
    ok( await c.until( "thumbState.get( " + JSON.stringify( D ) + " ) === 'ok'", 30000 ), "d.heic's try has landed (refused: one is there)" );

    ok( bytesOnDisk( s, D ).equals( KEEP ), "d.heic's existing thumbnail is not written over" );
    ok( same( "files/DPics/c.heic", LAST ) && same( "files/DPics/d.heic", TURNED ), "the HEICs themselves are untouched" );
    const d = changes( before );
    ok( d.changed.join() === C && ! d.gone.length, "the one new file is that thumbnail; nothing changed or went", d );
}

//----------------------------------------------------------------------------//
section( "THE DECODER CANNOT LOAD: NOTHING IS WRITTEN" );
{
    putHeic( "files/Broken/x.heic", TURNED );
    // The decoder's address made a dead one for every page from now on (the
    // worker's own fetches are out of reach of a page's blocked URLs).
    const dead = await c.send( "Page.addScriptToEvaluateOnNewDocument", { source:
        "Object.defineProperty( window, 'AyniHeicUrl', { configurable: true, get: () => '/nayive/shared/lib/nothing-here/libheif.js', set: () => {} } );" } );

    const before = snapshot();
    ok( await c.open( "/nayive/photos/index.html?dir=files/Broken" ), "Photos opens on Broken" );
    ok( await c.until( "document.querySelector( '#grid .tile[data-id] .scene.no-show-art' )", 30000 ),
        "its tile says it cannot be shown" );
    ok( await c.open( "/nayive/drive/?open=files/Broken", "/nayive/drive/" ) &&
        await c.until( "document.querySelectorAll('#listing .row[data-path]').length === 1" ), "Drive opens Broken" );
    const X = thumbOf( "files/Broken/x.heic" );
    ok( await c.until( "thumbState.get( " + JSON.stringify( X ) + " ) === 'failed'", 30000 ), "Drive gives up its preview" );
    await sleep( 1000 );
    ok( same( "files/Broken/x.heic", TURNED ), "the HEIC is untouched" );
    const d = changes( before );
    ok( ! d.changed.length && ! d.gone.length, "no thumbnail, no file: nothing changed or went", d );
    await c.send( "Page.removeScriptToEvaluateOnNewDocument", { identifier: dead.result ? dead.result.identifier : dead.identifier } );
}

await done( c, s );
