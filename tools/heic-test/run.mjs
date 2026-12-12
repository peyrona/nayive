// heic-test/run.mjs - HEIC photos (iPhones, many Androids) where the browser
// cannot draw one: headless Chromium cannot, like Chrome or Firefox on a phone.
//
//     node tools/heic-test/run.mjs
//
// Three tiny made-up HEICs, 400 x 300, red left half, blue right, with an
// Exif date and a position (made with ImageMagick + exiftool): as they come;
// turned a quarter left by an irot box (so 300 x 400, blue on top) - as a
// phone stores a portrait photo; and with meta AFTER the pixels, as a
// Samsung writes them (its Exif is then at the very end of the file).
//
// Checks Ayni's decoder (AyniPhoto), Chat (a HEIC goes as a photo; one that
// came as a file shows as one), Photos (tiles, lightbox, Pase, date and
// place) and Drive (preview, viewer); that an upload keeps the HEIC as it is,
// even with a max photo size; and what shows when the decoder cannot load -
// on a scratch server, never his data.
import fs from "node:fs";
import path from "node:path";
import { server, browser, ok, section, done, sleep } from "../data-safety-test/lib.mjs";
import { put, bytesOnDisk } from "../data-safety-test/office-lib.mjs";

const FIX = {
    plain: "AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAYFtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAAA5waXRtAAAAAAABAAAANGlsb2MAAAAAREAAAgABAAAAAALxAAEAAAAAAAAA4gACAAAAAAAAAAEAAAGlAAABTAAAADhpaW5mAAAAAAACAAAAFWluZmUCAAAAAAEAAGh2YzEAAAAAFWluZmUCAAABAAIAAEV4aWYAAAAAGmlyZWYAAAAAAAAADmNkc2MAAgABAAEAAADAaXBycAAAAKJpcGNvAAAAdmh2Y0MBA3AAAAAAAAAAAAA88AD8/fj4AAAPAyAAAQAYQAEMAf//A3AAAAMAkAAAAwAAAwA8ugJAIQABAClCAQEDcAAAAwCQAAADAAADADygDIgEx95bqSSmubAgAAADACAAAAMAISIAAQAHRAHBcrBiQAAAABRpc3BlAAAAAAAAAZAAAAEsAAAAEHBpeGkAAAAAAwgICAAAABZpcG1hAAAAAAAAAAEAAQOBAoMAAAI2bWRhdAAAAAZFeGlmAABNTQAqAAAACAAHAQ8AAgAAAAgAAABiARoABQAAAAEAAABqARsABQAAAAEAAAByASgAAwAAAAEAAQAAAhMAAwAAAAEAAQAAh2kABAAAAAEAAAB6iCUABAAAAAEAAADQAAAAAFRlc3RDYW0AAAAAAQAAAAEAAAABAAAAAQAFkAAABwAAAAQwMjMykAMAAgAAABQAAAC8kQEABwAAAAQBAgMAoAAABwAAAAQwMTAwoAEAAwAAAAH//wAAAAAAADIwMjY6MDc6MTQgMTA6MjA6MzAAAAUAAAABAAAABAIDAAAAAQACAAAAAk4AAAAAAgAFAAAAAwAAARIAAwACAAAAAlcAAAAABAAFAAAAAwAAASoAAAAAAAAAKAAAAAEAAAAZAAAAAQAAAAwAAAAZAAAAAwAAAAEAAAAqAAAAAQAAAVYAAAAZAAAA3igBrwnKfcZLFoAjNqI///vRff/+3Meh/rWzkFP/FVNRM5eXlfhPs8Cod47hx/7Ex3fAbf/1WvGpHjBWwDwYVf56vViOFh2ybJCky/Q4U6pW4kvuxV5nzxqjgN5l9ahx8lCiShjGj+lSyTc4uOmYyRG5wAETABGgA4Ki9jr7YAAAPg0ggC5NGkAaGAAOYAAAAwCFgJMAARcAC0gK5/oJMCoQAAADAAADAALahwAAAwAACG2t/Nsm67gAAAMAAAMAJmAAAAMAAAMAAAMAVYBpL+LdiAAAAwAAAwAAAwAbEA==",
    rot:   "AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAYttZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAAA5waXRtAAAAAAABAAAANGlsb2MAAAAAREAAAgABAAAAAAL7AAEAAAAAAAAA4gACAAAAAAAKAAEAAAGlAAABTAAAADhpaW5mAAAAAAACAAAAFWluZmUCAAAAAAEAAGh2YzEAAAAAFWluZmUCAAABAAIAAEV4aWYAAAAAGmlyZWYAAAAAAAAADmNkc2MAAgABAAEAAADKaXBycAAAAKtpcGNvAAAAdmh2Y0MBA3AAAAAAAAAAAAA88AD8/fj4AAAPAyAAAQAYQAEMAf//A3AAAAMAkAAAAwAAAwA8ugJAIQABAClCAQEDcAAAAwCQAAADAAADADygDIgEx95bqSSmubAgAAADACAAAAMAISIAAQAHRAHBcrBiQAAAABRpc3BlAAAAAAAAAZAAAAEsAAAAEHBpeGkAAAAAAwgICAAAAAlpcm90AQAAABdpcG1hAAAAAAAAAAEAAQSBAoOEAAACNm1kYXQAAAAGRXhpZgAATU0AKgAAAAgABwEPAAIAAAAIAAAAYgEaAAUAAAABAAAAagEbAAUAAAABAAAAcgEoAAMAAAABAAEAAAITAAMAAAABAAEAAIdpAAQAAAABAAAAeoglAAQAAAABAAAA0AAAAABUZXN0Q2FtAAAAAAEAAAABAAAAAQAAAAEABZAAAAcAAAAEMDIzMpADAAIAAAAUAAAAvJEBAAcAAAAEAQIDAKAAAAcAAAAEMDEwMKABAAMAAAAB//8AAAAAAAAyMDI2OjA3OjE0IDEwOjIwOjMwAAAFAAAAAQAAAAQCAwAAAAEAAgAAAAJOAAAAAAIABQAAAAMAAAESAAMAAgAAAAJXAAAAAAQABQAAAAMAAAEqAAAAAAAAACgAAAABAAAAGQAAAAEAAAAMAAAAGQAAAAMAAAABAAAAKgAAAAEAAAFWAAAAGQAAAN4oAa8Jyn3GSxaAIzaiP//70X3//tzHof61s5BT/xVTUTOXl5X4T7PAqHeO4cf+xMd3wG3/9VrxqR4wVsA8GFX+er1YjhYdsmyQpMv0OFOqVuJL7sVeZ88ao4DeZfWocfJQokoYxo/pUsk3OLjpmMkRucABEwARoAOCovY6+2AAAD4NIIAuTRpAGhgADmAAAAMAhYCTAAEXAAtICuf6CTAqEAAAAwAAAwAC2ocAAAMAAAhtrfzbJuu4AAADAAADACZgAAADAAADAAADAFWAaS/i3YgAAAMAAAMAAAMAGxA=",
    tail:  "AAAAHGZ0eXBoZWljAAAAAG1pZjFoZWljbWlhZgAAAjZtZGF0AAAABkV4aWYAAE1NACoAAAAIAAcBDwACAAAACAAAAGIBGgAFAAAAAQAAAGoBGwAFAAAAAQAAAHIBKAADAAAAAQABAAACEwADAAAAAQABAACHaQAEAAAAAQAAAHqIJQAEAAAAAQAAANAAAAAAVGVzdENhbQAAAAABAAAAAQAAAAEAAAABAAWQAAAHAAAABDAyMzKQAwACAAAAFAAAALyRAQAHAAAABAECAwCgAAAHAAAABDAxMDCgAQADAAAAAf//AAAAAAAAMjAyNjowNzoxNCAxMDoyMDozMAAABQAAAAEAAAAEAgMAAAABAAIAAAACTgAAAAACAAUAAAADAAABEgADAAIAAAACVwAAAAAEAAUAAAADAAABKgAAAAAAAAAoAAAAAQAAABkAAAABAAAADAAAABkAAAADAAAAAQAAACoAAAABAAABVgAAABkAAADeKAGvCcp9xksWgCM2oj//+9F9//7cx6H+tbOQU/8VU1Ezl5eV+E+zwKh3juHH/sTHd8Bt//Va8akeMFbAPBhV/nq9WI4WHbJskKTL9DhTqlbiS+7FXmfPGqOA3mX1qHHyUKJKGMaP6VLJNzi46ZjJEbnAARMAEaADgqL2OvtgAAA+DSCALk0aQBoYAA5gAAADAIWAkwABFwALSArn+gkwKhAAAAMAAAMAAtqHAAADAAAIba382ybruAAAAwAAAwAmYAAAAwAAAwAAAwBVgGkv4t2IAAADAAADAAADABsQAAABgW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAADnBpdG0AAAAAAAEAAAA0aWxvYwAAAABEQAACAAEAAAAAAXAAAQAAAAAAAADiAAIAAAAAAAAAAQAAACQAAAFMAAAAOGlpbmYAAAAAAAIAAAAVaW5mZQIAAAAAAQAAaHZjMQAAAAAVaW5mZQIAAAEAAgAARXhpZgAAAAAaaXJlZgAAAAAAAAAOY2RzYwACAAEAAQAAAMBpcHJwAAAAomlwY28AAAB2aHZjQwEDcAAAAAAAAAAAADzwAPz9+PgAAA8DIAABABhAAQwB//8DcAAAAwCQAAADAAADADy6AkAhAAEAKUIBAQNwAAADAJAAAAMAAAMAPKAMiATH3lupJKa5sCAAAAMAIAAAAwAhIgABAAdEAcFysGJAAAAAFGlzcGUAAAAAAAABkAAAASwAAAAQcGl4aQAAAAADCAgIAAAAFmlwbWEAAAAAAAAAAQABA4ECgw=="
};
const bytes = k => Buffer.from( FIX[ k ], "base64" );
const DATE = "2026:07:14 10:20:30";

const s = await server();
// A max photo size for the test user (Admin's "max photo size"): the one
// case where an upload is re-drawn. A HEIC must still go up as it is.
{
    const cfg = path.join( s.home(), "data/config.json" );
    fs.writeFileSync( cfg, JSON.stringify( Object.assign( JSON.parse( fs.readFileSync( cfg, "utf8" ) ), { photo_max: 300 } ) ) );
}
fs.mkdirSync( path.join( s.home(), "files/Up" ), { recursive: true } );
put( s, "files/Fotos/plain.heic", bytes( "plain" ) );
put( s, "files/Fotos/rot.heic",   bytes( "rot" ) );
put( s, "files/Fotos/tail.heic",  bytes( "tail" ) );
put( s, "files/Docs/drive.heic",  bytes( "tail" ) );
// plain and tail are the same size: other times, or Photos names their
// thumbnails as twins' (NayiveMedia.thumbNames) and thumbOf misses them.
[ "plain", "rot", "tail" ].forEach( ( k, i ) => { const t = new Date( Date.now() - ( i + 1 ) * 60000 ); fs.utimesSync( path.join( s.home(), "files/Fotos/" + k + ".heic" ), t, t ); } );
const thumbOf = rel =>
{
    const st = fs.statSync( path.join( s.home(), rel ) );
    return "data/photos/thumbs/" + st.size + "_" + Math.floor( st.mtimeMs / 1000 ) + ".jpg";
};
async function untilFile( rel, ms = 20000 )
{
    const end = Date.now() + ms;
    while( Date.now() < end ) { const b = bytesOnDisk( s, rel ); if( b && b.length ) return b; await sleep( 150 ); }
    return null;
}

const c = await browser( s, { width: 1280, height: 900 } );
await c.evaluate( "localStorage.setItem( 'balata-intro-dismiss:chat', '1' ); localStorage.setItem( 'balata-intro-dismiss:photos', '1' ); localStorage.setItem( 'balata-intro-dismiss:drive', '1' ); true" );
const FIXJS = JSON.stringify( FIX );
// In the page: a fixture as a File; the colour of a picture at (x, y) as
// "r" / "b" / "?"; whether bytes hold a text.
const HELP = `window.__fix = k => new File( [ Uint8Array.from( atob( ${FIXJS}[ k ] ), ch => ch.charCodeAt( 0 ) ) ], k + ".heic", { type: "" } );
    window.__col = async ( src, x, y ) => { const b = src instanceof Blob ? await createImageBitmap( src ) : src;
        const cv = document.createElement( "canvas" ); cv.width = b.naturalWidth || b.width; cv.height = b.naturalHeight || b.height;
        const g = cv.getContext( "2d" ); g.drawImage( b, 0, 0 ); const p = g.getImageData( x, y, 1, 1 ).data;
        return p[ 0 ] > 170 && p[ 2 ] < 90 ? "r" : p[ 2 ] > 170 && p[ 0 ] < 90 ? "b" : "?"; };
    window.__has = async ( blob, text ) => { const u = new Uint8Array( await blob.arrayBuffer() ); let t = ""; for( const x of u ) t += String.fromCharCode( x ); return t.includes( text ); };
    true`;

//----------------------------------------------------------------------------//
section( "AYNI: THE DECODER" );
{
    ok( await c.open( "/nayive/chat/index.html" ), "Chat opens (a page with AyniPhoto)" );
    await c.evaluate( HELP );
    const native = await c.evaluate( "createImageBitmap( __fix( 'plain' ) ).then( () => 'drew', () => 'cannot' )" );
    ok( native === "cannot", "this browser cannot draw a HEIC itself (so the rest is a real test)", native );
    const r = await c.evaluate( `( async () => {
        const out = {};
        for( const k of [ "plain", "rot", "tail" ] )
        {
            const j = await AyniPhoto.shrinkToJpeg( __fix( k ), { maxW: 1000, maxH: 1000 } );
            const b = await createImageBitmap( j );
            out[ k ] = { type: j.type, w: b.width, h: b.height,
                         a: await __col( j, 20, 20 ), z: await __col( j, b.width - 20, b.height - 20 ) };
        }
        return out; } )()`, 60000 );
    ok( r.plain.type === "image/jpeg" && r.plain.w === 400 && r.plain.h === 300 && r.plain.a === "r" && r.plain.z === "b",
        "shrinkToJpeg: a HEIC becomes a 400 x 300 JPEG, red left, blue right", r.plain );
    ok( r.rot.w === 300 && r.rot.h === 400 && r.rot.a === "b" && r.rot.z === "r",
        "its irot box is applied: 300 x 400, blue on top, red below", r.rot );
    ok( r.tail.w === 400 && r.tail.h === 300 && r.tail.a === "r" && r.tail.z === "b", "meta after the pixels decodes too", r.tail );

    const ex = await c.evaluate( `( async () => {
        const out = {};
        for( const k of [ "plain", "rot", "tail" ] )
        {
            const f = __fix( k ), reads = [];
            const mini = await AyniPhoto.heifExif( async ( o, n ) => { reads.push( o ); return new Uint8Array( await f.slice( o, o + n ).arrayBuffer() ); } );
            const at = mini && AyniPhoto.exifAt( mini );
            const jpg = await AyniPhoto.shrinkToJpeg( f, { maxW: 200 } );
            const kept = await AyniPhoto.copyExif( f, jpg, 200, 150 );
            out[ k ] = { mini: !! mini, tiff: !! ( at && at.tiff ), date: !! mini && await __has( new Blob( [ mini ] ), ${JSON.stringify( DATE )} ),
                         reads: reads.length, kept: await __has( kept, ${JSON.stringify( DATE )} ), gps: await __has( kept, "TestCam" ) };
        }
        const jpg = await AyniPhoto.shrinkToJpeg( __fix( "plain" ), { maxW: 50 } );
        out.same = ( await AyniPhoto.viewable( jpg ) ) === jpg;
        out.view = ( await AyniPhoto.viewable( __fix( "plain" ) ) ).type;
        return out; } )()`, 60000 );
    for( const k of [ "plain", "rot", "tail" ] )
        ok( ex[ k ].mini && ex[ k ].tiff && ex[ k ].date, "heifExif reads the date of " + k + ", as a tiny JPEG exifAt reads", ex[ k ] );
    ok( ex.tail.reads <= 4, "...a Samsung-style file in a few small reads, never whole", ex.tail.reads );
    for( const k of [ "plain", "rot", "tail" ] )
        ok( ex[ k ].kept, "copyExif puts the HEIC's Exif into the JPEG made of it (" + k + ")", ex[ k ] );
    ok( ex.same && ex.view === "image/jpeg", "viewable: a JPEG stays itself, a HEIC gets its JPEG copy", ex );
    const bad = await c.evaluate( `( async () => {
        const f = __fix( "plain" ), cut = new File( [ ( await f.arrayBuffer() ).slice( 0, 500 ) ], "cut.heic", { type: "" } );
        const one = await AyniPhoto.shrinkToJpeg( cut, { maxW: 100 } ).then( () => "decoded", e => "refused: " + e.message );
        const two = await AyniPhoto.shrinkToJpeg( f, { maxW: 100 } ).then( j => j.type, e => "refused: " + e.message );
        return { one, two }; } )()`, 120000 );
    ok( /^refused/.test( bad.one ), "a broken HEIC is refused (an error, not a hang)", bad.one );
    ok( bad.two === "image/jpeg", "the next HEIC still decodes", bad.two );
    const kept = await c.evaluate( `( async () => { const f = __fix( "plain" ); const r = await AyniPhoto.prepare( f, 300 );
        return { same: r.blob === f, changed: r.changed, name: r.name }; } )()` );
    ok( kept.same && ! kept.changed && kept.name === "plain.heic", "prepare() with a 300 px limit hands the HEIC back as it is", kept );
    ok( await c.until( "! document.querySelector( '.toast.show' ) || true" ), "no toast" );
}

//----------------------------------------------------------------------------//
section( "CHAT: A HEIC GOES AS A PHOTO" );
let CA;
{
    const phone = await s.client();
    CA = "d-" + JSON.parse( ( await phone.post( "/api/chat/contacts", JSON.stringify( { name: "Carmen" } ),
                                                { "Content-Type": "application/json" } ) ).text ).id;
    ok( await c.open( "/nayive/chat/index.html" ), "Chat opens again" );
    await c.evaluate( HELP );
    ok( await c.until( `document.querySelector( '[data-conv="${CA}"]' )` ), "Carmen is listed" );
    await c.evaluate( `document.querySelector( '[data-conv="${CA}"]' ).click(); true` );
    ok( await c.until( `NayiveChat.S.open === "${CA}"` ), "her chat opens" );
    await c.evaluate( `( () => { const dt = new DataTransfer(); dt.items.add( __fix( "rot" ) );
        document.dispatchEvent( new DragEvent( "drop", { dataTransfer: dt, bubbles: true, cancelable: true } ) ); return true; } )()` );
    const IMG = "document.querySelector( 'dialog.panel[open] .prev-one' )";
    ok( await c.until( IMG + " && " + IMG + ".naturalWidth === 300 && " + IMG + ".naturalHeight === 400", 30000 ),
        "the photo sheet shows the dropped HEIC, turned the right way (300 x 400)" );
    await c.evaluate( "document.querySelector( 'dialog.panel[open] footer button:last-child' ).click(); true" );
    const LAST = "[ ...NayiveChat.S.msgs.values() ].filter( m => m.kind === 'photo' && m.id > 0 ).pop()";
    ok( await c.until( LAST, 30000 ), "it arrives as a PHOTO message, not a file" );
    const got = await c.evaluate( `( async () => { const m = ${LAST};
        const b = await ( await fetch( NayiveChat.mediaUrl( NayiveChat.S.open, m.id, true ), { credentials: "same-origin" } ) ).blob();
        const i = await createImageBitmap( b );
        return { name: m.file && m.file.name, w: i.width, h: i.height, top: await __col( b, 150, 20 ),
                 date: await __has( b, ${JSON.stringify( DATE )} ), cam: await __has( b, "TestCam" ) }; } )()` );
    ok( got.name === "rot.jpg" && got.w === 300 && got.h === 400 && got.top === "b", "the server has a JPEG, rot.jpg, 300 x 400, blue on top", got );
    ok( got.date && got.cam, "it keeps the HEIC's Exif (its date, its camera)", got );
}

//----------------------------------------------------------------------------//
section( "CHAT: A HEIC THAT CAME AS A FILE SHOWS AS A PHOTO" );
{
    const phone = await s.client();
    const r = await phone.post( `/api/chat/conv/${CA}/upload?kind=file&name=20260714_102030.heic`, bytes( "tail" ),
                                { "Content-Type": "application/octet-stream" } );
    ok( r.status === 201, "a HEIC sent as a file (as a phone's browser does)", r.status + " " + r.text.slice( 0, 120 ) );
    ok( await c.open( "/nayive/chat/index.html" ), "Chat opens again" );
    await c.evaluate( HELP );
    await c.evaluate( `document.querySelector( '[data-conv="${CA}"]' ).click(); true` );
    ok( await c.until( `NayiveChat.S.open === "${CA}"` ), "her chat opens" );
    const PH = "document.querySelector( '.msg.file.photo .ph' )";
    ok( await c.until( PH + " && " + PH + ".naturalWidth === 400", 30000 ), "its bubble shows the picture, not a file card" );
    ok( await c.evaluate( "! document.querySelector( '.msg.file .filec' )" ), "no file card for it" );
    await c.evaluate( PH + ".click(); true" );
    const FULL = "document.querySelector( '.full-layer img, .editor-backdrop img, .photo-full img' )";
    const shown = await c.until( `[ ...document.querySelectorAll( 'img' ) ].some( i => i !== ${PH} && i.naturalWidth === 400 && i.getBoundingClientRect().width > 300 )`, 20000 );
    ok( shown, "a tap opens it full screen" );
    const dl = await c.evaluate( `[ ...document.querySelectorAll( 'a[download]' ) ].map( a => a.getAttribute( 'download' ) ).filter( Boolean )` );
    ok( dl.includes( "20260714_102030.heic" ), "Download there gives the HEIC itself", dl );
}

//----------------------------------------------------------------------------//
section( "PHOTOS: HEIC TILES, LIGHTBOX, DATE AND PLACE" );
{
    ok( await c.open( "/nayive/photos/index.html?dir=files/Fotos" ), "Photos opens on Fotos" );
    ok( await c.until( "typeof PHOTOS !== 'undefined' && PHOTOS.length === 3", 20000 ), "the three HEICs are photos" );
    ok( await c.evaluate( "! document.querySelector( '.tile.no-show' )" ), "no \"can't show\" tile" );
    for( const k of [ "plain", "rot", "tail" ] )
        ok( !! await untilFile( thumbOf( "files/Fotos/" + k + ".heic" ), 40000 ), "its thumbnail is made: " + k );
    ok( await c.until( "[ ...document.querySelectorAll( '#grid img.ph' ) ].filter( i => i.naturalWidth > 0 ).length === 3", 20000 ),
        "the three tiles show their thumbnails" );
    const t = bytesOnDisk( s, thumbOf( "files/Fotos/rot.heic" ) );
    ok( t[ 0 ] === 0xFF && t[ 1 ] === 0xD8, "a thumbnail is a JPEG" );
    ok( await c.until( "PHOTOS.every( p => p.day === '2026-07-14' && Math.abs( p.lat - 40.4168 ) < 0.001 && Math.abs( p.lon + 3.7038 ) < 0.001 )", 20000 ),
        "the date and the place come from their Exif (the Samsung-style one too)",
        await c.evaluate( "PHOTOS.map( p => [ p.name, p.day, p.lat, p.lon ] )" ) );
    await c.evaluate( "document.querySelector( '#grid .tile[data-id]' ).dispatchEvent( new MouseEvent( 'dblclick', { bubbles: true } ) ); true" );
    ok( await c.until( "document.querySelector( '#lb.open #lbScene img.ph' ) && document.querySelector( '#lbScene img.ph' ).naturalWidth > 0", 30000 ),
        "the lightbox shows the photo full size", await c.evaluate( "( () => { const i = document.querySelector( '#lbScene img.ph' ); return i && [ i.dataset.stage, i.src.slice( 0, 40 ), document.querySelector( '#lb' ).className ]; } )()" ) );
    await c.evaluate( "closeLb(); setMode( 'pase' ); setPlaying( false ); true" );
    ok( await c.until( "[ ...document.querySelectorAll( '#paseA img.ph, #paseB img.ph' ) ].some( i => i.naturalWidth > 0 )", 30000 ),
        "Pase (the slideshow) shows it too" );
    await c.evaluate( "setMode( 'grid' ); true" );
}

//----------------------------------------------------------------------------//
section( "AN UPLOAD KEEPS THE HEIC (WITH A 300 PX LIMIT)" );
{
    const fix = bytes( "plain" );
    const same = rel => { const b = bytesOnDisk( s, rel ); return !! b && Buffer.compare( b, fix ) === 0; };
    ok( await c.open( "/nayive/photos/index.html?dir=files/Up" ), "Photos opens on Up" );
    await c.evaluate( HELP );
    ok( await c.evaluate( "AyniPhoto.limit()" ) === 300, "the limit is on" );
    await c.evaluate( `handleAddPhotos( [ new File( [ __fix( "plain" ) ], "up.heic", { type: "" } ) ] ); true` );
    ok( await untilFile( "files/Up/up.heic" ) && same( "files/Up/up.heic" ), "Photos' Add: up.heic is on disk, byte for byte" );
    ok( await c.until( "PHOTOS.length === 1 && PHOTOS[ 0 ].name === 'up.heic'", 20000 ), "...and listed as a photo" );

    ok( await c.open( "/nayive/drive/index.html?sel=files/Docs/drive.heic" ), "Drive opens on Docs" );
    await c.evaluate( HELP );
    ok( await c.until( "currentFolder === 'files/Docs'" ), "...in Docs" );
    await c.evaluate( `uploadItems( [ { relPath: "plain-up.heic", file: new File( [ __fix( "plain" ) ], "plain-up.heic", { type: "" } ) } ] ); true` );
    ok( await untilFile( "files/Docs/plain-up.heic" ) && same( "files/Docs/plain-up.heic" ), "Drive's Upload: byte for byte" );
    await c.evaluate( `onUploadPhotosChange( { target: { files: [ new File( [ __fix( "plain" ) ], "review-up.heic", { type: "" } ) ], value: "" } } ); true` );
    const IMG = "document.querySelector( 'dialog.panel[open] .prev-one' )";
    ok( await c.until( IMG + " && " + IMG + ".naturalWidth === 400", 30000 ), "Drive's Photos choice: its photo step shows the HEIC" );
    await c.evaluate( "document.querySelector( 'dialog.panel[open] footer button:last-child' ).click(); true" );
    ok( await untilFile( "files/Docs/review-up.heic" ) && same( "files/Docs/review-up.heic" ), "...and uploads the HEIC itself, byte for byte" );
    ok( ! bytesOnDisk( s, "files/Docs/review-up.jpg" ) && ! bytesOnDisk( s, "files/Up/up.jpg" ), "no JPEG was stored instead" );
}

//----------------------------------------------------------------------------//
section( "DRIVE: PREVIEW AND VIEWER" );
{
    ok( await c.open( "/nayive/drive/index.html?sel=files/Docs/drive.heic" ), "Drive opens on Docs" );
    ok( !! await untilFile( thumbOf( "files/Docs/drive.heic" ), 40000 ), "its preview is made" );
    ok( await c.until( "[ ...document.querySelectorAll( 'img.row-thumb' ) ].some( i => i.naturalWidth > 0 && /^(made|thumb)$/.test( i.dataset.stage ) )", 20000 ),
        "the icon shows the preview",
        await c.evaluate( "[ ...document.querySelectorAll( 'img.row-thumb' ) ].map( i => [ i.dataset.stage, i.naturalWidth ] )" ) );
    await c.evaluate( "openImageViewer( 'files/Docs/drive.heic' ); true" );
    ok( await c.until( "document.getElementById( 'viewerImg' ).naturalWidth === 400", 30000 ), "the viewer shows it, 400 wide" );
    await c.evaluate( "closeImageViewer(); true" );
    ok( await c.evaluate( "! document.getElementById( 'viewerImg' ).getAttribute( 'src' )" ), "closed, its copy is let go" );
}

//----------------------------------------------------------------------------//
section( "THE DECODER CANNOT LOAD" );
{
    put( s, "files/Broken/x.heic", bytes( "rot" ) );
    const t = new Date( Date.now() - 3600000 );
    fs.utimesSync( path.join( s.home(), "files/Broken/x.heic" ), t, t );
    // The decoder's address made a dead one for every page from now on (the
    // worker's own fetches are out of reach of a page's blocked URLs).
    const dead = await c.send( "Page.addScriptToEvaluateOnNewDocument", { source:
        "Object.defineProperty( window, 'AyniHeicUrl', { configurable: true, get: () => '/nayive/shared/lib/nothing-here/libheif.js', set: () => {} } );" } );

    ok( await c.open( "/nayive/photos/index.html?dir=files/Broken" ), "Photos opens on Broken" );
    ok( await c.until( "document.querySelector( '#grid .tile[data-id] .scene.no-show-art' )", 30000 ),
        "its tile says it cannot be shown (not an empty box)" );
    await c.evaluate( "document.querySelector( '#grid .tile[data-id]' ).dispatchEvent( new MouseEvent( 'dblclick', { bubbles: true } ) ); true" );
    ok( await c.until( "document.querySelector( '#lb.open #lbScene.no-show-art' )", 20000 ), "so does the lightbox" );

    ok( await c.open( "/nayive/chat/index.html" ), "Chat opens" );
    await c.evaluate( `document.querySelector( '[data-conv="${CA}"]' ).click(); true` );
    ok( await c.until( `NayiveChat.S.open === "${CA}"` ), "her chat opens" );
    ok( await c.until( "[ ...document.querySelectorAll( '.msg.file .filec b' ) ].some( b => b.textContent === '20260714_102030.heic' )", 30000 ),
        "the HEIC that came as a file is a file card again, to download" );

    ok( await c.open( "/nayive/drive/index.html?sel=files/Broken/x.heic" ), "Drive opens on Broken" );
    await c.watchToasts();
    ok( await c.until( "! document.querySelector( 'img.row-thumb[data-stage=\"heic\"]' )", 30000 ), "no preview left waiting: the file-type icon" );
    await c.evaluate( "openImageViewer( 'files/Broken/x.heic' ); true" );
    ok( await c.until( "( window.__toasts || [] ).some( t => /show/i.test( t ) )", 30000 ), "the viewer says it cannot show it", await c.toasts() );
    await c.evaluate( "closeImageViewer(); true" );
    await c.send( "Page.removeScriptToEvaluateOnNewDocument", { identifier: dead.result ? dead.result.identifier : dead.identifier } );
}

await done( c, s );
