// store-lib.mjs - what the ds-store-*.mjs tests share (not a test itself:
// run.mjs only runs ds-*.mjs): a bare page with the REAL shared/ayni/ayni-store.js and
// three stores on it, a network the test can hold or cut, and a look into the
// browser's own storage.
//
//   stPage( s )        writes /nayive/st.html into the scratch server's apps
//   await c.open( "/nayive/st.html" )
//   in the page:  SM (merging, list of {id}), SC (conflicts), SP (plain);
//                 M = the "app model"; LOG = every PUT with its checks;
//                 EV = merged / conflict / saved events;
//                 offline( true|false ) = this tab's network really cut / back
//                   (the browser's own "offline" / "online" events too);
//                 hold( "PUT", "a.txt" ) ... release(); netDown = true (only /api/files fails);
//                 idb( store[, key] ), idbPut( store, record )
import fs from "node:fs";

const PAGE = `<!doctype html><meta charset=utf-8><title>st</title>
<script>
window.LOG = [];
window.EV  = [];
window.M   = {};
( function () {
    var f0 = window.fetch, waiting = [];
    window.holds = {};
    window.held = 0;
    window.netDown = false;
    window.hold = function ( method, part ) { window.holds[ method ] = part; };
    window.release = function () { var w = waiting; waiting = []; window.holds = {}; w.forEach( function ( f ) { f(); } ); };
    window.fetch = async function ( u, o ) {
        if( window.netWait ) await window.netWait;      // offline(): no request leaves before the network is as asked
        var m = ( o && o.method ) || "GET", url = String( u && u.url || u );
        if( window.netDown && url.indexOf( "/api/files" ) !== -1 ) throw new TypeError( "Failed to fetch" );
        var h = window.holds[ m ];
        if( h && url.indexOf( h ) !== -1 ) { window.held++; await new Promise( function ( r ) { waiting.push( r ); } ); }
        var r = await f0.apply( this, arguments );
        if( m === "PUT" ) {
            var hd = ( o && o.headers ) || {};
            LOG.push( { put: decodeURIComponent( url.replace( /^.*file=/, "" ) ), im: hd[ "If-Match" ] || null,
                        ius: hd[ "If-Unmodified-Since" ] || null, inm: hd[ "If-None-Match" ] || null, st: r.status } );
        }
        return r;
    };
} )();
// THIS tab's network cut (true) or given back (false) for real, through
// DevTools (lib.mjs, __dsNet): every request fails as on a train, and the
// browser itself fires "offline" / "online" - so the stores' own "online"
// handler sends what waits, as it does for a person. The cut lasts until
// offline( false ), across a reload too (that page cannot load meanwhile).
// The cut lands a moment later, so meanwhile navigator.onLine already says
// the new state and this page's fetch waits for it. Gives a promise (true).
( function () {
    var waiting = [];
    window.netWait = null;
    window.__netDone = function () {
        var r = waiting.shift();
        if( ! waiting.length ) { window.netWait = null; delete navigator.onLine; }   // the browser's own answer holds now
        if( r ) r( true );
    };
    window.offline = function ( on ) {
        if( typeof window.__dsNet !== "function" ) throw new Error( "offline(): this tab was not opened by lib.mjs (no __dsNet)" );
        Object.defineProperty( navigator, "onLine", { get: function () { return ! on; }, configurable: true } );
        window.netWait = new Promise( function ( r ) { waiting.push( r ); } );
        window.__dsNet( on ? "off" : "on" );
        return window.netWait;
    };
} )();
window.idb = function ( store, key ) {
    return new Promise( function ( res ) {
        var q = indexedDB.open( "nube-store" );
        q.onsuccess = function () {
            var db = q.result, os = db.transaction( store ).objectStore( store );
            var g = key === undefined ? os.getAll() : os.get( key );
            g.onsuccess = function () { db.close(); res( g.result === undefined ? null : g.result ); };
        };
    } );
};
window.idbPut = function ( store, rec ) {
    return new Promise( function ( res ) {
        var q = indexedDB.open( "nube-store" );
        q.onsuccess = function () {
            var db = q.result, tx = db.transaction( store, "readwrite" );
            tx.objectStore( store ).put( rec );
            tx.oncomplete = function () { db.close(); res( true ); };
        };
    } );
};
</script>
<script src="shared/i18n.js"></script>
<script src="shared/ayni/ayni-store.js"></script>
<script>
window.mergeList = function ( p, base, mine, theirs ) {
    return JSON.stringify( AyniStore.mergeLists( base ? JSON.parse( base ) : null, JSON.parse( mine ), JSON.parse( theirs ),
                                                   { id: function ( x ) { return x.id; } } ) );
};
var API = location.origin + "/api/files";
window.SM = AyniStore.createStore( { apiBase: API, conflicts: true, merge: mergeList } );
window.SC = AyniStore.createStore( { apiBase: API, conflicts: true } );
window.SP = AyniStore.createStore( { apiBase: API } );
SM.onMerged( function ( p, b ) { EV.push( { merged: p, body: b } ); } );
SC.onConflict( function ( p ) { EV.push( { conflict: p } ); } );
if( SM.onSaved ) SM.onSaved( function ( p, b, t, mine ) { EV.push( { saved: p, body: b, tag: t, mine: mine } ); } );
window.ids = function ( body ) { return JSON.parse( body ).map( function ( x ) { return x.id; } ).join( "," ); };
window.J = function ( p ) { return p.then( function ( r ) { return JSON.stringify( r ); } ); };
</script>`;

export function stPage( s )
{
    fs.writeFileSync( `${s.run}/apps/st.html`, PAGE );
}

// A file put by "the phone" (a second session), its answer checked.
export async function seed( phone, rel, body )
{
    const r = await phone.put( rel, body );
    if( r.status !== 200 && r.status !== 201 ) throw new Error( "seed " + rel + ": " + r.status + " " + r.text );
    return r;
}

// Waits until fn() is true (node side), up to ms.
export async function untilNode( fn, ms = 15000 )
{
    const end = Date.now() + ms;
    while( Date.now() < end )
    {
        try { if( await fn() ) return true; } catch {}
        await new Promise( r => setTimeout( r, 100 ) );
    }
    return false;
}
