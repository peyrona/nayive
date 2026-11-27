// ds-chat-rename.mjs - Chat after an admin rename (data-safety L3, for the
// Chat page itself): what ana's pages left waiting in the outbox ("u:ana")
// goes up as ana2's once she signs in again and opens Chat. Chat loads no
// shared/ayni/ayni-store.js, whose re-tag covered it only when another app
// was opened first: compose.js loadOutbox re-tags them itself, by the
// server's "nayive_was" cookie (core.js C.oldScopes) - only when its first
// name is the page's owner; another account's stay as they are.
import { server, browser, ok, section, done, sleep } from "./lib.mjs";

const s = await server( { ana: "aaa", beto: "bbb" } );
const ana = await s.client( "ana", "aaa" );
const CA = "d-" + JSON.parse( ( await ana.post( "/api/chat/contacts", JSON.stringify( { name: "Carmen" } ),
                                                { "Content-Type": "application/json" } ) ).text ).id;
const c = await browser( s, { user: "ana", lang: "es" } );
await c.evaluate( "localStorage.setItem( 'balata-intro-dismiss:chat', '1' ); true" );

const PUT = rec => `new Promise( r => { const q = indexedDB.open( 'nayive-drafts', 1 );
    q.onupgradeneeded = () => q.result.createObjectStore( 'drafts', { keyPath: 'app' } );
    q.onsuccess = () => { const tx = q.result.transaction( 'drafts', 'readwrite' ); tx.objectStore( 'drafts' ).put( ${ JSON.stringify( rec ) } );
        tx.oncomplete = () => { q.result.close(); r( true ); }; }; } )`;
// what waits in the outbox (IndexedDB "nayive-drafts", "chat:<cid>"): "<who> <text>"
const OUTBOX = `new Promise( r => { const q = indexedDB.open( 'nayive-drafts', 1 );
    q.onupgradeneeded = () => q.result.createObjectStore( 'drafts', { keyPath: 'app' } );
    q.onsuccess = () => { const g = q.result.transaction( 'drafts' ).objectStore( 'drafts' ).getAll();
        g.onsuccess = () => { r( g.result.filter( x => String( x.app ).startsWith( 'chat:' ) ).map( x => x.who + ' ' + ( x.body && x.body.text ) ) ); q.result.close(); }; };
    q.onerror = () => r( [ 'idb-error' ] ); } )`;
// a record as compose.js keeps one (outPut)
const rec = ( cid, who, conv, text ) => ( { app: "chat:" + cid, cid, who, api: "/api/chat", conv, body: { kind: "text", text, cid }, extra: null, at: Date.now(), dead: false } );

section( "L3 - CHAT: WHAT WAITED UNDER THE OLD NAME GOES UP AS THE NEW ONE" );
// what an earlier page of ana's left waiting (as an offline send does), and one of beto's
await c.evaluate( PUT( rec( "c1old", "u:ana", CA, "antes del cambio de nombre" ) ) );
await c.evaluate( PUT( rec( "c2beto", "u:beto", "d-nobody", "de beto" ) ) );
ok( ( await c.evaluate( OUTBOX ) ).length === 2, "two messages wait on this device: ana's and beto's", await c.evaluate( OUTBOX ) );

const admin = await s.client( "jefe", "secreto" );
const r = await admin.post( "/api/admin", JSON.stringify( { action: "rename-user", name: "ana", new_name: "ana2" } ), { "Content-Type": "application/json" } );
ok( r.status === 200, "the admin renames ana to ana2", r.text );
ok( await c.evaluate( `fetch( '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify( { user: 'ana2', password: 'aaa' } ) } ).then( r => r.status )` ) === 200, "ana2 signs in on this browser" );
ok( /nayive_was=/.test( await c.evaluate( "document.cookie" ) ), "(the server says her old names: nayive_was)", await c.evaluate( "document.cookie" ) );
const ana2 = await s.client( "ana2", "aaa" );
const onServer = async () => ( JSON.parse( ( await ana2.call( "GET", "/api/chat/conv/" + CA + "/messages" ) ).text ).msgs || [] )
                                 .filter( m => ! m.deleted ).map( m => m.text );

await c.open( "/nayive/chat/index.html" );
ok( await c.until( "window.NayiveChat && NayiveChat.S && NayiveChat.S.mode === 'owner' && NayiveChat.scope() === 'u:ana2'", 20000 ), "Chat opens as ana2" );
let got = [];
for( let i = 0; i < 100 && got.indexOf( "antes del cambio de nombre" ) === -1; i++ ) { got = await onServer(); await sleep( 150 ); }
ok( got.indexOf( "antes del cambio de nombre" ) !== -1, "ana's waiting message goes up, in ana2's chat with Carmen", got );
ok( got.length === 1, "...once", got );
ok( await c.until( OUTBOX + ".then( l => ! l.some( x => / antes del cambio de nombre$/.test( x ) ) )", 8000 ), "...and leaves the outbox", await c.evaluate( OUTBOX ) );
ok( ( await c.evaluate( OUTBOX ) ).indexOf( "u:beto de beto" ) !== -1, "beto's stays as it was (another account)", await c.evaluate( OUTBOX ) );

await done( c, s );
