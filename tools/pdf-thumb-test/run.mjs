// pdf-thumb-test/run.mjs - Drive's preview of a PDF: its first page, drawn by
// PDF.js in the browser (drive/thumbs.js).
//
//     node tools/pdf-thumb-test/run.mjs [--shot=file.png] [a.pdf ...]
//
// A made-up PDF gets a preview; a broken one keeps its icon; neither PDF
// changes; Photos' sweep keeps the preview. The PDFs named are copied to the
// scratch server and drawn too (their result is only printed). Never his data.
import fs from "node:fs";
import path from "node:path";
import { server, browser, ok, section, done, sleep } from "../data-safety-test/lib.mjs";
import { put, png, bytesOnDisk } from "../data-safety-test/office-lib.mjs";

const args = process.argv.slice( 2 );
const shot = ( args.find( a => a.startsWith( "--shot=" ) ) || "" ).slice( 7 );
const own  = args.filter( a => ! a.startsWith( "--" ) );

// One page, 200 x 300, its top half red.
const PDF = Buffer.from( "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 300]/Contents 4 0 R>>endobj\n" +
    "4 0 obj<</Length 29>>stream\n1 0 0 rg 0 150 200 150 re f  \nendstream endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n" );
const BAD = Buffer.from( "%PDF-1.4\nthis is not one\n" );

const s = await server();
put( s, "files/Docs/good.pdf", PDF );
put( s, "files/Docs/bad.pdf", BAD );
put( s, "files/Pics/a.png", png( 200, 0, 0 ) );      // Photos reads its scan cache only for an album with pictures
own.forEach( ( f, i ) => put( s, "files/Own/" + String( i ).padStart( 2, "0" ) + " " + path.basename( f ), fs.readFileSync( f ) ) );
const thumbOf = rel =>
{
    const st = fs.statSync( path.join( s.home(), rel ) );
    return "data/photos/thumbs/" + st.size + "_" + Math.floor( st.mtimeMs / 1000 ) + ".jpg";
};
const tile = name => `document.querySelector( '#listing .row[data-path$="${name}"] .row-ic' )`;

const c = await browser( s, { width: 1280, height: 900 } );
await c.evaluate( "localStorage.setItem( 'balata-intro-dismiss:drive', '1' ); localStorage.setItem( 'balata-intro-dismiss:photos', '1' ); true" );

section( "DRIVE: A PDF'S FIRST PAGE" );
{
    ok( await c.open( "/nayive/drive/?open=files/Docs", "/nayive/drive/" ), "Drive opens on Docs" );
    ok( await c.until( `( ( i ) => i && i.naturalWidth === 500 && i.naturalHeight === 750 )( ${tile( "good.pdf" )}.querySelector( 'img' ) )`, 30000 ), "the preview shows, 500 x 750" );
    const px = await c.evaluate( `( () => { const cv = document.createElement( 'canvas' ); cv.width = 500; cv.height = 750; const g = cv.getContext( '2d' );
        g.drawImage( ${tile( "good.pdf" )}.querySelector( 'img' ), 0, 0 ); return [ ...g.getImageData( 250, 100, 1, 1 ).data, ...g.getImageData( 250, 650, 1, 1 ).data ]; } )()` );
    ok( px && px[ 0 ] > 240 && px[ 1 ] < 20 && px[ 4 ] > 240 && px[ 5 ] > 240, "red on top, white below", px );
    ok( await c.until( `! ${tile( "bad.pdf" )}.querySelector( 'img' ) && ! ${tile( "bad.pdf" )}.classList.contains( 'has-thumb' )`, 30000 ), "a broken PDF keeps its icon" );
    ok( ! bytesOnDisk( s, thumbOf( "files/Docs/bad.pdf" ) ), "...and nothing is stored for it" );
    ok( bytesOnDisk( s, "files/Docs/good.pdf" ).equals( PDF ) && bytesOnDisk( s, "files/Docs/bad.pdf" ).equals( BAD ), "the PDFs are untouched" );
}

if( own.length )
{
    section( "THE PDFS NAMED" );
    await c.open( "/nayive/drive/?open=files/Own", "/nayive/drive/" );
    const t0 = Date.now();
    await c.until( `document.querySelectorAll( '#listing .row[data-path]' ).length === ${own.length}`, 20000 );
    const look = `[ ...document.querySelectorAll( '#listing .row[data-path]' ) ].map( r => { const i = r.querySelector( 'img.row-thumb' );
        return [ r.dataset.path.slice( 10 ), i ? i.dataset.stage + " " + i.naturalWidth + "x" + i.naturalHeight : "icon" ]; } )`;
    if( shot ) { await sleep( 700 ); await snap( shot.replace( /\.png$/, "-wait.png" ) ); }
    await c.until( `! document.querySelector( '#listing img.row-thumb[data-stage="heic"]' )`, 120000 );
    await sleep( 800 );
    console.log( ( Date.now() - t0 ) + " ms" );
    for( const [ n, r ] of await c.evaluate( look ) ) console.log( "   " + r.padEnd( 18 ) + n );
    if( shot ) await snap( shot );
}
async function snap( to )
{
    const r = await c.send( "Page.captureScreenshot", { format: "png" } );
    fs.writeFileSync( to, Buffer.from( ( r.result || r ).data, "base64" ) );
}

section( "PHOTOS: THE SWEEP KEEPS IT" );
{
    const ORPHAN = "data/photos/thumbs/999_1.jpg";
    put( s, ORPHAN, Buffer.from( "no file has this key" ) );
    ok( await c.open( "/nayive/photos/index.html?dir=files/Pics" ), "Photos opens" );
    ok( await c.until( "typeof SCAN_CACHE === 'object' && SCAN_CACHE.loaded && typeof sweepThumbs === 'function'", 20000 ), "(its scan cache is read)" );
    await c.evaluate( "( async () => { localStorage.removeItem( THUMB_SWEEP_KEY ); await sweepThumbs(); return true; } )()" );
    ok( ! bytesOnDisk( s, ORPHAN ), "an orphan goes" );
    ok( bytesOnDisk( s, thumbOf( "files/Docs/good.pdf" ) ), "the PDF's preview stays" );
}

await done( c, s );
