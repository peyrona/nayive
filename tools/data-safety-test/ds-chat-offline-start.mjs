// ds-chat-offline-start.mjs - the owner's Chat page that STARTED with no
// network (the PWA opened from the service worker's cache, in a tunnel) keeps
// what is sent in the outbox, and sends it once the network is back
// (audit 2026-11-27, C6-01; data-safety J2).
//
// Its whoami cannot be asked: the owner is read from the readable cookie
// "nayive_who" the page loaded with (core.js C.whoami), and asked again on
// "online" - the server's answer wins. A message kept under a cookie that
// named another account never goes up as this one: it stays on the device.
//
// The tests bypass the service worker, so "started offline" is stood in for
// in the page (an emulated offline network would stop the page itself from
// loading, see ds-chat.mjs): while sessionStorage "ds-offline" is "1",
// navigator.onLine is false and every /api/ call fails as a dead network does.
import { server, browser, ok, section, done, sleep } from "./lib.mjs";

const s = await server();
const phone = await s.client();       // the owner on another device: the server's view
const CA = "d-" + JSON.parse( ( await phone.post( "/api/chat/contacts", JSON.stringify( { name: "Carmen" } ),
                                                  { "Content-Type": "application/json" } ) ).text ).id;
const onServer = async () => ( JSON.parse( ( await phone.call( "GET", "/api/chat/conv/" + CA + "/messages" ) ).text ).msgs || [] )
                                 .filter( m => ! m.deleted ).map( m => m.text );

const c = await browser( s, { lang: "es" } );
await c.evaluate( "localStorage.setItem( 'balata-intro-dismiss:chat', '1' ); true" );
// sessionStorage "ds-who": the nayive_who cookie names that account as the page loads.
await c.send( "Page.addScriptToEvaluateOnNewDocument", { source: `( () => {
    const off = () => { try { return sessionStorage.getItem( 'ds-offline' ) === '1'; } catch( e ) { return false; } };
    Object.defineProperty( Navigator.prototype, 'onLine', { configurable: true, get: () => ! off() } );
    try { const w = sessionStorage.getItem( 'ds-who' ); if( w ) document.cookie = 'nayive_who=' + w + '; Path=/; SameSite=Lax'; } catch( e ) {}
    const f = window.fetch;
    window.fetch = function ( u, o ) {
        if( off() && /\\/api\\//.test( String( u ) ) ) return Promise.reject( new TypeError( 'Failed to fetch' ) );
        return f.apply( this, arguments ); }; } )()` } );

// what waits in the outbox (IndexedDB "nayive-drafts", "chat:<cid>"): "<who> <text>"
const OUTBOX = `new Promise( r => { const q = indexedDB.open( 'nayive-drafts', 1 );
    q.onupgradeneeded = () => q.result.createObjectStore( 'drafts', { keyPath: 'app' } );
    q.onsuccess = () => { const g = q.result.transaction( 'drafts' ).objectStore( 'drafts' ).getAll();
        g.onsuccess = () => { r( g.result.filter( x => String( x.app ).startsWith( 'chat:' ) ).map( x => x.who + ' ' + ( x.body && x.body.text ) ) ); q.result.close(); }; };
    q.onerror = () => r( [ 'idb-error' ] ); } )`;
const PAGE = "/nayive/chat/index.html";
const load = async () => { await c.open( PAGE ); return c.until( "window.NayiveChat && NayiveChat.S && NayiveChat.S.mode === 'owner' && typeof NayiveChat.sendMsg === 'function'", 20000 ); };
const send = text => c.evaluate( `NayiveChat.sendMsg( { kind: 'text', text: ${ JSON.stringify( text ) } }, ${ JSON.stringify( CA ) } ), true` );
const back = () => c.evaluate( "sessionStorage.setItem( 'ds-offline', '0' ); sessionStorage.removeItem( 'ds-who' ); window.dispatchEvent( new Event( 'online' ) ); true" );

section( "C6-01 - STARTED WITH NO NETWORK: WHAT IS SENT IS KEPT, AND GOES ONCE THE NETWORK IS BACK" );
await c.evaluate( "sessionStorage.setItem( 'ds-offline', '1' ); true" );
ok( await load(), "Chat starts with no network" );
ok( await c.evaluate( "navigator.onLine === false" ), "(navigator.onLine is false)" );
ok( await c.until( "NayiveChat.scope() === 'u:test'", 8000 ), "its owner is known all the same (the cookie)", await c.evaluate( "NayiveChat.scope()" ) );
await send( "hola desde el túnel" );
ok( await c.until( OUTBOX + ".then( l => l.indexOf( 'u:test hola desde el túnel' ) !== -1 )", 8000 ), "the message waits in the outbox", await c.evaluate( OUTBOX ) );

ok( await load(), "reloaded, still with no network" );
await sleep( 1500 );
ok( ( await c.evaluate( OUTBOX ) ).indexOf( "u:test hola desde el túnel" ) !== -1, "the message is still kept on the device", await c.evaluate( OUTBOX ) );
ok( ( await onServer() ).length === 0, "nothing reached the server yet" );

await back();
let got = [];
for( let i = 0; i < 100 && got.indexOf( "hola desde el túnel" ) === -1; i++ ) { got = await onServer(); await sleep( 150 ); }
ok( got.indexOf( "hola desde el túnel" ) !== -1, "the network is back: it reaches the server by itself", got );
ok( got.length === 1, "...once", got );
ok( await c.until( OUTBOX + ".then( l => l.length === 0 )", 8000 ), "...and leaves the outbox", await c.evaluate( OUTBOX ) );
ok( await c.evaluate( "NayiveChat.whoGuessed() === false && NayiveChat.scope() === 'u:test'" ), "the server's answer stands now" );

section( "C6-01 - A COOKIE THAT NAMED ANOTHER ACCOUNT: WHAT IS KEPT UNDER IT NEVER GOES UP AS THIS ONE" );
await c.evaluate( "sessionStorage.setItem( 'ds-offline', '1' ); sessionStorage.setItem( 'ds-who', 'user%3Abob' ); true" );
ok( await load(), "Chat starts with no network, the cookie saying bob" );
ok( await c.until( "NayiveChat.scope() === 'u:bob' && NayiveChat.whoGuessed()", 8000 ), "it goes by the cookie until the server answers", await c.evaluate( "NayiveChat.scope()" ) );
await send( "de bob" );
ok( await c.until( OUTBOX + ".then( l => l.indexOf( 'u:bob de bob' ) !== -1 )", 8000 ), "kept under bob", await c.evaluate( OUTBOX ) );
await back();
ok( await c.until( "NayiveChat.scope() === 'u:test' && ! NayiveChat.whoGuessed()", 8000 ), "the network is back: the server says test", await c.evaluate( "NayiveChat.scope()" ) );
await sleep( 2500 );
ok( ( await onServer() ).indexOf( "de bob" ) === -1, "bob's message did not go up as test", await onServer() );
ok( ( await c.evaluate( OUTBOX ) ).indexOf( "u:bob de bob" ) !== -1, "...it stays on the device, for bob", await c.evaluate( OUTBOX ) );

await done( c, s );
