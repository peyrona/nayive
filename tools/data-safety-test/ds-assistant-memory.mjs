// ds-assistant-memory.mjs - the Assistant's memory (client/apps/assistant/memory.js,
// data/assistant/memory.md). The browser is its only writer (AyniStore); the
// server only reads it. A real page in Chromium, a second "device" over plain HTTP.
//
// AM1 "Note it" (append) makes the file; the same line twice is one line.
// AM2 another device saved meanwhile: its line and this page's both stay
//     (412 -> merge line by line).
// AM3 a line removed here while the other device added one: the removal and
//     the new line both hold.
// AM4 the merge itself: a base it does not know never drops a line.
// AM5 no server and nothing cached is not "an empty memory": nothing is written.
import fs from "node:fs";
import { server, browser, ok, section, done, onDisk, disk } from "./lib.mjs";

const F = "data/assistant/memory.md";
const s = await server();
// the admin switched the Assistant on for "test" (read on every request)
fs.writeFileSync( `${s.run}/config/assistant.json`, JSON.stringify( { users: [ "test" ] } ) );
const phone = await s.client();
const lines = () => ( onDisk( s, F ) || "" ).split( "\n" ).map( l => l.trim() ).filter( Boolean );
const has = pred => disk( () => pred( lines() ), 30000 );

const c = await browser( s );
await c.open( "/nayive/assistant/" );
await c.until( "window.AssistantMemory && window.AyniStore" );

//------------------------------------------------------------------------//
section( "AM1 · NOTE IT MAKES THE FILE, ONCE PER LINE" );
ok( await c.evaluate( "AssistantMemory.append( 'Prefers a window seat' )" ), "append says it is kept" );
ok( await has( l => l.length === 1 && l[ 0 ] === "Prefers a window seat" ), "the file holds the line", onDisk( s, F ) );
await c.evaluate( "AssistantMemory.append( '  Prefers a window seat ' )" );
await c.evaluate( "AssistantMemory.append( 'Passport expires 2029-03-01' )" );
ok( await has( l => l.length === 2 && l[ 1 ] === "Passport expires 2029-03-01" ), "the same line twice is one line; a new one is added", onDisk( s, F ) );
ok( ! await c.evaluate( "AssistantMemory.append( '   ' )" ), "a blank line is refused" );

//------------------------------------------------------------------------//
section( "AM2 · ANOTHER DEVICE SAVED MEANWHILE" );
{
    const text = await c.evaluate( "AssistantMemory.read().then( r => r.text )" );
    ok( ( await phone.put( F, onDisk( s, F ) + "Vegetarian\n" ) ).status === 200, "the other device saves a line" );
    // this page saves from its older copy: a 412, then the merge
    await c.evaluate( `AssistantMemory.save( ${JSON.stringify( text + "Aisle on night trains\n" )} )` );
    ok( await has( l => l.includes( "Vegetarian" ) && l.includes( "Aisle on night trains" ) &&
                        l.includes( "Prefers a window seat" ) && l.includes( "Passport expires 2029-03-01" ) ),
        "both new lines kept, none lost", onDisk( s, F ) );
}

//------------------------------------------------------------------------//
section( "AM3 · A REMOVAL HERE, A NEW LINE THERE" );
{
    const text = await c.evaluate( "AssistantMemory.read().then( r => r.text )" );
    ok( ( await phone.put( F, onDisk( s, F ) + "Allergic to penicillin\n" ) ).status === 200, "the other device adds a line" );
    const less = text.split( "\n" ).filter( l => l.trim() !== "Vegetarian" ).join( "\n" );
    await c.evaluate( `AssistantMemory.save( ${JSON.stringify( less )} )` );
    ok( await has( l => ! l.includes( "Vegetarian" ) && l.includes( "Allergic to penicillin" ) && l.includes( "Prefers a window seat" ) ),
        "the removed line goes, the other device's new line stays", onDisk( s, F ) );
}

//------------------------------------------------------------------------//
section( "AM4 · THE MERGE NEVER DROPS A LINE IT CANNOT TELL ABOUT" );
{
    const got = await c.evaluate( "AssistantMemory.merge( 'data/assistant/memory.md', null, 'a\\nmine\\n', 'a\\ntheirs\\n' )" );
    const l = got.split( "\n" ).filter( Boolean );
    ok( l.includes( "a" ) && l.includes( "mine" ) && l.includes( "theirs" ) && l.length === 3, "no base: every line kept once", got );
    ok( await c.evaluate( "AssistantMemory.merge( 'data/other.json', null, 'x', 'y' ) === null" ), "another file is never merged" );
}

//------------------------------------------------------------------------//
section( "AM5 · NO SERVER, NOTHING CACHED" );
{
    // A fresh profile whose memory GET never reaches the server (armed before
    // the page loads): it holds nothing, so append and save must not write.
    const before = onDisk( s, F );
    const c3 = await browser( s );
    const tg = ( await ( await fetch( `http://127.0.0.1:${c3.port}/json` ) ).json() ).find( t => t.id === c3.id );
    const ws = new WebSocket( tg.webSocketDebuggerUrl );
    await new Promise( ( r, j ) => { ws.onopen = r; ws.onerror = j; } );
    let armed = null, failed = 0;
    const on = new Promise( r => { armed = r; } );
    ws.onmessage = e =>
    {
        const m = JSON.parse( e.data );
        if( m.id === 1 ) armed();
        if( m.method !== "Fetch.requestPaused" ) return;
        failed++;
        ws.send( JSON.stringify( { id: 1000 + failed, method: "Fetch.failRequest", params: { requestId: m.params.requestId, errorReason: "InternetDisconnected" } } ) );
    };
    ws.send( JSON.stringify( { id: 1, method: "Fetch.enable", params: { patterns: [ { urlPattern: "*assistant%2Fmemory.md*" }, { urlPattern: "*assistant/memory.md*" } ] } } ) );
    await on;
    await c3.open( "/nayive/assistant/" );
    await c3.until( "window.AssistantMemory && window.AyniStore" );
    ok( ! await c3.evaluate( "AssistantMemory.read().then( r => r.ok )" ), "the read says it could not read (not empty)" );
    ok( ! await c3.evaluate( "AssistantMemory.append( 'from the offline page' )" ), "append is refused" );
    ok( ! await c3.evaluate( "AssistantMemory.save( '' )" ), "save is refused" );
    ok( failed > 0 && onDisk( s, F ) === before, "the file is untouched", failed );
    ws.close();
    c3.stop();
}

await done( c, s );
