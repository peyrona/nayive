// SEALED - a user-data write path (docs/sealed-crud.md): announce a change, keep it minimal, then `node tools/data-safety-test/run.mjs` must be ALL GREEN.
/* memory.js - the Assistant's memory: data/assistant/memory.md, plain text,
   one fact per line ("prefers a window seat", "passport expires 2029-03-01").

   The server only READS it (server/go/assistant*.go: its start goes to the
   model with every question). This page is its ONLY writer, through
   AyniStore (shared/ayni/ayni-store.js), from two places: the ⚙ dialog's
   Memory box (the whole text) and the "Note it" button under an answer (one
   line added).

     AssistantMemory.read()        Promise { ok, text }: ok false = it could not be
                                   read (no server and nothing cached, signed out) -
                                   never taken for an empty memory.
     AssistantMemory.save( text )  Promise true/false: the whole text, after a good read.
     AssistantMemory.append( line ) Promise true/false: a fresh read, then the line
                                   added at the end (nothing when it is there already).
     AssistantMemory.onChange( fn ) fn( text ) when a merge changed the text.

   SAVING - the Habits / Tasks rules: nothing is written before a good read;
   an unreachable file is never taken for an empty one; two devices that saved
   from the same copy are merged line by line (merge below): lines either side
   added are kept, a line one side removed goes, a line both kept stays. */
( function ()
{
    'use strict';

    var FILE = 'data/assistant/memory.md';
    var API  = ( window.AyniNames && window.AyniNames.api ) || '/api/';

    var store    = null;
    var readOnce = false;   // a good read came back: saving is allowed
    var lastBody = null;    // the text of the last good read or save
    var hear     = [];

    function lines( t ) { return String( t == null ? '' : t ).replace( /\r\n?/g, '\n' ).split( '\n' ); }
    function key( l )   { return l.trim(); }

    // Two devices saved from the same copy (ayni-store.js MERGE): theirs, less
    // the lines mine removed since base, plus the lines mine added since base
    // that theirs lacks - each put after the line it followed in mine, else at
    // the end. Blank lines are never added or removed by the merge. base null
    // (unknown): nothing is removed, only added.
    function merge( path, base, mine, theirs )
    {
        if( path !== FILE || typeof mine !== 'string' || typeof theirs !== 'string' ) return null;
        var b = base == null ? null : lines( base ).map( key ).filter( Boolean );
        var m = lines( mine ), mk = m.map( key );
        var out = lines( theirs );
        if( b )
        {
            var removed = b.filter( function ( l ) { return mk.indexOf( l ) === -1; } );
            out = out.filter( function ( l ) { return ! key( l ) || removed.indexOf( key( l ) ) === -1; } );
        }
        m.forEach( function ( l, i )
        {
            var k = key( l );
            if( ! k || ( b && b.indexOf( k ) !== -1 ) ) return;
            if( out.some( function ( o ) { return key( o ) === k; } ) ) return;
            var at = -1;
            for( var j = i - 1; j >= 0 && at === -1; j-- )
            {
                if( ! mk[ j ] ) continue;
                for( var n = out.length - 1; n >= 0; n-- ) if( key( out[ n ] ) === mk[ j ] ) { at = n; break; }
            }
            if( at === -1 ) { while( out.length && ! key( out[ out.length - 1 ] ) ) out.pop(); out.push( l ); }
            else out.splice( at + 1, 0, l );
        } );
        var text = out.join( '\n' );
        return text.trim() ? text.replace( /\n*$/, '\n' ) : '';
    }

    function start()
    {
        if( store ) return;
        store = AyniStore.createStore( { apiBase: location.origin + API + 'files', conflicts: true, merge: merge } );
        store.onMerged( function ( path, body )
        {
            if( path !== FILE || typeof body !== 'string' ) return;
            lastBody = body;
            hear.forEach( function ( fn ) { try { fn( body ); } catch( e ) {} } );
        } );
        window.addEventListener( 'pagehide', function () { try { store.flush(); } catch( e ) {} } );
    }

    async function read()
    {
        start();
        var res = await store.read( FILE );
        if( res.source === 'empty' ) { readOnce = true; lastBody = ''; return { ok: true, text: '' }; }
        if( typeof res.body === 'string' ) { readOnce = true; lastBody = res.body; return { ok: true, text: res.body }; }
        return { ok: false, text: '' };      // unknown / unauth: never "empty"
    }

    async function save( text )
    {
        if( ! readOnce ) return false;
        var body = String( text == null ? '' : text ).replace( /\r\n?/g, '\n' );
        if( body.trim() ) body = body.replace( /\n*$/, '\n' );
        else body = '';
        if( body === lastBody ) return true;
        lastBody = body;
        await store.write( FILE, body );
        return true;
    }

    async function append( line )
    {
        var l = String( line == null ? '' : line ).replace( /[\r\n]+/g, ' ' ).trim();
        if( ! l ) return false;
        var got = await read();
        if( ! got.ok ) return false;
        if( lines( got.text ).some( function ( x ) { return key( x ) === l; } ) ) return true;
        var text = got.text.replace( /\n*$/, '' );
        return save( ( text ? text + '\n' : '' ) + l + '\n' );
    }

    window.AssistantMemory = {
        read:     read,
        save:     save,
        append:   append,
        onChange: function ( fn ) { hear.push( fn ); },
        MAX:      8000,       // bytes the server reads (the rest is never sent to the model)
        merge:    merge       // for the data-safety test
    };
} )();
