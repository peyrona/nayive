// ds-image-note-unread.mjs - Image never deletes or writes over a photo's
// note it could not read when it opened (audit 2026-11-27, C5-01).
//
// The notes' first read fails (a 5xx, a dropped connection): the box is
// empty, but the picture has a note on the server. The server is back by the
// time of ✓. An edit + ✓ with the box left empty keeps that note; text typed
// in the box is asked about first - No leaves the note on disk and says
// neither "saved" nor "could not be saved", Replace writes it. A read that
// is only slow keeps the box read-only until the note is in, so nothing
// typed is lost under it - and an edit + ✓ made before it is back leaves
// the note alone too.
import { server, browser, ok, section, done, onDisk, sleep } from "./lib.mjs";
import { put, png, PW } from "./office-lib.mjs";

const s = await server();
const NOTES = "data/photos/comments.json";
const note = () => { try { return JSON.parse( onDisk( s, NOTES ) )[ "files/p.png" ]; } catch { return undefined; } };
put( s, "files/p.png", png( 200, 0, 0 ) );
put( s, NOTES, JSON.stringify( { "files/p.png": "old note" } ) );
const c = await browser( s, { width: 1280, height: 900 } );

// The notes' GETs fail (503) while window.__failNotes, or wait
// window.__slowNotes ms first - set on every load, before the page's scripts.
// window.__notesTries counts them.
await c.send( "Page.addScriptToEvaluateOnNewDocument", { source: `( () => {
    window.__notesTries = 0;
    try { const m = sessionStorage.getItem( 'ds-notes' );
          window.__failNotes = m === 'fail'; window.__slowNotes = m === 'slow' ? 2500 : 0; window.__slowFirst = m === 'slowfirst' ? 8000 : 0; } catch( e ) {}
    const f = window.fetch;
    window.fetch = async function ( u, o ) {
        if( String( u ).indexOf( encodeURIComponent( 'data/photos/comments.json' ) ) !== -1 && ( ! o || ! o.method || o.method === 'GET' ) ) {
            window.__notesTries++;
            if( window.__failNotes ) return new Response( 'busy', { status: 503 } );
            if( window.__slowNotes ) await new Promise( r => setTimeout( r, window.__slowNotes ) );
            if( window.__slowFirst && window.__notesTries === 1 ) await new Promise( r => setTimeout( r, window.__slowFirst ) );
        }
        return f.apply( this, arguments ); }; } )()` } );

async function imagePage( mode )
{
    await c.evaluate( "sessionStorage.setItem( 'ds-notes', " + JSON.stringify( mode ) + " ); true" ).catch( () => {} );
    await c.open( "/nayive/image/?file=files/p.png", "/nayive/image/" );
    await c.evaluate( PW + "( window )" );
    return c.until( "document.querySelector('[data-ie=rotate]:not([aria-disabled=true])') && document.getElementById('editorSaveBtn').ariaDisabled !== 'true'", 30000 );
}
// Until the notes' reads have stopped (their retries over): the box is
// writable again then, and the read is over.
async function readsOver()
{
    let last = -1, same = 0;
    for( let i = 0; i < 150 && same < 15; i++ )
    {
        const n = await c.evaluate( "window.__notesTries" );
        if( n === last && n > 0 ) same++; else same = 0;
        last = n;
        await sleep( 200 );
    }
    return last > 0 && await c.until( "! document.getElementById('editorComment').readOnly", 5000 );
}
const check  = () => c.evaluate( "document.getElementById('editorSaveBtn').click(), true" );
const typeIn = text => c.evaluate( "( b => { b.value = " + JSON.stringify( text ) + "; b.dispatchEvent( new Event( 'input', { bubbles: true } ) ); } )( document.getElementById('editorComment') ), true" );
const asked  = () => c.until( "window.__sheet().indexOf( Ayni.t( 'image.noteUnread' ) ) !== -1", 8000 );
const toast  = key => c.until( "( window.__toasts || [] ).some( t => t.indexOf( Ayni.t( " + JSON.stringify( key ) + " ) ) !== -1 )", 20000 );
async function flip()
{
    await c.evaluate( "document.querySelector('[data-ie=rotate]').click(), true" );
    await c.until( "document.querySelector('[data-ie=flipH]')" );
    await c.evaluate( "document.querySelector('[data-ie=flipH]').click(), true" );
}

//----------------------------------------------------------------------------//
section( "C5-01 · THE NOTES COULD NOT BE READ: AN EDIT + ✓ WITH AN EMPTY BOX KEEPS THE NOTE" );
{
    ok( await imagePage( "fail" ), "p.png is open in the editor" );
    ok( await readsOver(), "the notes' read failed on opening" );
    ok( await c.evaluate( "document.getElementById('editorComment').value === ''" ), "the box is empty: the note was never shown" );
    await c.evaluate( "window.__failNotes = false; window.__toasts = []; true" );     // the server is back
    await flip();
    await check();
    ok( await toast( "drive.imageSaved" ), "the edit is saved", await c.toasts() );
    ok( ! await c.evaluate( "window.__sheet()" ), "nothing was asked (nothing typed)" );
    await sleep( 800 );
    ok( note() === "old note", "the note is still on disk", onDisk( s, NOTES ) );
}

//----------------------------------------------------------------------------//
section( "C5-01 · TYPED TEXT, A NOTE-ONLY ✓: ASKED FIRST" );
{
    ok( await imagePage( "fail" ), "p.png is open again" );
    ok( await readsOver(), "the notes' read failed on opening" );
    await c.evaluate( "window.__failNotes = false; window.__toasts = []; true" );
    await typeIn( "typed here" );
    await check();
    ok( await asked(), "✓ asks before the text goes over a note never shown", await c.evaluate( "window.__sheet()" ) );
    await c.evaluate( "( b => b && b.click() )( document.querySelector('dialog.panel[open] button[data-close]') ), true" );     // No
    await sleep( 1500 );
    ok( note() === "old note", "No: the note on disk is untouched", onDisk( s, NOTES ) );
    const words = await c.evaluate( "[ Ayni.t( 'photos.commentSaveFailed' ), Ayni.t( 'drive.imageSaved' ) ]" );
    const ts = await c.toasts();
    ok( ! ts.some( t => words.some( w => t.indexOf( w ) !== -1 ) ), "No: neither \"saved\" nor \"could not be saved\"", ts );
    ok( await c.evaluate( "document.getElementById('editorComment').value === 'typed here'" ), "the text stays in the box" );

    await check();
    ok( await asked(), "✓ again asks again", await c.evaluate( "window.__sheet()" ) );
    await c.evaluate( "window.__pressConfirm()" );                                        // Replace
    ok( await toast( "drive.imageSaved" ), "Replace: saved", await c.toasts() );
    await sleep( 500 );
    ok( note() === "typed here", "...and the note on disk is the text", onDisk( s, NOTES ) );

    // the note is known now: a later ✓ asks nothing
    await c.evaluate( "window.__toasts = []; true" );
    await typeIn( "typed again" );
    await check();
    ok( await toast( "drive.imageSaved" ), "a later ✓ saves with no question", await c.evaluate( "window.__sheet()" ) );
    await sleep( 500 );
    ok( note() === "typed again", "...and writes it", onDisk( s, NOTES ) );
}

//----------------------------------------------------------------------------//
section( "C5-01 · A SLOW READ: THE BOX WAITS FOR THE NOTE" );
{
    ok( await imagePage( "slow" ), "p.png is open, its notes on their way" );
    ok( await c.evaluate( "document.getElementById('editorComment').readOnly && window.__notesTries > 0" ), "the box is read-only while the note is on its way" );
    ok( await c.until( "document.getElementById('editorComment').value === 'typed again' && ! document.getElementById('editorComment').readOnly", 10000 ),
        "then the note shows, and the box can be written in" );
}

//----------------------------------------------------------------------------//
section( "C5-01 · AN EDIT + ✓ WHILE THE FIRST READ IS STILL ON ITS WAY KEEPS THE NOTE" );
{
    ok( await imagePage( "slowfirst" ), "p.png is open, its notes' first read held back 8 s" );
    ok( await c.evaluate( "window.__notesTries === 1 && document.getElementById('editorComment').value === ''" ), "the note's read is still on its way" );
    await c.evaluate( "window.__toasts = []; true" );
    await flip();
    await check();
    ok( await c.until( "( window.__toasts || [] ).some( t => t.indexOf( Ayni.t( 'drive.imageSaved' ) ) !== -1 )", 7000 ), "the edit is saved before the read is back", await c.toasts() );
    await sleep( 500 );
    ok( note() === "typed again", "the note is still on disk", onDisk( s, NOTES ) );
    ok( await c.until( "document.getElementById('editorComment').value === 'typed again'", 12000 ), "then the read comes back: the box shows it" );
    await c.evaluate( "sessionStorage.removeItem( 'ds-notes' ); true" );
}

await done( c, s );
