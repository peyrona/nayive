// ds-write-roundtrip.mjs - Write opens a real .docx, the user types, Ctrl+S:
// what reaches the FILE (audit 2026-11-27, C3-01 / T1a-02: no test saved a
// .docx through Write - exportBytes, loadIntoEditor and withHeadings had no
// round trip). fixtures/roundtrip.docx (fixtures/make-office.mjs): "Normal"
// only, as files from outside Word come, a numbered list, bold, docProps.
//
// The two zips are compared part by part by MEANING with the smoke's
// zipdiff (tools/docx-editor-smoke/zipdiff: the engine re-serialises every
// part it keeps, so bytes always differ). What may differ, and why:
//   - word/document.xml: ONE block, the paragraph typed into;
//   - word/styles.xml: Heading 1-3 added (Write does it on opening, as Word
//     does when one is used: write/docx-patch.js withHeadingStyles) - every
//     style the file had is still there.
// Nothing lost, nothing broken (zipdiff "problems"), the original kept as
// files/.bak/, and Write opens what it saved.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { server, browser, ok, section, done, disk, sleep, REPO, GO } from "./lib.mjs";
import { put, bytesOnDisk, unzipText } from "./office-lib.mjs";

const HERE  = path.dirname( new URL( import.meta.url ).pathname );
const ORIG  = fs.readFileSync( path.join( HERE, "fixtures/roundtrip.docx" ) );
const F     = "files/roundtrip.docx";
const TYPED = "Añadido: ";

// The parts that may change, by meaning (see above).
const MAY_CHANGE = [ "word/document.xml", "word/styles.xml" ];

const s = await server();
put( s, F, ORIG );
const c = await browser( s );
const tmp = fs.mkdtempSync( path.join( os.tmpdir(), "ds-write-rt-" ) );

// zipdiff's answer: { same, total, changed, blocks, lost, added, problems }.
function zipdiff( a, b )
{
    fs.writeFileSync( path.join( tmp, "a.docx" ), a );
    fs.writeFileSync( path.join( tmp, "b.docx" ), b );
    const r = spawnSync( GO, [ "-C", path.join( REPO, "tools" ), "run", "./docx-editor-smoke/zipdiff", path.join( tmp, "a.docx" ), path.join( tmp, "b.docx" ) ], { encoding: "utf8" } );
    try { return JSON.parse( r.stdout ); } catch { return { error: ( r.stderr || "" ).trim() || "no answer", lost: [ "?" ], problems: [ "?" ], changed: [ "?" ] }; }
}
// The text of each paragraph of word/document.xml.
const paragraphs = xml => ( String( xml ).match( /<w:p\b[\s\S]*?<\/w:p>/g ) || [] )
    .map( p => ( p.match( /<w:t\b[^>]*>[^<]*<\/w:t>/g ) || [] ).map( t => t.replace( /<[^>]*>/g, "" ) ).join( "" ) );
const styleIds = xml => ( String( xml ).match( /w:styleId="[^"]*"/g ) || [] ).map( a => a.slice( 11, -1 ) );
const PAGE_TEXT = "( document.querySelector( '.docx-page' ) || {} ).textContent || ''";

try
{
    section( "C3-01 · WRITE: OPEN A .DOCX, TYPE, CTRL+S" );

    ok( await c.open( "/nayive/write/?file=" + F, "/nayive/write/" ), "Write opens files/roundtrip.docx" );
    ok( await c.until( `document.getElementById( 'editor' ).classList.contains( 'is-ready' ) && ( ${PAGE_TEXT} ).indexOf( 'Primera línea' ) !== -1`, 30000 ),
        "its text is on screen" );
    ok( bytesOnDisk( s, F ).equals( ORIG ), "opening it writes nothing" );

    // Typed the way a person does: a click on the first line, Ctrl+Home, the
    // text. The line is brought to the middle first: at the top it sits under
    // the toolbar, and the click would land there.
    await c.send( "Page.bringToFront" );
    const at = await c.evaluate( `( () => { const l = document.querySelector( '.docx-page .docx-line' ); l.scrollIntoView( { block: 'center' } );
        const r = l.getBoundingClientRect(), x = r.left + 4, y = r.top + r.height / 2;
        return { x, y, onPage: !! document.elementFromPoint( x, y ).closest( '.docx-page' ) }; } )()` );
    ok( at.onPage, "(the first line is in sight, nothing over it)", at );
    for( const type of [ "mouseMoved", "mousePressed", "mouseReleased" ] )
        await c.send( "Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 } );
    for( const type of [ "rawKeyDown", "keyUp" ] )
        await c.send( "Input.dispatchKeyEvent", { type, modifiers: 2, key: "Home", code: "Home", windowsVirtualKeyCode: 36, nativeVirtualKeyCode: 36 } );
    await c.send( "Input.insertText", { text: TYPED } );
    ok( await c.until( `( ${PAGE_TEXT} ).indexOf( ${JSON.stringify( TYPED + "Primera" )} ) !== -1` ), "the typed text shows, at the start" );

    await sleep( 300 );          // the engine's own change event, then Ctrl+S
    for( const type of [ "rawKeyDown", "keyUp" ] )
        await c.send( "Input.dispatchKeyEvent", { type, modifiers: 2, key: "s", code: "KeyS", windowsVirtualKeyCode: 83, nativeVirtualKeyCode: 83 } );
    ok( await disk( () => { const b = bytesOnDisk( s, F ); return b && ! b.equals( ORIG ); }, 20000 ), "Ctrl+S writes the file" );
    ok( await c.until( "document.getElementById( 'savedAt' ).dataset.state === 'saved'", 20000 ), "and the page says saved" );

    const saved = bytesOnDisk( s, F );
    ok( saved && saved[ 0 ] === 0x50 && saved[ 1 ] === 0x4B, "what is on disk is a zip (a .docx)" );

    section( "THE TWO FILES, PART BY PART (BY MEANING)" );

    const d = zipdiff( ORIG, saved );
    ok( ! d.error, "zipdiff reads both", d.error );
    ok( d.lost.length === 0, "no part of the file is lost", d );
    ok( d.problems.length === 0, "nothing in the saved file is broken (relationships, r:id, mc:Ignorable)", d.problems );
    ok( d.changed.every( n => MAY_CHANGE.includes( n ) ), "only " + MAY_CHANGE.join( " and " ) + " changed - the rest means the same", d.changed );
    ok( d.blocks === 1, "in the body, one block changed: the paragraph typed into", d );

    const was = paragraphs( unzipText( ORIG, "word/document.xml" ) );
    const now = paragraphs( unzipText( saved, "word/document.xml" ) );
    ok( now[ 0 ] === TYPED + was[ 0 ], "the first paragraph: the typed text, then what was there", now[ 0 ] );
    ok( JSON.stringify( now.slice( 1 ) ) === JSON.stringify( was.slice( 1 ) ), "every other paragraph says what it said", now );
    const doc = unzipText( saved, "word/document.xml" ) || "";
    ok( ( doc.match( /<w:numId w:val="1"\/>/g ) || [] ).length === 2, "the two list items are still numbered (list 1)", doc.slice( 0, 600 ) );
    ok( /<w:b\/>[\s\S]*?Texto en negrita/.test( doc ), "the bold is still bold" );

    const st = styleIds( unzipText( saved, "word/styles.xml" ) );
    ok( styleIds( unzipText( ORIG, "word/styles.xml" ) ).every( id => st.includes( id ) ), "every style the file had is still there", st );
    ok( [ "Heading1", "Heading2", "Heading3" ].every( id => st.includes( id ) ), "plus Heading 1-3 (added on opening, as Word does)", st );
    ok( /Ida y vuelta/.test( unzipText( saved, "docProps/core.xml" ) || "" ), "the document's title (docProps) is kept" );

    section( "THE PREVIOUS COPY, AND OPENING WHAT WAS SAVED" );

    const bak = bytesOnDisk( s, "files/.bak/roundtrip.docx" );
    ok( bak && bak.equals( ORIG ), "the first save kept the original, byte for byte, as files/.bak/roundtrip.docx", bak && bak.length );

    await c.send( "Page.navigate", { url: "about:blank" } );
    await c.until( "location.href === 'about:blank'" );
    ok( await c.open( "/nayive/write/?file=" + F, "/nayive/write/" ), "Write opens the saved file again" );
    ok( await c.until( `document.getElementById( 'editor' ).classList.contains( 'is-ready' ) && ( ${PAGE_TEXT} ).indexOf( ${JSON.stringify( TYPED + "Primera" )} ) !== -1`, 30000 ),
        "and shows the typed text" );
    ok( await c.evaluate( `( ${PAGE_TEXT} ).indexOf( 'Texto en negrita' ) !== -1` ), "and the rest" );
    ok( bytesOnDisk( s, F ).equals( saved ), "opening it again writes nothing" );
}
catch( e ) { ok( false, "the test itself threw", String( e && e.stack || e ) ); }

fs.rmSync( tmp, { recursive: true, force: true } );
const ex = c.logs.filter( l => /^EXCEPTION/.test( l ) );
ok( ex.length === 0, "no exception in the page", ex );
await done( c, s );
