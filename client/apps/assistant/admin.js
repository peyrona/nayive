/* assistant/admin.js - Admin › Assistant: how the model is reached (the
 * admin's ChatGPT plan through the local bridge, or an API key), the model,
 * the monthly token cap, the Test button, and who has the Assistant.
 * Talks to /api/assistant/admin (server/go/api_assistant.go). The key is
 * never shown: the server only says whether one is stored. English only, as
 * the rest of the admin panel. */
( function ()
{
    'use strict';

    var $ = function ( id ) { return document.getElementById( id ); };
    var URL = '/api/assistant/admin';

    // Known OpenAI-compatible providers: picking one fills the base URL (providers.js).
    var PROVIDERS = window.ASSISTANT_PROVIDERS;

    // How a problem reads here (the server's asstProb* kinds).
    var PROBLEM = {
        setup:  'Not set up yet.',
        bridge: 'The bridge does not answer.',
        auth:   'Refused: the sign-in or the key is not valid.',
        limit:  'A plan or rate limit was reached.',
        error:  'The last call failed.'
    };

    function say( text, kind )
    {
        var m = $( 'saveMsg' );
        m.className = 'msg ' + ( kind || 'ok' );
        m.textContent = text;
        if( kind !== 'err' ) setTimeout( function () { if( m.textContent === text ) m.textContent = ''; }, 3000 );
    }

    function post( body )
    {
        return fetch( URL, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
                             body: JSON.stringify( body ) } )
            .then( function ( r ) { return r.json().catch( function () { return {}; } ).then( function ( j ) { j._ok = r.ok; return j; } ); } );
    }

    function saved( j ) { if( j._ok ) say( 'Saved.' ); else say( j.error || 'Not saved.', 'err' ); return j._ok; }

    function when( ms )
    {
        var d = new Date( ms );
        var t = d.toLocaleTimeString( [], { hour: '2-digit', minute: '2-digit' } );
        return d.toDateString() === new Date().toDateString() ? t : d.toLocaleDateString( [], { day: 'numeric', month: 'short' } ) + ' ' + t;
    }

    function dot( kind ) { var s = document.createElement( 'span' ); s.className = 'asst-dot ' + kind; return s; }

    // One status line: a dot, a text, and a small grey line under it.
    function line( el, kind, text, small )
    {
        el.textContent = '';
        el.appendChild( dot( kind ) );
        el.appendChild( document.createTextNode( text ) );
        if( small ) { var s = document.createElement( 'small' ); s.textContent = small; el.appendChild( s ); }
    }

    var last = {};          // the settings as loaded / last saved
    var pickers = {};       // Ayni.picker controllers: provider, model, subModel, subUser
    var modelsFor = '';     // the mode + base URL whose model list is in the picker

    function mode() { return last.mode === 'sub' ? 'sub' : 'key'; }

    function load()
    {
        return fetch( URL, { credentials: 'same-origin', cache: 'no-store' } )
            .then( function ( r ) { return r.ok ? r.json() : null; } )
            .then( function ( d )
            {
                if( ! d ) return;
                last = d;
                document.querySelectorAll( 'input[name="asstMode"]' ).forEach( function ( r ) { r.checked = r.value === mode(); } );
                $( 'asstSubBox' ).hidden = mode() !== 'sub';
                $( 'asstKeyBox' ).hidden = mode() !== 'key';
                $( 'asstUsersTable' ).classList.toggle( 'sub', mode() === 'sub' );

                $( 'asstBase' ).value = d.base_url || '';
                pickers.provider.set( d.provider || providerOf( d.base_url ) );
                pickers.model.set( d.model || '' );
                pickers.subModel.set( d.sub_model || '' );
                // the ONE user on the ChatGPT plan ("" = nobody)
                pickers.subUser.options = [ { value: '', text: 'Nobody' } ].concat( ( d.users || [] ).map( function ( u ) { return { value: u.name, text: u.name }; } ) );
                pickers.subUser.set( d.sub_user || '' );
                $( 'asstCap' ).value = d.month_tokens ? d.month_tokens : '';
                $( 'asstKey' ).value = '';
                $( 'asstKey' ).placeholder = d.has_key ? 'saved (hidden) - type to replace' : 'not set';

                state( d );
                users( d.users || [] );
                models();
            } )
            .catch( function () {} );
    }

    function providerOf( base )
    {
        for( var i = 0; i < PROVIDERS.length; i++ ) if( base && PROVIDERS[ i ][ 1 ] === base ) return PROVIDERS[ i ][ 0 ];
        return base ? 'Other' : '';
    }

    // The bridge's state and the last call (subscription only).
    function state( d )
    {
        var up = d.bridge && d.bridge.up;
        line( $( 'asstBridge' ), up ? 'ok' : 'bad', up ? 'Running' : 'Not answering',
              ( d.bridge && d.bridge.url || '' ) + ( up ? '' : ' - set it up with the steps below' ) );
        // the steps: to set it up, and to sign in again when the sign-in is refused
        $( 'asstSteps' ).hidden = up && d.problem !== 'auth';
        var fail = d.fail, recent = ( d.fails || [] )[ 0 ];
        if( d.problem )
            line( $( 'asstLast' ), 'bad', PROBLEM[ d.problem ] || PROBLEM.error,
                  ( fail ? when( fail.at ) + ' · ' + ( fail.raw || fail.text ) : '' ) +
                  ( fail && fail.until ? ' · back at ' + when( fail.until ) : '' ) );
        else if( recent )
            line( $( 'asstLast' ), 'ok', 'No problem now', 'The last failure: ' + when( recent.at ) + ' · ' + ( recent.raw || recent.text ) );
        else
            line( $( 'asstLast' ), '', 'Nothing to report', 'No failure since the server started.' );
    }

    // The model list of the current way, read once per way and base URL.
    function models()
    {
        var key = mode() + '|' + ( mode() === 'sub' ? ( last.bridge && last.bridge.up ) : last.base_url + last.has_key );
        if( key === modelsFor ) return;
        modelsFor = key;
        if( mode() === 'sub' && ! ( last.bridge && last.bridge.up ) ) return;
        if( mode() === 'key' && ! last.base_url ) return;
        post( { action: 'models' } ).then( function ( j )
        {
            var list = ( j.models || [] ).map( function ( n ) { return { value: n, text: n }; } );
            var p = mode() === 'sub' ? pickers.subModel : pickers.model;
            var cur = p.value;
            p.options = list;
            p.set( cur );
        } ).catch( function () {} );
    }

    // One switch in a table cell; change(on) saves it, and puts it back when not saved.
    function switchCell( label, on, change )
    {
        var td = document.createElement( 'td' );
        var sw = document.createElement( 'label' ), box = document.createElement( 'input' );
        sw.className = 'switch sm';
        box.type = 'checkbox';
        box.setAttribute( 'role', 'switch' );
        box.setAttribute( 'aria-label', label );
        box.checked = !! on;
        box.addEventListener( 'change', function ()
        {
            change( box.checked ).then( function ( j ) { if( ! saved( j ) ) box.checked = ! box.checked; else load(); } );
        } );
        sw.appendChild( box );
        td.appendChild( sw );
        return td;
    }

    function users( list )
    {
        var body = $( 'asstUsers' );
        body.textContent = '';
        list.forEach( function ( u )
        {
            var tr = document.createElement( 'tr' );
            var name = document.createElement( 'td' );
            name.textContent = u.name;
            if( u.enabled && u.own )
            {
                var tag = document.createElement( 'span' );
                tag.className = 'own-tag';
                tag.textContent = 'uses their own model';
                name.appendChild( tag );
            }
            var on = switchCell( 'Assistant for ' + u.name, u.enabled, function ( v ) { return post( { action: 'user', name: u.name, enabled: v } ); } );
            var server = switchCell( 'Server model for ' + u.name, u.server, function ( v ) { return post( { action: 'user', name: u.name, server: v } ); } );
            var use = document.createElement( 'td' );
            use.className = 'hint';
            var n = function ( x ) { return ( x || 0 ).toLocaleString(); };
            use.textContent = n( u.in ) + ' / ' + n( u.out ) + ( u.own_in || u.own_out ? ' · own ' + n( u.own_in ) + ' / ' + n( u.own_out ) : '' );
            tr.append( name, on, server, use );
            body.appendChild( tr );
        } );
    }

    function saveFields( body )
    {
        body.action = 'save';
        return post( body ).then( function ( j ) { if( saved( j ) ) load(); } );
    }

    document.addEventListener( 'DOMContentLoaded', function ()
    {
        if( ! $( 'asstSec' ) ) return;

        pickers.provider = Ayni.picker( $( 'asstProvider' ), { mode: 'list', placeholder: 'Pick one',
            options: PROVIDERS.map( function ( p ) { return { value: p[ 0 ], text: p[ 0 ] }; } ) } );
        pickers.model    = Ayni.picker( $( 'asstModel' ), { mode: 'combo', options: [] } );
        pickers.subModel = Ayni.picker( $( 'asstSubModel' ), { mode: 'combo', options: [], placeholder: 'after the bridge answers' } );
        pickers.subUser  = Ayni.picker( $( 'asstSubUser' ), { mode: 'list', options: [], placeholder: 'Nobody' } );

        document.querySelectorAll( 'input[name="asstMode"]' ).forEach( function ( r )
        {
            r.addEventListener( 'change', function () { if( r.checked ) saveFields( { mode: r.value } ); } );
        } );

        // A provider fills the base URL ("Other" leaves it as it is).
        $( 'asstProvider' ).addEventListener( 'ayni:change', function ( e )
        {
            var name = e.detail.value, body = { provider: name };
            PROVIDERS.forEach( function ( p ) { if( p[ 0 ] === name && p[ 1 ] ) body.base_url = p[ 1 ]; } );
            saveFields( body );
        } );
        $( 'asstModel' ).addEventListener( 'ayni:change', function ( e ) { saveFields( { model: String( e.detail.value || '' ).trim() } ); } );
        $( 'asstSubModel' ).addEventListener( 'ayni:change', function ( e ) { saveFields( { sub_model: String( e.detail.value || '' ).trim() } ); } );
        $( 'asstSubUser' ).addEventListener( 'ayni:change', function ( e ) { saveFields( { sub_user: String( e.detail.value || '' ) } ); } );

        $( 'asstBase' ).addEventListener( 'change', function () { saveFields( { base_url: this.value.trim() } ); } );
        $( 'asstCap' ).addEventListener( 'change', function ()
        {
            var n = this.value.trim() === '' ? 0 : Math.floor( Number( this.value ) );
            if( ! isFinite( n ) || n < 0 ) { say( 'The cap must be a whole number, 0 or more.', 'err' ); return; }
            saveFields( { month_tokens: n } );
        } );
        // A key is saved when typed; an empty field changes nothing.
        $( 'asstKey' ).addEventListener( 'change', function ()
        {
            var k = this.value.trim();
            if( ! k ) return;
            post( { action: 'key', key: k } ).then( function ( j ) { if( saved( j ) ) { modelsFor = ''; load(); } } );
        } );
        [ 'asstBase', 'asstCap', 'asstKey' ].forEach( function ( id )
        {
            $( id ).addEventListener( 'keydown', function ( e ) { if( e.key === 'Enter' ) { e.preventDefault(); this.blur(); } } );
        } );

        $( 'asstRecheck' ).addEventListener( 'click', function () { modelsFor = ''; load(); } );

        // Copy a set-up command; open the SSH tab to paste it.
        $( 'asstSteps' ).addEventListener( 'click', function ( e )
        {
            var btn = e.target.closest( '[data-copy]' );
            if( ! btn ) return;
            var text = btn.parentNode.querySelector( 'code' ).textContent;
            ( navigator.clipboard ? navigator.clipboard.writeText( text ) : Promise.reject() )
                .then( function () { say( 'Copied.' ); }, function () { say( 'Could not copy: select the text instead.', 'err' ); } );
        } );
        $( 'asstOpenSsh' ).addEventListener( 'click', function ()
        {
            var tab = Array.prototype.find.call( document.querySelectorAll( '#tabs [role="tab"]' ),
                function ( t ) { return t.textContent.trim() === 'SSH'; } );
            if( tab ) tab.click();
        } );

        $( 'asstTest' ).addEventListener( 'click', function ()
        {
            var btn = this, msg = $( 'asstTestMsg' );
            btn.disabled = true;
            msg.textContent = 'Asking the model…';
            post( { action: 'test' } ).then( function ( j )
            {
                if( j.ok ) msg.textContent = 'OK: the model used the tool (' + j.ms + ' ms, ' + j.in + ' + ' + j.out + ' tokens).';
                else if( j._ok && ! j.error ) msg.textContent = 'The model answered but did not use the tool: it cannot work as the Assistant. It said: ' + ( j.text || '(nothing)' );
                else msg.textContent = 'Failed: ' + ( j.error || 'no answer' );
            } ).catch( function () { msg.textContent = 'Failed: no answer from the server.'; } )
              .finally( function () { btn.disabled = false; load(); } );
        } );

        load();
    } );
} )();
