/* assistant.js - the Assistant app: the conversation, a question, the answer.
 *
 * The server answers on its own (server/go/assistant.go): POST /api/assistant/ask
 * saves the question and returns at once; the answer is written to this
 * month's conversation file, which this page watches (/api/watch, one
 * long-poll) and re-reads when it changes. So a page closed while the model
 * thinks finds the answer when it opens again, and every device shows it.
 *
 * The (i) button shows this month's tokens, what is wrong now and the latest
 * failures (GET /api/assistant/status); a red dot on it while something is
 * wrong, as the launcher's "!" on the Assistant's icon.
 *
 * The ⚙ button: the person's own language model (GET/POST /api/assistant/own;
 * the key goes up, never back) and the debug view.
 *
 * The debug view (a switch in ⚙, remembered on this device) shows under each
 * answer what it did: the model calls with their tokens and time, and each
 * tool with its arguments and what it returned (GET /api/assistant/trace).
 */

( function()
{
'use strict';

    const $  = function( id ) { return document.getElementById( id ); };
    const T  = function( k ) { return Ayni.t( k ); };
    const TF = function( k, o ) { return Ayni.tf( k, o ); };
    const API = ( window.AyniNames || {} ).api || '/api/';
    const KEY_DEBUG = 'nayive-assistant-debug';
    // The app this page was opened from (NayiveUI.assistantButton: ?from=<app>),
    // sent with every question: the server picks the tools by it. Not saved.
    const FROM = new URLSearchParams( location.search ).get( 'from' ) || '';
    // Speaking: the browser's own speech recognition (none in Firefox: no button).
    // Its maker's servers hear the voice, so the first use on this device asks first.
    const Speech    = window.SpeechRecognition || window.webkitSpeechRecognition;
    const KEY_VOICE = 'nayive-assistant-voice-ok';
    let rec = null;         // the recognition listening now

    let messages = [];      // as the server sent them
    let busy     = false;   // an answer is under way
    let file     = '';      // the conversation file to watch
    let debug    = false;
    const traces = {};      // trace id -> the trace, or a Promise of it
    let memView  = null;    // the open ⚙'s Memory box: shows a merged text
    const noted  = {};      // answer id -> its suggested line was noted (this page)
    let cards    = {};      // proposal id -> { type, title, status } (GET /conv)

    //------------------------------------------------------------------------//
    // THE SERVER

    async function getJSON( url, opts )
    {
        const r = await fetch( url, Object.assign( { cache: 'no-store', credentials: 'same-origin' }, opts || {} ) );
        if( r.status === 401 ) { location.href = '../login.html?return=' + encodeURIComponent( location.pathname + location.search ); throw new Error( 'signed out' ); }
        const body = await r.json().catch( function() { return {}; } );
        return { status: r.status, ok: r.ok, body: body };
    }

    async function load()
    {
        const res = await getJSON( API + 'assistant/conv' );
        if( res.status === 403 ) { showOff(); return false; }
        if( ! res.ok ) return false;
        messages = res.body.messages || [];
        cards    = res.body.proposals || {};
        // The server saves the answer, then frees the user: a read in between
        // sees both. Only a question still waiting is "thinking".
        const lastMsg = messages[ messages.length - 1 ];
        busy     = !! res.body.busy && !! lastMsg && lastMsg.role === 'user';
        file     = res.body.file || file;
        render();
        status().catch( function() {} );
        return true;
    }

    // Usage and problems; marks the (i) button while something is wrong.
    async function status()
    {
        const res = await getJSON( API + 'assistant/status' );
        if( ! res.ok ) return null;
        $( 'infoBtn' ).classList.toggle( 'has-problem', !! ( res.body.problem || res.body.flights_fail || res.body.status_fail ) );
        return res.body;
    }

    // from: picks the tools; FROM unless given ("my_day": the unsaved My day).
    // task: a scheduled task run now (tasks.js): the server takes its text and tools.
    // photo: text read from a photo (OCR here), sent apart; the server keeps it
    // in the question between <photo-text> tags, as DATA.
    async function ask( text, from, task, photo )
    {
        const q = { text: text };
        if( photo ) q.photo_text = photo;
        if( task ) q.task = task;
        else if( from || FROM ) q.from = from || FROM;
        const res = await getJSON( API + 'assistant/ask', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                                           body: JSON.stringify( q ) } );
        if( res.status === 403 ) { showOff(); return false; }
        if( res.status === 409 ) { Ayni.toast( 'warn', T( 'assistant.errBusy' ) ); return false; }
        if( ! res.ok ) { Ayni.toast( 'err', T( 'assistant.errSend' ) ); return false; }
        // shown at once; the watch brings the server's copy
        const shown = photo ? ( text + '\n\n<photo-text>\n' + photo + '\n</photo-text>' ).trim() : text;
        messages.push( { id: res.body.id, role: 'user', text: shown, at: Date.now(), task: task || undefined } );
        busy = true;
        render();
        return true;
    }

    function trace( id )
    {
        if( ! traces[ id ] )
            traces[ id ] = getJSON( API + 'assistant/trace?id=' + encodeURIComponent( id ) )
                .then( function( res ) { traces[ id ] = res.ok ? res.body : { gone: true }; return traces[ id ]; } )
                .catch( function() { delete traces[ id ]; return { gone: true }; } );
        return Promise.resolve( traces[ id ] );
    }

    // One long-poll on the conversation file: the server answers when its version
    // moves (or after 25 s with the same one), and the page re-reads.
    async function watch()
    {
        const pause = function( ms ) { return new Promise( function( ok ) { setTimeout( ok, ms ); } ); };
        let tag = null;
        for( ;; )
        {
            if( document.hidden ) await new Promise( function( ok )
            {
                document.addEventListener( 'visibilitychange', function on() { if( ! document.hidden ) { document.removeEventListener( 'visibilitychange', on ); ok(); } } );
            } );
            const asked = Date.now();
            let got = null;
            try
            {
                const r = await fetch( API + 'watch?file=' + encodeURIComponent( file ) + ( tag === null ? '' : '&etag=' + encodeURIComponent( tag ) ),
                                       { cache: 'no-store', credentials: 'same-origin' } );
                if( r.ok ) got = ( await r.json() ).etag;
            }
            catch( e ) {}
            if( typeof got !== 'string' ) { await pause( 5000 ); continue; }
            if( got === tag && Date.now() - asked < 1000 ) { await pause( 2000 ); continue; }   // never held: no loop at full speed
            const first = tag === null;
            tag = got;
            if( ! first ) { try { await load(); } catch( e ) {} }
            else if( busy ) { try { await load(); } catch( e ) {} }
        }
    }

    //------------------------------------------------------------------------//
    // THE SCREEN

    // mode: /status's "own" when it is their own model (their key, not the admin's to fix)
    function problemText( kind, fail, mode )
    {
        if( kind === 'limit' && fail && fail.until ) return TF( 'assistant.probLimitUntil', { time: when( fail.until ) } );
        if( kind === 'auth' && mode === 'own' ) return T( 'assistant.probOwnAuth' );
        const keys = { setup: 'assistant.probSetup', bridge: 'assistant.probBridge', auth: 'assistant.probAuth',
                       limit: 'assistant.probLimit', own: 'assistant.probOwn' };
        return T( keys[ kind ] || 'assistant.probError' );
    }

    // The (i) dialog: this month's tokens, the problem now, the latest failures.
    async function showInfo()
    {
        let st = null;
        try { st = await status(); } catch( e ) {}
        if( ! st ) { Ayni.toast( 'err', T( 'assistant.errLlm' ) ); return; }
        const lang = Ayni.i18n.lang();
        const num  = function( n ) { return Number( n || 0 ).toLocaleString( lang ); };
        const p    = function( text, cls ) { return Ayni.h( 'p', { class: cls || null, text: text } ); };
        const box  = Ayni.h( 'div', { class: 'as-info' } );

        const month = new Date().toLocaleDateString( lang, { month: 'long', year: 'numeric' } );
        const use = Ayni.h( 'section', {}, [ Ayni.h( 'h3', { text: month } ), p( TF( 'assistant.infoTokens', { in: num( st.in ), out: num( st.out ) } ) ) ] );
        if( st.cap > 0 )
        {
            const used = ( st.in || 0 ) + ( st.out || 0 ), pct = Math.min( 100, Math.round( used * 100 / st.cap ) );
            use.append( p( TF( 'assistant.infoCap', { used: num( used ), cap: num( st.cap ), pct: pct } ) ),
                        Ayni.h( 'div', { class: 'as-bar' + ( pct >= 90 ? ' hot' : '' ) }, [ Ayni.h( 'i', { attrs: { style: 'width:' + pct + '%' } } ) ] ) );
        }
        else use.append( p( T( 'assistant.infoNoCap' ) ) );
        // their own model's tokens: apart, and not counted against the allowance
        if( st.own_in || st.own_out ) use.append( p( TF( 'assistant.infoOwnTokens', { in: num( st.own_in ), out: num( st.own_out ) } ) ) );
        const way = { sub: 'assistant.waySub', own: 'assistant.wayOwn' }[ st.mode ] || 'assistant.wayKey';
        if( st.model ) use.append( p( TF( 'assistant.infoModel', { model: st.model, way: T( way ) } ) ) );
        box.append( use );

        const now = Ayni.h( 'section', {}, [ Ayni.h( 'h3', { text: T( 'assistant.infoNow' ) } ) ] );
        now.append( st.problem ? p( problemText( st.problem, st.fail, st.mode ), 'as-bad' ) : p( T( 'assistant.infoOk' ) ) );
        // the last flight search failed (server/go/assistant_flights.go): until one works again
        if( st.flights_fail ) now.append( p( TF( 'assistant.infoFlights', { text: st.flights_fail.text } ), 'as-bad' ) );
        // the last flight-status question failed (server/go/assistant_status.go)
        if( st.status_fail ) now.append( p( TF( 'assistant.infoStatus', { text: st.status_fail.text } ), 'as-bad' ) );
        box.append( now );

        const fails = Ayni.h( 'section', {}, [ Ayni.h( 'h3', { text: T( 'assistant.infoFails' ) } ) ] );
        if( ! ( st.fails || [] ).length ) fails.append( p( T( 'assistant.infoNoFails' ) ) );
        else fails.append( Ayni.h( 'ul', {}, st.fails.map( function( f )
        {
            return Ayni.h( 'li', {}, [ problemText( f.kind, f, st.mode ), Ayni.h( 'small', { text: when( f.at ) + ' · ' + f.text } ) ] );
        } ) ) );
        box.append( fails );

        const dl = Ayni.dialog( { title: T( 'assistant.info' ) } );
        dl.body.append( box );
        const x = Ayni.dialogButton( 'close', T( 'ayni.close' ) );
        x.addEventListener( 'click', function() { dl.close(); } );
        dl.place( [ x ] );
        dl.show();
    }

    //------------------------------------------------------------------------//
    // ⚙ SETTINGS: the person's own language model, and the debug view.
    // Close-only: each field is saved when it is left (POST /api/assistant/own).

    function postOwn( body )
    {
        return getJSON( API + 'assistant/own', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                                 body: JSON.stringify( body ) } );
    }

    async function showSettings()
    {
        let own = null;
        try
        {
            const res = await getJSON( API + 'assistant/own' );
            if( res.status === 403 ) { showOff(); return; }
            if( res.ok ) own = res.body;
        }
        catch( e ) {}
        if( ! own ) { Ayni.toast( 'err', T( 'ayni.loadFailed' ) ); return; }

        const PROVIDERS = window.ASSISTANT_PROVIDERS || [];
        const h = Ayni.h;
        const p = function( text, cls ) { return h( 'p', { class: cls, text: text } ); };
        const field = function( id, label, control ) { return h( 'div', { class: 'field' }, [ h( 'label', { attrs: { for: id }, text: label } ) ].concat( control ) ); };
        const sw = function( label, box ) { return h( 'label', { class: 'switch sm' }, [ box, document.createTextNode( ' ' + label ) ] ); };
        const checkbox = function() { return h( 'input', { attrs: { type: 'checkbox', role: 'switch' } } ); };

        // The answer to one save: true when kept; a refusal says so.
        const saved = function( res )
        {
            if( res.ok ) { status().catch( function() {} ); return true; }
            Ayni.toast( 'err', T( 'ayni.saveFailed' ) );
            return false;
        };
        const save = async function( body )
        {
            body.action = 'save';
            try { return saved( await postOwn( body ) ); } catch( e ) { Ayni.toast( 'err', T( 'ayni.saveFailed' ) ); return false; }
        };

        // the language model: no switch. The server says whose (asstOwnOnly): the administrator's model
        // (one line, no fields), or the person's own (the fields; a warning line until it is set).
        const mine = function() { return !! ( own.on || own.own_only ); };
        const modelLine = h( 'p', { class: 'as-now' } );
        const setLine = function( warn, text )
        {
            modelLine.className = 'as-now' + ( warn ? ' warn' : '' );
            modelLine.innerHTML = Ayni.icon( warn ? 'warn' : 'ok' );
            modelLine.append( h( 'span', { text: text } ) );
        };
        const showLine = function()
        {
            if( ! mine() ) setLine( ! own.server, own.server ? TF( 'assistant.setServerModel', { model: own.server_model } ) : T( 'assistant.setNoModelAsk' ) );
            else if( ! own.has_key || ! own.model || ! own.base_url ) setLine( true, T( 'assistant.setOwnNeeded' ) );
            modelLine.hidden = mine() && !! ( own.has_key && own.model && own.base_url );
        };

        const provEl = h( 'div', { class: 'picker', attrs: { id: 'asProvider' } } );
        const base   = h( 'input', { class: 'input', attrs: { id: 'asBase', type: 'url', inputmode: 'url', placeholder: 'https://…/v1',
                                     autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', 'aria-describedby': 'asBaseErr' } } );
        const baseErr = h( 'span', { class: 'error', attrs: { id: 'asBaseErr', hidden: '' } } );
        const key    = h( 'input', { class: 'input', attrs: { id: 'asKey', type: 'password', autocomplete: 'new-password',
                                     autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false' } } );
        const eye    = h( 'button', { class: 'btn', attrs: { type: 'button', 'data-reveal': '' } } );
        const unkey  = h( 'button', { class: 'btn', html: Ayni.icon( 'trash' ), attrs: { type: 'button', 'data-tip': T( 'assistant.setKeyRemove' ),
                                      'aria-label': T( 'assistant.setKeyRemove' ) } } );
        const modelEl = h( 'div', { class: 'picker', attrs: { id: 'asModel' } } );
        const testBtn = h( 'button', { class: 'btn text bordered sm', attrs: { type: 'button' }, text: T( 'assistant.setTest' ) } );
        const testMsg = h( 'span', { class: 'hint' } );

        // web search: the person's own service and key (no key: no web search)
        const SEARCH = [ [ 'none', T( 'assistant.setSearchNone' ) ], [ 'tavily', 'Tavily' ], [ 'brave', 'Brave' ] ];
        const srchEl  = h( 'div', { class: 'picker', attrs: { id: 'asSearch' } } );
        const skey    = h( 'input', { class: 'input', attrs: { id: 'asSearchKey', type: 'password', autocomplete: 'new-password',
                                      autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false' } } );
        const seye    = h( 'button', { class: 'btn', attrs: { type: 'button', 'data-reveal': '' } } );
        const sunkey  = h( 'button', { class: 'btn', html: Ayni.icon( 'trash' ), attrs: { type: 'button', 'data-tip': T( 'assistant.setKeyRemove' ),
                                       'aria-label': T( 'assistant.setKeyRemove' ) } } );
        const stestBtn = h( 'button', { class: 'btn text bordered sm', attrs: { type: 'button' }, text: T( 'assistant.setTest' ) } );
        const stestMsg = h( 'span', { class: 'hint' } );
        const link = function( url, text ) { return h( 'a', { attrs: { href: url, target: '_blank', rel: 'noopener noreferrer' }, text: text } ); };
        // a service's prices, folded under "Prices and plans"
        const prices = function( kids ) { return h( 'details', { class: 'as-prices' }, [ h( 'summary', { text: T( 'assistant.setPrices' ) } ) ].concat( kids ) ); };
        const searchHint = p( T( 'assistant.setSearchHint' ), 'hint' );
        const searchPrices = prices( [ h( 'p', {}, [ document.createTextNode( T( 'assistant.setSearchPrices' ) + ' ' ),
            link( 'https://app.tavily.com', 'Tavily' ), document.createTextNode( ' · ' ), link( 'https://api-dashboard.search.brave.com', 'Brave' ) ] ) ] );

        // flights: the person's own flight service and key (server/go/assistant_flights.go); "own" = their own address
        const FLIGHTS = [ [ 'none', T( 'assistant.setSearchNone' ) ], [ 'serpapi', 'SerpApi · Google Flights' ], [ 'duffel', 'Duffel' ],
                          [ 'own', T( 'assistant.setFlightsOwn' ) ] ];
        const fliEl   = h( 'div', { class: 'picker', attrs: { id: 'asFlights' } } );
        const furl    = h( 'input', { class: 'input', attrs: { id: 'asFlightsUrl', type: 'url', inputmode: 'url', placeholder: 'https://…',
                                      autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', 'aria-describedby': 'asFlightsUrlErr' } } );
        const furlErr = h( 'span', { class: 'error', attrs: { id: 'asFlightsUrlErr', hidden: '' } } );
        const furlBox = field( 'asFlightsUrl', T( 'assistant.setFlightsUrl' ), [ furl, furlErr ] );
        const fownHint = h( 'p', { class: 'hint' }, [ document.createTextNode( T( 'assistant.setFlightsOwnHint' ) + ' ' ),
            link( 'https://github.com/peyrona/nayive/blob/main/server/go/assistant_flights_own.go', T( 'assistant.setFlightsFormat' ) ) ] );
        const fkey    = h( 'input', { class: 'input', attrs: { id: 'asFlightsKey', type: 'password', autocomplete: 'new-password',
                                      autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false' } } );
        const feye    = h( 'button', { class: 'btn', attrs: { type: 'button', 'data-reveal': '' } } );
        const funkey  = h( 'button', { class: 'btn', html: Ayni.icon( 'trash' ), attrs: { type: 'button', 'data-tip': T( 'assistant.setKeyRemove' ),
                                       'aria-label': T( 'assistant.setKeyRemove' ) } } );
        const ftestBtn = h( 'button', { class: 'btn text bordered sm', attrs: { type: 'button' }, text: T( 'assistant.setTest' ) } );
        const ftestMsg = h( 'span', { class: 'hint' } );
        const flightsHint = p( T( 'assistant.setFlightsHint' ), 'hint' );
        const flightsPrices = prices( [ h( 'p', {}, [ document.createTextNode( T( 'assistant.setFlightsPrices' ) + ' ' ),
            link( 'https://serpapi.com/manage-api-key', 'SerpApi' ), document.createTextNode( ' · ' ), link( 'https://duffel.com/pricing', 'Duffel' ) ] ),
            h( 'p', { text: T( 'assistant.setFlightsCost' ) } ) ] );

        // flight status: the person's own service and key (server/go/assistant_status.go) - gate, delays, cancellations
        const STATUS = [ [ 'none', T( 'assistant.setSearchNone' ) ], [ 'aerodatabox', 'AeroDataBox · RapidAPI' ],
                         [ 'aerodatabox_market', 'AeroDataBox · API.Market' ], [ 'aeroapi', 'FlightAware AeroAPI' ] ];
        const stEl    = h( 'div', { class: 'picker', attrs: { id: 'asStatus' } } );
        const stkey   = h( 'input', { class: 'input', attrs: { id: 'asStatusKey', type: 'password', autocomplete: 'new-password',
                                      autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false' } } );
        const steye   = h( 'button', { class: 'btn', attrs: { type: 'button', 'data-reveal': '' } } );
        const stunkey = h( 'button', { class: 'btn', html: Ayni.icon( 'trash' ), attrs: { type: 'button', 'data-tip': T( 'assistant.setKeyRemove' ),
                                       'aria-label': T( 'assistant.setKeyRemove' ) } } );
        const sttestBtn = h( 'button', { class: 'btn text bordered sm', attrs: { type: 'button' }, text: T( 'assistant.setTest' ) } );
        const sttestMsg = h( 'span', { class: 'hint' } );
        const statusHint = h( 'p', { class: 'hint' }, [ document.createTextNode( T( 'assistant.setStatusHint' ) + ' ' ),
            link( 'https://rapidapi.com/aedbx-aedbx/api/aerodatabox', 'RapidAPI' ), document.createTextNode( ' · ' ),
            link( 'https://api.market/store/aedbx/aerodatabox', 'API.Market' ), document.createTextNode( ' · ' ),
            link( 'https://www.flightaware.com/commercial/aeroapi/', 'FlightAware' ) ] );

        // the memory (data/assistant/memory.md, written by this page only: memory.js)
        const mem     = h( 'textarea', { class: 'input as-memory', attrs: { id: 'asMemory', rows: '6', spellcheck: 'true',
                                         placeholder: T( 'assistant.setMemoryPlaceholder' ) } } );
        const memLong = p( T( 'assistant.setMemoryLong' ), 'as-note' );
        memLong.hidden = true;

        // how long closed proposals are kept (days)
        const days = h( 'input', { class: 'input', attrs: { id: 'asPropDays', type: 'number', min: '1', max: '3650', step: '1', inputmode: 'numeric' } } );
        days.value = String( own.proposal_days || 30 );

        // the notices it gives by itself (server/go/assistant_schedule.go): which, at what hours
        const NOTE_KINDS = [ 'morning', 'evening', 'papers', 'luggage', 'eve', 'departure', 'stage' ];
        const notes = own.notices || {};
        const noteBoxes = NOTE_KINDS.map( function( k )
        {
            const box = checkbox();
            box.checked = ( notes.off || [] ).indexOf( k ) < 0;
            box.dataset.kind = k;
            return box;
        } );
        const timeIn = function( id, value, label )
        {
            const inp = h( 'input', { class: 'input', attrs: { id: id, 'aria-label': label } } );
            inp.value = value || '';
            return inp;
        };
        const noteMorning = timeIn( 'asNoteMorning', notes.morning, T( 'assistant.setNoteMorningAt' ) );
        const noteEvening = timeIn( 'asNoteEvening', notes.evening, T( 'assistant.setNoteEveningAt' ) );
        const quietFrom   = timeIn( 'asQuietFrom', notes.quiet_from, T( 'assistant.setNoteQuietFrom' ) );
        const quietTo     = timeIn( 'asQuietTo', notes.quiet_to, T( 'assistant.setNoteQuietTo' ) );
        const noteLead = h( 'input', { class: 'input', attrs: { id: 'asNoteLead', type: 'number', min: '5', max: '1440', step: '5', inputmode: 'numeric' } } );
        noteLead.value = String( notes.lead || 120 );
        const saveNotes = async function()
        {
            const set = { off: noteBoxes.filter( function( b ) { return ! b.checked; } ).map( function( b ) { return b.dataset.kind; } ),
                          morning: noteMorning.value, evening: noteEvening.value, quiet_from: quietFrom.value, quiet_to: quietTo.value,
                          lead: Math.round( Number( noteLead.value ) ) };
            if( await save( { notices: set } ) ) own.notices = set;
        };

        // booking mails read when they arrive (server/go/assistant_bookings.go): off at first
        const bookBox = checkbox();
        bookBox.checked = !! own.bookings;

        // the debug view (this device)
        const dbgBox = checkbox();
        dbgBox.checked = debug;

        // Four tabs: Model, Memory, then Services · Notices under one "✈ Travel help" bracket (those two
        // are about trips); each pane is a column of its fields.
        const pane = function( kids ) { return h( 'div', { class: 'as-pane' }, kids ); };
        const head = function( k ) { return h( 'h3', { text: T( k ) } ); };
        const line = function( kids ) { return h( 'div', { class: 'as-line' }, kids ); };
        const group = function( inp ) { return h( 'div', { class: 'input-group' }, [ inp ] ); };
        const forTrips = function( text )
        {
            const el = h( 'p', { class: 'as-for', html: Ayni.icon( 'flight' ) } );
            el.append( h( 'span', { text: text } ) );
            return el;
        };
        const box = {};
        noteBoxes.forEach( function( b ) { box[ b.dataset.kind ] = b; } );
        noteLead.setAttribute( 'aria-label', T( 'assistant.setNoteLead' ) );

        const baseField = field( 'asBase', T( 'assistant.setBaseUrl' ), [ base, baseErr ] );
        const ownFields = pane( [
            field( 'asProvider', T( 'assistant.setProvider' ), [ provEl ] ),
            baseField,
            field( 'asKey', T( 'assistant.setKey' ), [ h( 'div', { class: 'input-group' }, [ key, eye, unkey ] ) ] ),
            field( 'asModel', T( 'assistant.setModel' ), [ modelEl ] ),
            h( 'div', { class: 'as-test' }, [ testBtn, testMsg ] ) ] );

        // Services: one row per service with its state; a row opens the service's form (Back returns)
        const SVCS = [
            { id: 'search',  head: 'assistant.setSearchHead',  list: SEARCH,  now: function() { return [ own.search, own.has_search_key ]; } },
            { id: 'flights', head: 'assistant.setFlightsHead', list: FLIGHTS, now: function() { return [ own.flights, own.has_flights_key ]; } },
            { id: 'status',  head: 'assistant.setStatusHead',  list: STATUS,  now: function() { return [ own.flight_status, own.has_status_key ]; } } ];
        const svcList = h( 'div', { class: 'as-svc' } );
        const forms = {
            search: pane( [
                searchHint,
                field( 'asSearch', T( 'assistant.setSearch' ), [ srchEl ] ),
                field( 'asSearchKey', T( 'assistant.setKey' ), [ h( 'div', { class: 'input-group' }, [ skey, seye, sunkey ] ) ] ),
                h( 'div', { class: 'as-test' }, [ stestBtn, stestMsg ] ),
                searchPrices ] ),
            flights: pane( [
                flightsHint,
                field( 'asFlights', T( 'assistant.setSearch' ), [ fliEl ] ),
                fownHint, furlBox,
                field( 'asFlightsKey', T( 'assistant.setKey' ), [ h( 'div', { class: 'input-group' }, [ fkey, feye, funkey ] ) ] ),
                h( 'div', { class: 'as-test' }, [ ftestBtn, ftestMsg ] ),
                flightsPrices ] ),
            status: pane( [
                statusHint,
                field( 'asStatus', T( 'assistant.setSearch' ), [ stEl ] ),
                field( 'asStatusKey', T( 'assistant.setKey' ), [ h( 'div', { class: 'input-group' }, [ stkey, steye, stunkey ] ) ] ),
                h( 'div', { class: 'as-test' }, [ sttestBtn, sttestMsg ] ) ] ) };
        Object.keys( forms ).forEach( function( k ) { forms[ k ].hidden = true; } );

        const tabRow = h( 'div', { attrs: { role: 'tablist', 'aria-label': T( 'ui.settings' ) } } );
        const panes = {
            model: pane( [
                head( 'assistant.setModelHead' ), modelLine, ownFields,
                head( 'assistant.setDebugHead' ),
                sw( T( 'assistant.debug' ), dbgBox ),
                p( T( 'assistant.setDebugHint' ), 'hint' ) ] ),
            memory: pane( [
                p( T( 'assistant.setMemoryHint' ), 'hint' ),
                mem, memLong,
                head( 'assistant.helpProposeName' ),
                line( [ h( 'label', { class: 'as-line-lbl', attrs: { for: 'asPropDays' }, text: T( 'assistant.setPropDays' ) } ), days ] ) ] ),
            services: pane( [
                forTrips( T( 'assistant.setSvcHint' ) ),
                svcList ] ),
            notices: pane( [
                forTrips( T( 'assistant.setNoteHint' ) ),
                head( 'assistant.setNoteSummaries' ),
                line( [ sw( T( 'assistant.note_morning' ), box.morning ), group( noteMorning ) ] ),
                line( [ sw( T( 'assistant.note_evening' ), box.evening ), group( noteEvening ) ] ),
                field( 'asQuietFrom', T( 'assistant.setNoteQuiet' ), [
                    h( 'div', { class: 'as-quiet' }, [ group( quietFrom ), h( 'span', { text: '-' } ), group( quietTo ) ] ) ] ),
                head( 'assistant.setNoteTrip' ),
                sw( T( 'assistant.note_papers' ), box.papers ),
                sw( T( 'assistant.note_luggage' ), box.luggage ),
                sw( T( 'assistant.note_eve' ), box.eve ),
                sw( T( 'assistant.note_departure' ), box.departure ),
                line( [ sw( T( 'assistant.note_stage' ), box.stage ), noteLead, h( 'span', { class: 'as-unit', text: T( 'assistant.setMinutes' ) } ) ] ),
                sw( T( 'assistant.setBookings' ), bookBox ), p( T( 'assistant.setBookingsHint' ), 'as-note' ) ] ) };
        const TABS = [ [ 'model', 'assistant.setModel' ], [ 'memory', 'assistant.setMemoryHead' ],
                       [ 'services', 'assistant.setSvcHead' ], [ 'notices', 'assistant.setNoteHead' ] ];

        const dl = Ayni.dialog( { title: T( 'ui.settings' ) } );
        dl.body.classList.add( 'as-set' );
        dl.body.append.apply( dl.body, [ tabRow ].concat( TABS.map( function( x ) { return panes[ x[ 0 ] ]; } ),
                                                          Object.keys( forms ).map( function( k ) { return forms[ k ]; } ) ) );

        // the rows: service name · key saved / no key, or None
        const rows = function()
        {
            svcList.textContent = '';
            SVCS.forEach( function( s )
            {
                const now = s.now(), pick = s.list.find( function( x ) { return x[ 0 ] === now[ 0 ]; } );
                const state = now[ 0 ] ? ( pick ? pick[ 1 ] : now[ 0 ] ) + ' · ' + T( now[ 1 ] ? 'assistant.setSvcKey' : 'assistant.setSvcNoKey' )
                                       : T( 'assistant.setSearchNone' );
                const row = h( 'button', { class: 'as-svc-row', attrs: { type: 'button' } }, [
                    h( 'span', { class: 'as-svc-main' }, [
                        h( 'span', { class: 'as-svc-name', text: T( s.head ) } ),
                        h( 'span', { class: 'as-svc-state' }, [ h( 'span', { class: 'as-dot' + ( now[ 0 ] && now[ 1 ] ? ' on' : '' ) } ),
                                                                 document.createTextNode( state ) ] ) ] ),
                    h( 'span', { class: 'icon', html: Ayni.icon( 'chev-right' ) } ) ] );
                row.addEventListener( 'click', function() { openSvc( s ); } );
                svcList.append( row );
            } );
        };
        // one service's form in place of the tabs, with the standard back button before the title
        let back = null;
        const title = dl.header.querySelector( 'h2' );
        const openSvc = function( s )
        {
            if( back ) { back.remove(); back = null; }
            tabRow.hidden = panes.services.hidden = !! s;
            Object.keys( forms ).forEach( function( k ) { forms[ k ].hidden = ! s || k !== s.id; } );
            if( ! s ) { title.textContent = T( 'ui.settings' ); rows(); return; }
            title.textContent = T( s.head );
            back = h( 'button', { class: 'btn as-back', html: Ayni.icon( 'back' ),
                                  attrs: { type: 'button', 'data-tip': T( 'ui.settings' ), 'aria-label': T( 'ui.settings' ) } } );
            back.addEventListener( 'click', function() { openSvc( null ); } );
            dl.header.prepend( back );
        };

        // the "✈ Travel help" bracket over the two travel tabs (a tab row holds only tabs, so it sits above them)
        const travel = h( 'span', { class: 'as-travel', html: Ayni.icon( 'flight' ), attrs: { 'aria-hidden': 'true' } } );
        travel.append( h( 'span', { text: T( 'assistant.setTravelHelp' ) } ) );
        const placeTravel = function()
        {
            const a = tabRow.querySelector( '[data-value="services"]' ), z = tabRow.querySelector( '[data-value="notices"]' );
            if( ! a || ! z || ! a.offsetWidth ) return;
            travel.style.left  = a.offsetLeft + 'px';
            travel.style.width = ( z.offsetLeft + z.offsetWidth - a.offsetLeft ) + 'px';
        };

        const provider = Ayni.picker( provEl, { mode: 'list', placeholder: T( 'assistant.setProviderPick' ),
            options: PROVIDERS.map( function( x ) { return { value: x[ 0 ], text: x[ 0 ] === 'Other' ? T( 'assistant.setProviderOther' ) : x[ 0 ] }; } ) } );
        const model = Ayni.picker( modelEl, { mode: 'combo', options: [] } );

        const providerOf = function( url )
        {
            const hit = PROVIDERS.find( function( x ) { return url && x[ 1 ] === url; } );
            return hit ? hit[ 0 ] : ( url ? 'Other' : '' );
        };

        // what the fields show: only when their own model is the one used; the Base URL only for "Other"
        const show = function()
        {
            ownFields.hidden = ! mine();
            showLine();
            base.value = own.base_url || '';
            const prov = own.provider || providerOf( own.base_url );
            provider.set( prov );
            baseField.hidden = prov !== 'Other';
            model.set( own.model || '' );
            key.value = '';
            key.placeholder = T( own.has_key ? 'assistant.setKeySaved' : 'assistant.setKeyNone' );
            unkey.hidden = ! own.has_key;
            model.field.placeholder = own.has_key ? '' : T( 'assistant.setModelAfterKey' );
        };

        // the provider's model names, once there is a key and a base URL
        const models = async function()
        {
            if( ! own.has_key || ! own.base_url ) { model.options = []; return; }
            try
            {
                const res = await postOwn( { action: 'models' } );
                const cur = model.value;
                model.options = ( res.body.models || [] ).map( function( n ) { return { value: n, text: n }; } );
                model.set( cur );
            }
            catch( e ) {}
        };

        provEl.addEventListener( 'ayni:change', async function( e )
        {
            const name = e.detail.value, body = { provider: name };
            const hit = PROVIDERS.find( function( x ) { return x[ 0 ] === name && x[ 1 ]; } );
            if( hit ) body.base_url = hit[ 1 ];
            if( ! await save( body ) ) { show(); return; }
            own.provider = name;
            baseField.hidden = name !== 'Other';
            if( hit ) { own.base_url = hit[ 1 ]; base.value = hit[ 1 ]; base.setAttribute( 'aria-invalid', 'false' ); baseErr.hidden = true; models(); }
            showLine();
        } );
        base.addEventListener( 'change', async function()
        {
            const url = base.value.trim();
            let res = null;
            try { res = await postOwn( { action: 'save', base_url: url } ); } catch( e ) {}
            if( res && res.status === 400 )
            {
                baseErr.textContent = T( 'assistant.setBaseUrlBad' );
                baseErr.hidden = false;
                base.setAttribute( 'aria-invalid', 'true' );
                return;
            }
            if( ! res || ! saved( res ) ) return;
            base.setAttribute( 'aria-invalid', 'false' );
            baseErr.hidden = true;
            own.base_url = url;
            models();
            showLine();
        } );
        // A key is saved when typed; an empty field changes nothing. The page never gets it back.
        key.addEventListener( 'change', async function()
        {
            const k = key.value.trim();
            if( ! k ) return;
            let res = null;
            try { res = await postOwn( { action: 'key', key: k } ); } catch( e ) {}
            if( ! res || ! saved( res ) ) return;
            own.has_key = true;
            show();
            models();
        } );
        // The bin: the stored key goes at once (no second "Are you sure?" inside a dialog).
        unkey.addEventListener( 'click', async function()
        {
            let res = null;
            try { res = await postOwn( { action: 'key', key: '' } ); } catch( e ) {}
            if( ! res || ! saved( res ) ) return;
            own.has_key = false;
            model.options = [];
            show();
            key.focus();
        } );
        modelEl.addEventListener( 'ayni:change', async function( e )
        {
            const name = String( e.detail.value || '' ).trim();
            if( await save( { model: name } ) ) own.model = name;
            showLine();
        } );
        [ base, key ].forEach( function( el )
        {
            el.addEventListener( 'keydown', function( e ) { if( e.key === 'Enter' ) { e.preventDefault(); el.blur(); } } );
        } );
        testBtn.addEventListener( 'click', async function()
        {
            testBtn.disabled = true;
            testMsg.textContent = T( 'assistant.thinking' );
            let j = null;
            try { const res = await postOwn( { action: 'test' } ); j = res.body; j.answered = res.ok; } catch( e ) {}
            if( j && j.ok ) testMsg.textContent = TF( 'assistant.setTestOk', { ms: j.ms } );
            else if( j && j.error ) testMsg.textContent = j.error;
            // the model answered, but without the tool: it cannot work as the Assistant
            else testMsg.textContent = T( j && j.answered ? 'assistant.setTestNoTool' : 'assistant.probError' );
            testBtn.disabled = false;
            status().catch( function() {} );
        } );

        // web search
        const search = Ayni.picker( srchEl, { mode: 'list', options: SEARCH.map( function( x ) { return { value: x[ 0 ], text: x[ 1 ] }; } ) } );
        const showSearch = function()
        {
            search.set( own.search || 'none' );
            skey.value = '';
            skey.placeholder = T( own.has_search_key ? 'assistant.setKeySaved' : 'assistant.setKeyNone' );
            sunkey.hidden = ! own.has_search_key;
            const on = !! own.search;
            skey.disabled = seye.disabled = sunkey.disabled = ! on;
            stestBtn.disabled = ! on || ! own.has_search_key;
        };
        srchEl.addEventListener( 'ayni:change', async function( e )
        {
            const name = e.detail.value === 'none' ? '' : String( e.detail.value || '' );
            if( await save( { search: name } ) ) own.search = name;
            stestMsg.textContent = '';
            showSearch();
        } );
        skey.addEventListener( 'change', async function()
        {
            const k = skey.value.trim();
            if( ! k ) return;
            let res = null;
            try { res = await postOwn( { action: 'search_key', key: k } ); } catch( e ) {}
            if( ! res || ! saved( res ) ) return;
            own.has_search_key = true;
            stestMsg.textContent = '';
            showSearch();
        } );
        skey.addEventListener( 'keydown', function( e ) { if( e.key === 'Enter' ) { e.preventDefault(); skey.blur(); } } );
        sunkey.addEventListener( 'click', async function()
        {
            let res = null;
            try { res = await postOwn( { action: 'search_key', key: '' } ); } catch( e ) {}
            if( ! res || ! saved( res ) ) return;
            own.has_search_key = false;
            stestMsg.textContent = '';
            showSearch();
            skey.focus();
        } );
        stestBtn.addEventListener( 'click', async function()
        {
            stestBtn.disabled = true;
            stestMsg.textContent = T( 'assistant.thinking' );
            let j = null;
            try { j = ( await postOwn( { action: 'search_test' } ) ).body; } catch( e ) {}
            if( j && j.ok ) stestMsg.textContent = TF( 'assistant.setSearchTestOk', { ms: j.ms, n: j.results || 0 } );
            else stestMsg.textContent = ( j && j.error ) || T( 'assistant.probError' );
            stestBtn.disabled = false;
        } );

        // flights: the service, its address (own only) and its key
        const flights = Ayni.picker( fliEl, { mode: 'list', options: FLIGHTS.map( function( x ) { return { value: x[ 0 ], text: x[ 1 ] }; } ) } );
        const showFlights = function()
        {
            flights.set( own.flights || 'none' );
            const ownAddr = own.flights === 'own';
            furlBox.hidden = fownHint.hidden = ! ownAddr;
            if( document.activeElement !== furl ) furl.value = own.flights_url || '';
            fkey.value = '';
            fkey.placeholder = T( own.has_flights_key ? 'assistant.setKeySaved' : 'assistant.setKeyNone' );
            funkey.hidden = ! own.has_flights_key;
            const on = !! own.flights;
            fkey.disabled = feye.disabled = funkey.disabled = ! on;
            ftestBtn.disabled = ! on || ! own.has_flights_key || ( ownAddr && ! own.flights_url );
        };
        fliEl.addEventListener( 'ayni:change', async function( e )
        {
            const name = e.detail.value === 'none' ? '' : String( e.detail.value || '' );
            if( await save( { flights: name } ) ) own.flights = name;
            ftestMsg.textContent = '';
            showFlights();
        } );
        furl.addEventListener( 'change', async function()
        {
            const url = furl.value.trim();
            let res = null;
            try { res = await postOwn( { action: 'save', flights_url: url } ); } catch( e ) {}
            if( res && res.status === 400 )
            {
                furlErr.textContent = T( 'assistant.setFlightsUrlBad' );
                furlErr.hidden = false;
                furl.setAttribute( 'aria-invalid', 'true' );
                return;
            }
            if( ! res || ! saved( res ) ) return;
            furl.setAttribute( 'aria-invalid', 'false' );
            furlErr.hidden = true;
            own.flights_url = url;
            ftestMsg.textContent = '';
            showFlights();
        } );
        fkey.addEventListener( 'change', async function()
        {
            const k = fkey.value.trim();
            if( ! k ) return;
            let res = null;
            try { res = await postOwn( { action: 'flights_key', key: k } ); } catch( e ) {}
            if( ! res || ! saved( res ) ) return;
            own.has_flights_key = true;
            ftestMsg.textContent = '';
            showFlights();
        } );
        [ furl, fkey ].forEach( function( el )
        {
            el.addEventListener( 'keydown', function( e ) { if( e.key === 'Enter' ) { e.preventDefault(); el.blur(); } } );
        } );
        funkey.addEventListener( 'click', async function()
        {
            let res = null;
            try { res = await postOwn( { action: 'flights_key', key: '' } ); } catch( e ) {}
            if( ! res || ! saved( res ) ) return;
            own.has_flights_key = false;
            ftestMsg.textContent = '';
            showFlights();
            fkey.focus();
        } );
        ftestBtn.addEventListener( 'click', async function()
        {
            ftestBtn.disabled = true;
            ftestMsg.textContent = T( 'assistant.thinking' );
            let j = null;
            try { j = ( await postOwn( { action: 'flights_test' } ) ).body; } catch( e ) {}
            if( j && j.ok ) ftestMsg.textContent = TF( 'assistant.setFlightsTestOk', { text: j.text || '', ms: j.ms } );
            else ftestMsg.textContent = ( j && j.error ) || T( 'assistant.probError' );
            ftestMsg.classList.toggle( 'as-bad', ! ( j && j.ok ) );
            ftestBtn.disabled = false;
            status().catch( function() {} );
        } );

        // flight status: the service and its key
        const statusPick = Ayni.picker( stEl, { mode: 'list', options: STATUS.map( function( x ) { return { value: x[ 0 ], text: x[ 1 ] }; } ) } );
        const showStatus = function()
        {
            statusPick.set( own.flight_status || 'none' );
            stkey.value = '';
            stkey.placeholder = T( own.has_status_key ? 'assistant.setKeySaved' : 'assistant.setKeyNone' );
            stunkey.hidden = ! own.has_status_key;
            const on = !! own.flight_status;
            stkey.disabled = steye.disabled = stunkey.disabled = ! on;
            sttestBtn.disabled = ! on || ! own.has_status_key;
        };
        stEl.addEventListener( 'ayni:change', async function( e )
        {
            const name = e.detail.value === 'none' ? '' : String( e.detail.value || '' );
            if( await save( { flight_status: name } ) ) own.flight_status = name;
            sttestMsg.textContent = '';
            showStatus();
        } );
        stkey.addEventListener( 'change', async function()
        {
            const k = stkey.value.trim();
            if( ! k ) return;
            let res = null;
            try { res = await postOwn( { action: 'status_key', key: k } ); } catch( e ) {}
            if( ! res || ! saved( res ) ) return;
            own.has_status_key = true;
            sttestMsg.textContent = '';
            showStatus();
        } );
        stkey.addEventListener( 'keydown', function( e ) { if( e.key === 'Enter' ) { e.preventDefault(); stkey.blur(); } } );
        stunkey.addEventListener( 'click', async function()
        {
            let res = null;
            try { res = await postOwn( { action: 'status_key', key: '' } ); } catch( e ) {}
            if( ! res || ! saved( res ) ) return;
            own.has_status_key = false;
            sttestMsg.textContent = '';
            showStatus();
            stkey.focus();
        } );
        sttestBtn.addEventListener( 'click', async function()
        {
            sttestBtn.disabled = true;
            sttestMsg.textContent = T( 'assistant.thinking' );
            let j = null;
            try { j = ( await postOwn( { action: 'status_test' } ) ).body; } catch( e ) {}
            if( j && j.ok ) sttestMsg.textContent = TF( 'assistant.setFlightsTestOk', { text: j.text || '', ms: j.ms } );
            else sttestMsg.textContent = ( j && j.error ) || T( 'assistant.probError' );
            sttestMsg.classList.toggle( 'as-bad', ! ( j && j.ok ) );
            sttestBtn.disabled = false;
            status().catch( function() {} );
        } );

        // the memory: read when the dialog opens; saved when the box is left
        const memSize = function() { memLong.hidden = new TextEncoder().encode( mem.value ).length <= AssistantMemory.MAX; };
        let memOk = false;
        mem.disabled = true;
        AssistantMemory.read().then( function( got )
        {
            memOk = got.ok;
            if( ! got.ok ) { mem.placeholder = T( 'assistant.setMemoryUnread' ); return; }
            mem.value = got.text;
            mem.disabled = false;
            memSize();
        } ).catch( function() { mem.placeholder = T( 'assistant.setMemoryUnread' ); } );
        mem.addEventListener( 'input', memSize );
        mem.addEventListener( 'change', async function()
        {
            if( ! memOk ) return;
            let ok = false;
            try { ok = await AssistantMemory.save( mem.value ); } catch( e ) {}
            if( ! ok ) Ayni.toast( 'err', T( 'ayni.saveFailed' ) );
        } );
        // another device's lines merged in: shown, unless the box is being typed in
        memView = function( text ) { if( document.activeElement !== mem && mem.isConnected ) { mem.value = text; memSize(); } };

        days.addEventListener( 'change', async function()
        {
            const n = Math.round( Number( days.value ) );
            if( ! ( n >= 1 && n <= 3650 ) ) { days.value = String( own.proposal_days || 30 ); return; }
            days.value = String( n );
            if( await save( { proposal_days: n } ) ) own.proposal_days = n;
        } );
        noteBoxes.forEach( function( b ) { b.addEventListener( 'change', saveNotes ); } );
        bookBox.addEventListener( 'change', async function()
        {
            if( await save( { bookings: bookBox.checked } ) ) own.bookings = bookBox.checked;
            else bookBox.checked = !! own.bookings;
        } );
        [ noteMorning, noteEvening, quietFrom, quietTo ].forEach( function( inp ) { Ayni.timeField( inp, { onChange: saveNotes } ); } );
        noteLead.addEventListener( 'change', function()
        {
            const n = Math.round( Number( noteLead.value ) );
            if( ! ( n >= 5 && n <= 1440 ) ) { noteLead.value = String( ( own.notices || {} ).lead || 120 ); return; }
            noteLead.value = String( n );
            saveNotes();
        } );
        dbgBox.addEventListener( 'change', function()
        {
            debug = dbgBox.checked;
            try { localStorage.setItem( KEY_DEBUG, debug ? '1' : '0' ); } catch( e ) {}
            render();
        } );

        const x = Ayni.dialogButton( 'close', T( 'ayni.close' ) );
        x.addEventListener( 'click', function() { dl.close(); } );
        dl.place( [ x ] );
        dl.show();
        Ayni.tabs( tabRow, { value: 'model', items: TABS.map( function( x ) { return { value: x[ 0 ], label: T( x[ 1 ] ), panel: panes[ x[ 0 ] ] }; } ) } );
        tabRow.append( travel );
        placeTravel();
        new ResizeObserver( placeTravel ).observe( tabRow );
        rows();
        show();
        showSearch();
        showFlights();
        showStatus();
        models();
    }

    function showOff()
    {
        $( 'offNote' ).hidden = false;
        $( 'composer' ).hidden = true;
        $( 'tasksBtn' ).hidden = true;
        $( 'thinking' ).hidden = true;
        $( 'emptyHint' ).hidden = true;
    }

    function when( ms )
    {
        const d = new Date( ms ), now = new Date();
        const lang = Ayni.i18n.lang();
        const time = d.toLocaleTimeString( lang, { hour: '2-digit', minute: '2-digit' } );
        return d.toDateString() === now.toDateString() ? time : d.toLocaleDateString( lang, { day: 'numeric', month: 'short' } ) + ' ' + time;
    }

    function errorText( kind )
    {
        const keys = { setup: 'assistant.errSetup', budget: 'assistant.errBudget', llm: 'assistant.errLlm',
                       limit: 'assistant.errLimit', off: 'assistant.errOff', own: 'assistant.errOwn' };
        return T( keys[ kind ] || 'assistant.errCrash' );
    }

    function render()
    {
        const log = $( 'log' );
        log.querySelectorAll( '.as-msg' ).forEach( function( n ) { n.remove(); } );
        $( 'emptyHint' ).hidden = messages.length > 0;
        messages.forEach( function( m, i )
        {
            // Under an answer: how sure it is (0-5, as dots), then the time.
            const foot = Ayni.h( 'div', { class: 'as-when' } );
            if( m.role !== 'user' && typeof m.confidence === 'number' )
                foot.appendChild( Ayni.h( 'span', { class: 'as-conf', data: { level: m.confidence },
                    attrs: { 'data-tip': T( 'assistant.confidenceTip' ) },
                    text: '●●●●●'.slice( 0, m.confidence ) + '○○○○○'.slice( m.confidence ) + ' ' + TF( 'assistant.confidence', { n: m.confidence } ) } ) );
            foot.appendChild( document.createTextNode( when( m.at ) ) );
            const bubble = Ayni.h( 'div', { class: 'as-msg ' + ( m.role === 'user' ? 'me' : 'bot' ) + ( m.error ? ' failed' : '' ) }, [
                bubbleText( m ), foot ] );
            bubble.dataset.id = m.id || '';
            // A scheduled task's question (tasks.js): "Scheduled task · My day" on top.
            if( m.task )
            {
                const tn = AssistantTasks.name( m.task );
                bubble.prepend( Ayni.h( 'div', { class: 'as-notice', text: T( 'assistant.taskLabel' ) + ( tn ? ' · ' + tn : '' ) } ) );
            }
            // A notice nobody asked for (assistant_schedule.go): a label on top, "Notice · Morning summary".
            if( ( m.notice || [] ).length )
                bubble.prepend( Ayni.h( 'div', { class: 'as-notice', text: T( 'assistant.notice' ) + ' · ' +
                    m.notice.map( function( k ) { return T( 'assistant.note_' + k ); } ).join( ', ' ) } ) );
            // The web pages this answer used.
            if( m.role !== 'user' && ( m.sources || [] ).length )
                bubble.appendChild( Ayni.h( 'div', { class: 'as-sources' }, [ Ayni.h( 'span', { text: T( 'assistant.sources' ) } ) ].concat(
                    m.sources.filter( function( s ) { return s && /^https?:\/\//i.test( s.url || '' ); } ).map( function( s )
                    {
                        let host = s.url;
                        try { host = new URL( s.url ).hostname.replace( /^www\./, '' ); } catch( e ) {}
                        return Ayni.h( 'a', { attrs: { href: s.url, target: '_blank', rel: 'noopener noreferrer', title: s.url }, text: s.title || host } );
                    } ) ) ) );
            // A line it suggests remembering: "Note it" on the last answer only.
            if( m.note && i === messages.length - 1 && ! busy )
            {
                const noteIt = Ayni.h( 'button', { class: 'btn text bordered sm as-more', attrs: { type: 'button', 'data-tip': m.note },
                    text: noted[ m.id ] ? T( 'assistant.noted' ) : T( 'assistant.noteIt' ) } );
                noteIt.disabled = !! noted[ m.id ];
                noteIt.addEventListener( 'click', async function()
                {
                    noteIt.disabled = true;
                    let ok = false;
                    try { ok = await AssistantMemory.append( m.note ); } catch( e ) {}
                    if( ! ok ) { noteIt.disabled = false; Ayni.toast( 'err', T( 'ayni.saveFailed' ) ); return; }
                    noted[ m.id ] = true;
                    noteIt.textContent = T( 'assistant.noted' );
                } );
                bubble.appendChild( Ayni.h( 'p', { class: 'as-note-line', text: m.note } ) );
                bubble.appendChild( noteIt );
            }
            // The changes it proposes: a card each (proposalCard).
            if( m.role !== 'user' && ! m.error )
                ( m.proposals || [] ).forEach( function( id ) { bubble.appendChild( proposalCard( id ) ); } );
            // It asks leave to keep looking: a button on the last answer only.
            if( m.more && i === messages.length - 1 && ! busy )
                bubble.appendChild( Ayni.h( 'button', { class: 'btn text bordered sm as-more', attrs: { type: 'button' },
                    text: T( 'assistant.keepLooking' ), on: { click: function() { sendText( T( 'assistant.keepLookingText' ) ); } } } ) );
            // No model for them: the last answer opens ⚙ to set their own.
            if( m.error === 'own' && i === messages.length - 1 && ! busy )
                bubble.appendChild( Ayni.h( 'button', { class: 'btn text bordered sm as-more', attrs: { type: 'button' },
                    text: T( 'assistant.openSettings' ), on: { click: showSettings } } ) );
            if( debug && m.role !== 'user' && m.trace ) bubble.appendChild( traceBox( m.trace ) );
            log.appendChild( bubble );
        } );
        $( 'thinking' ).hidden = ! busy;
        $( 'sendBtn' ).disabled = busy;
        log.scrollTop = log.scrollHeight;
    }

    //------------------------------------------------------------------------//
    // PROPOSALS - the Assistant proposes, the app that owns the data applies
    // (server/go/assistant_propose.go). "Show and apply" opens that app with
    // ?proposal=<id>; it shows the change, applies it with its own code and
    // marks it applied. A message opens Chat with the text ready (Chat's
    // ?text=); the user picks the chat and sends it. "Discard" only marks it.

    const PROP_APP   = { 'trip.new': 'trips', 'trip.stages': 'trips', 'trip.expense': 'trips', 'tasks.add': 'tasks', 'calendar.add': 'calendar',
                         'mail.draft': 'email' };
    const PROP_LABEL = { 'trip.new': 'assistant.propTripNew', 'trip.stages': 'assistant.propTripStages', 'tasks.add': 'assistant.propTasks',
                         'calendar.add': 'assistant.propEvents', 'chat.text': 'assistant.propMessage', 'trip.expense': 'assistant.propExpense',
                         'mail.draft': 'assistant.propMail' };

    function openApp( url )
    {
        // a desktop window inside the desktop, a tab elsewhere; a blocked one opens here.
        // In an app's side panel the app's own window.open is the desktop's (ayni-deskpage.js hookOpen).
        url = new URL( url, location.href ).href;
        const host = document.documentElement.classList.contains( 'as-panel' ) ? window.parent : window;
        if( ! host.open( url, '_blank' ) ) Ayni.frame.owner().location.href = url;
    }

    async function closeProposal( id, result )
    {
        let res = null;
        try
        {
            res = await getJSON( API + 'assistant/proposal/' + id + '/done', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                                                                              body: JSON.stringify( { result: result } ) } );
        }
        catch( e ) {}
        if( ! res || ! res.ok ) { Ayni.toast( 'err', T( 'ayni.saveFailed' ) ); return false; }
        if( cards[ id ] ) cards[ id ].status = result;
        render();
        return true;
    }

    async function applyProposal( id, card )
    {
        if( card.type !== 'chat.text' )
        {
            if( PROP_APP[ card.type ] ) openApp( '../' + PROP_APP[ card.type ] + '/?proposal=' + id );
            return;
        }
        let res = null;
        try { res = await getJSON( API + 'assistant/proposal/' + id ); } catch( e ) {}
        const text = res && res.ok && res.body.data && typeof res.body.data.text === 'string' ? res.body.data.text : '';
        if( ! text ) { Ayni.toast( 'err', T( 'assistant.propGone' ) ); return; }
        openApp( '../chat/?text=' + encodeURIComponent( text ) );
        if( card.status !== 'applied' ) closeProposal( id, 'applied' );
    }

    function proposalCard( id )
    {
        const card = cards[ id ];
        if( ! card ) return Ayni.h( 'div', { class: 'as-prop gone', text: T( 'assistant.propGone' ) } );
        const head = Ayni.h( 'div', { class: 'as-prop-head' }, [
            Ayni.h( 'span', { class: 'as-prop-kind', text: T( PROP_LABEL[ card.type ] || 'proposal.title' ) } ),
            Ayni.h( 'span', { class: 'as-prop-title', text: card.title || '' } ) ] );
        const box = Ayni.h( 'div', { class: 'as-prop ' + card.status }, [ head ] );
        const acts = Ayni.h( 'div', { class: 'as-prop-acts' } );
        if( card.status === 'applied' || card.status === 'dismissed' )
            acts.appendChild( Ayni.h( 'span', { class: 'as-prop-state', text: T( card.status === 'applied' ? 'assistant.propApplied' : 'assistant.propDismissed' ) } ) );
        // applying again is harmless (fixed ids): kept on an applied one - but a mail draft
        // opened again would be a second draft in Drafts
        if( card.status !== 'dismissed' && ! ( card.type === 'mail.draft' && card.status === 'applied' ) )
            acts.appendChild( Ayni.h( 'button', { class: 'btn text bordered sm' + ( card.status === 'open' ? ' primary' : '' ), attrs: { type: 'button' },
                text: T( 'assistant.propApply' ), on: { click: function() { applyProposal( id, card ); } } } ) );
        if( card.status === 'open' )
            acts.appendChild( Ayni.h( 'button', { class: 'btn text bordered sm', attrs: { type: 'button' },
                text: T( 'assistant.propDismiss' ), on: { click: function() { closeProposal( id, 'dismissed' ); } } } ) );
        box.appendChild( acts );
        return box;
    }

    // The debug view of one answer.
    function traceBox( id )
    {
        const box = Ayni.h( 'div', { class: 'as-trace' } );
        trace( id ).then( function( tr )
        {
            if( tr.gone ) { box.textContent = T( 'assistant.traceGone' ); return; }
            box.appendChild( Ayni.h( 'div', { class: 'as-trace-sum', text: ( tr.model || '' ) + ' · ' +
                TF( 'assistant.traceTotals', { in: tr.in || 0, out: tr.out || 0, ms: tr.ms || 0 } ) } ) );
            ( tr.calls || [] ).forEach( function( c, i )
            {
                box.appendChild( Ayni.h( 'div', { class: 'as-trace-call', text: TF( 'assistant.traceCall', { n: i + 1, in: c.in, out: c.out, ms: c.ms } ) +
                    ( c.asked && c.asked.length ? ' → ' + c.asked.join( ', ' ) : '' ) + ( c.error ? ' · ' + c.error : '' ) } ) );
            } );
            if( ! ( tr.tools || [] ).length ) box.appendChild( Ayni.h( 'div', { class: 'as-trace-call', text: T( 'assistant.traceNoTools' ) } ) );
            ( tr.tools || [] ).forEach( function( t )
            {
                let result = t.result || '';
                try { result = JSON.stringify( JSON.parse( result ), null, 1 ); } catch( e ) {}
                box.appendChild( Ayni.h( 'details', { class: 'as-trace-tool' }, [
                    Ayni.h( 'summary', { text: t.name + '(' + JSON.stringify( t.args || {} ) + ') · ' + t.ms + ' ms' + ( t.error ? ' · ' + t.error : '' ) } ),
                    Ayni.h( 'pre', { text: result } ) ] ) );
            } );
            if( tr.stopped ) box.appendChild( Ayni.h( 'div', { class: 'as-trace-call failed',
                text: T( tr.stopped === 'tokens' ? 'assistant.traceStoppedTokens' : 'assistant.traceStoppedRounds' ) } ) );
            if( tr.detail ) box.appendChild( Ayni.h( 'div', { class: 'as-trace-call failed', text: tr.detail } ) );
        } );
        return box;
    }

    // The box grows with what is typed, up to a third of the screen (CSS).
    function grow()
    {
        const q = $( 'question' );
        q.style.height = 'auto';
        q.style.height = q.scrollHeight + 'px';
    }

    // The microphone: speech becomes text in the box, after what was typed;
    // the person checks it and sends. A second press stops listening.
    async function voice()
    {
        if( rec ) { rec.stop(); return; }
        let ok = false;
        try { ok = localStorage.getItem( KEY_VOICE ) === '1'; } catch( e ) {}
        if( ! ok )
        {
            ok = await Ayni.confirm( { title: T( 'assistant.voicePrivacyTitle' ), body: T( 'assistant.voicePrivacy' ),
                                       confirm: T( 'assistant.voiceAccept' ) } );
            if( ! ok ) return;
            try { localStorage.setItem( KEY_VOICE, '1' ); } catch( e ) {}
        }
        const q = $( 'question' ), mic = $( 'micBtn' );
        const before = q.value.trim() ? q.value.trim() + ' ' : '';
        const listening = function( on )
        {
            mic.classList.toggle( 'listening', on );
            const tip = T( on ? 'assistant.voiceStop' : 'assistant.voice' );
            mic.setAttribute( 'aria-label', tip );
            Ayni.setTip( mic, tip );
        };
        const r = new Speech();
        r.lang = Ayni.i18n.lang();
        r.interimResults = true;
        r.onresult = function( e )
        {
            let text = '';
            for( let i = 0; i < e.results.length; i++ ) text += e.results[ i ][ 0 ].transcript;
            q.value = before + text;
            grow();
        };
        r.onerror = function( e )
        {
            if( e.error === 'aborted' ) return;
            Ayni.toast( 'err', T( e.error === 'not-allowed' || e.error === 'service-not-allowed' ? 'assistant.voiceDenied' : 'assistant.voiceFailed' ) );
        };
        r.onend = function() { if( rec === r ) rec = null; listening( false ); q.focus(); };
        rec = r;
        listening( true );
        try { r.start(); }
        catch( e ) { rec = null; listening( false ); Ayni.toast( 'err', T( 'assistant.voiceFailed' ) ); }
    }

    //------------------------------------------------------------------------//
    // A PHOTO'S TEXT: read here (AyniPhoto.review + NayiveUI.ocr); only the
    // text goes, with the next question. The photo never leaves this device.

    const PHOTO_MAX = 8000;         // the server's asstPhotoTextMax
    let photoText = '';

    function setPhoto( text )
    {
        photoText = ( text || '' ).trim().slice( 0, PHOTO_MAX );
        $( 'photoChip' ).hidden = ! photoText;
        $( 'photoChipText' ).textContent = photoText ? T( 'assistant.photoText' ) + ': ' + photoText.replace( /\s+/g, ' ' ).slice( 0, 80 ) : '';
    }

    async function readPhoto( files )
    {
        if( ! files.length || ! window.AyniPhoto ) return;
        const out = await AyniPhoto.review( files.slice( 0, 4 ), { title: T( 'assistant.photo' ), ocr: NayiveUI.ocr(), textOnly: true,
                                                                   autoRead: true, go: { tip: T( 'assistant.photoUse' ), icon: 'check' } } );
        if( ! out ) return;
        if( ! ( out.text || '' ).trim() ) { Ayni.toast( 'warn', T( 'assistant.photoNone' ) ); return; }
        setPhoto( out.text );
        $( 'question' ).focus();
    }

    // A bubble's text: a failure in words (a booking's names its mail); a
    // question's photo text apart, under its label.
    function bubbleText( m )
    {
        if( m.error )
        {
            const booking = ( m.notice || [] ).indexOf( 'booking' ) >= 0 && m.text;
            return Ayni.h( 'div', { class: 'as-text', text: errorText( m.error ) + ( booking ? ' «' + m.text + '»' : '' ) } );
        }
        const at = m.role === 'user' ? ( m.text || '' ).indexOf( '<photo-text>' ) : -1;
        if( at < 0 ) return Ayni.h( 'div', { class: 'as-text', text: m.text } );
        const own = m.text.slice( 0, at ).trim();
        const read = m.text.slice( at + 12 ).replace( /<\/photo-text>\s*$/, '' ).trim();
        return Ayni.h( 'div', { class: 'as-text' }, [
            own ? Ayni.h( 'div', { text: own } ) : null,
            Ayni.h( 'div', { class: 'as-photo-text' }, [ Ayni.h( 'div', { class: 'as-notice', text: T( 'assistant.photoText' ) } ),
                                                       Ayni.h( 'div', { text: read } ) ] ) ].filter( Boolean ) );
    }

    async function send()
    {
        if( rec ) rec.abort();      // nothing more is written into the box once it is sent
        const q = $( 'question' );
        if( await sendText( q.value.trim(), '', '', photoText ) ) { q.value = ''; grow(); setPhoto( '' ); }
    }

    // Sends one question; true when the server took it. from, task, photo: as ask's.
    async function sendText( text, from, task, photo )
    {
        if( ( ! text && ! photo ) || busy ) return false;
        $( 'sendBtn' ).disabled = true;
        let sent = false;
        try { sent = await ask( text, from, task, photo ); } catch( e ) { Ayni.toast( 'err', T( 'assistant.errSend' ) ); }
        if( ! sent ) $( 'sendBtn' ).disabled = busy;
        return sent;
    }

    //------------------------------------------------------------------------//
    // WIRING

    Ayni.i18n.ready.then( async function()
    {
        try { debug = localStorage.getItem( KEY_DEBUG ) === '1'; } catch( e ) {}

        $( 'infoBtn' ).addEventListener( 'click', showInfo );
        $( 'setBtn' ).addEventListener( 'click', showSettings );
        // Scheduled tasks (tasks.js). Run now: a saved task by its id (the
        // server takes its text and tools); the unsaved "My day" as the old
        // My day button asked it (base + mail + trips).
        $( 'tasksBtn' ).addEventListener( 'click', function()
        {
            AssistantTasks.open( { run: function( t )
            {
                if( busy ) { Ayni.toast( 'warn', T( 'assistant.errBusy' ) ); return; }
                if( t.id ) sendText( t.text, '', t.id ); else sendText( t.text, 'my_day' );
            } } );
        } );
        AssistantMemory.onChange( function( text ) { if( memView ) memView( text ); } );
        $( 'composer' ).addEventListener( 'submit', function( e ) { e.preventDefault(); send(); } );
        if( Speech ) { $( 'micBtn' ).hidden = false; $( 'micBtn' ).addEventListener( 'click', voice ); }
        $( 'photoBtn' ).addEventListener( 'click', function() { $( 'photoFile' ).value = ''; $( 'photoFile' ).click(); } );
        $( 'photoFile' ).addEventListener( 'change', function() { readPhoto( Array.from( $( 'photoFile' ).files || [] ) ); } );
        $( 'photoDrop' ).addEventListener( 'click', function() { setPhoto( '' ); } );
        $( 'question' ).addEventListener( 'input', grow );
        $( 'question' ).addEventListener( 'keydown', function( e )
        {
            if( e.key === 'Enter' && ! e.shiftKey && ! e.isComposing ) { e.preventDefault(); send(); }
        } );

        Ayni.help( { title: T( 'assistant.title' ), lead: T( 'assistant.helpLead' ), rows: [
            { sel: '#question', icon: 'chat', text: T( 'assistant.helpAsk' ) },
            { sel: '#tasksBtn', icon: 'clock', text: T( 'assistant.helpTasks' ) },
            { sel: '#micBtn', icon: 'mic', text: T( 'assistant.helpVoice' ) },
            { sel: '#photoBtn', icon: 'camera', text: T( 'assistant.helpPhoto' ) },
            { sel: '#infoBtn', icon: 'info', text: T( 'assistant.helpInfo' ) },
            { sel: '#setBtn', icon: 'settings', text: T( 'assistant.helpSettings' ) },
            { icon: 'stats', name: T( 'assistant.helpConfName' ), text: T( 'assistant.helpConf' ) },
            { icon: 'search', name: T( 'assistant.keepLooking' ), text: T( 'assistant.helpMore' ) },
            { icon: 'note', name: T( 'assistant.noteIt' ), text: T( 'assistant.helpNote' ) },
            { icon: 'check', name: T( 'assistant.helpProposeName' ), text: T( 'assistant.helpPropose' ) },
            { icon: 'globe', name: T( 'assistant.sources' ), text: T( 'assistant.helpWeb' ) },
            { icon: 'flight', name: T( 'assistant.setFlightsHead' ), text: T( 'assistant.helpFlights' ) },
            { icon: 'book', name: T( 'assistant.helpReadsName' ), text: T( 'assistant.helpReads' ) },
            { icon: 'lock', name: T( 'assistant.helpPrivacyName' ), text: T( 'assistant.helpPrivacy' ) } ] } );

        let ok = false;
        try { ok = await load(); } catch( e ) {}
        if( ! ok ) return;
        $( 'composer' ).hidden = false;
        $( 'tasksBtn' ).hidden = false;
        $( 'question' ).focus();
        // the tasks' names, for the labels on their questions; then, opened
        // from a task's push (?msg=<answer id>), that answer in view
        AssistantTasks.load().catch( function() {} ).then( function()
        {
            render();
            const want = new URLSearchParams( location.search ).get( 'msg' );
            const hit = want && Array.prototype.find.call( $( 'log' ).querySelectorAll( '.as-msg' ), function( b ) { return b.dataset.id === want; } );
            if( hit ) hit.scrollIntoView( { block: 'start' } );
        } );
        watch();
        // back from the app that applied a proposal: its card shows the new state
        const again = function() { if( ! document.hidden ) load().catch( function() {} ); };
        document.addEventListener( 'visibilitychange', again );
        window.addEventListener( 'focus', again );
    } );
} )();
