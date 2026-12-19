// SEALED - a user-data write path (docs/sealed-crud.md): announce a change, keep it minimal, then `node tools/data-safety-test/run.mjs` must be ALL GREEN.
/* expenses.js - a trip's expenses (travel assistant, phase 6).

   Each trip keeps them in its own folder: data/trips/<dir>/expenses.json,
   { "expenses": [ { id, what, amount, currency, date, kind, note } ] }. This
   page is its ONLY writer, through its own AyniStore (offline: cached at once,
   sent when the connection is back). The server only reads it (the
   Assistant's expenses_list, server/go/assistant_secretary.go).

   SAVING - the Habits / Tasks rules: nothing is written before a good read;
   a file that cannot be read (no server and nothing cached, or not JSON) is
   never taken for an empty one, and never written over. Two devices that
   saved from the same copy are merged by expense id (expMerge): one side's
   new expense and the other's edit both stay; one removed stays removed.

   Amounts are kept AS PAID, in their own currency; the total in euros is only
   shown, worked out with the Calculator's live rates (shared/ayni/ayni-fx.js),
   and marked approximate where a rate is not verified.

   A trip shared with us (read-only) shows no Expenses: they are the owner's.

   An Assistant proposal "trip.expense" (a receipt's photo read by the camera,
   or expenses the user told it) is applied here: applyExpenseProposal, called
   from proposal.js. Each expense carries a fixed id made by the server:
   applying twice never adds twice. What is in it was written by a language
   model: every field is checked, nothing else is taken. */

const EXP_FILE  = 'expenses.json';
const EXP_KINDS = [ 'food', 'lodging', 'transport', 'activities', 'shopping', 'other' ];
const EXP_ID    = /^[0-9a-f]{16,32}$/;
const EXP_CUR   = /^[A-Z]{3}$/;
const EXP_MAX   = 1e9;

let expStore   = null;
const expState = {};      // tripBase -> { ok: true | false | null (reading), list: [...], read: Promise }
let expOpen    = null;    // the Expenses section on screen: { base, body }
let expFxOn    = false;   // AyniFx started (only when a currency other than the euro is kept)

function expPath( trip ) { return tripBase( trip ) + '/' + EXP_FILE; }

function expParse( text )
{
    try
    {
        const v = JSON.parse( text );
        return v && typeof v === 'object' && ! Array.isArray( v ) && Array.isArray( v.expenses ) ? v : null;
    }
    catch( _ ) { return null; }
}

// Two devices saved from the same copy (ayni-store.js MERGE): the lists by id.
function expMerge( path, base, mine, theirs )
{
    if( ! /\/expenses\.json$/.test( path ) ) return null;
    const m = expParse( mine ), t = expParse( theirs ), b = base == null ? null : expParse( base );
    if( ! m || ! t ) return null;
    const S = AyniStore;
    const list = S.mergeLists( b ? b.expenses : null, m.expenses, t.expenses,
                               { id: function( x ) { return x && x.id; }, both: S.mergeFields } );
    return JSON.stringify( { expenses: list }, null, 2 );
}

function expStart()
{
    if( expStore ) return;
    expStore = AyniStore.createStore( { apiBase: API_FILES, conflicts: true, merge: expMerge } );
    expStore.onMerged( function( path, body )
    {
        const base = path.replace( /\/expenses\.json$/, '' );
        const doc  = expParse( body );
        if( ! doc || ! expState[ base ] ) return;
        expState[ base ] = { ok: true, list: doc.expenses, read: expState[ base ].read };
        expRefill( base );
    } );
    window.addEventListener( 'pagehide', function() { try { expStore.flush(); } catch( _ ) {} } );
}

// The trip's expenses, read once per page (a failed read is tried again).
function expLoad( trip )
{
    expStart();
    const base = tripBase( trip );
    const st = expState[ base ];
    if( st && st.ok !== false ) return st.read;
    const read = ( async function()
    {
        let res = null;
        try { res = await expStore.read( base + '/' + EXP_FILE ); } catch( _ ) {}
        let got;
        if( res && res.source === 'empty' ) got = { ok: true, list: [] };
        else if( res && typeof res.body === 'string' )
        {
            const doc = expParse( res.body );
            got = doc ? { ok: true, list: doc.expenses } : { ok: false, list: [] };
        }
        else got = { ok: false, list: [] };
        got.read = read;
        expState[ base ] = got;
        expRefill( base );
        return got;
    } )();
    expState[ base ] = { ok: null, list: [], read: read };
    return read;
}

// The whole list saved, after a good read only.
function expSave( trip, list )
{
    const base = tripBase( trip );
    const st = expState[ base ];
    if( tripIsRO( trip ) || ! st || st.ok !== true ) { Ayni.toast( 'err', T( 'trips.expUnread' ) ); return Promise.resolve( false ); }
    expState[ base ] = { ok: true, list: list, read: st.read };
    expRefill( base );
    return expStore.write( base + '/' + EXP_FILE, JSON.stringify( { expenses: list }, null, 2 ) )
        .then( function() { return true; }, function() { setSyncStatus( 'error' ); return false; } );
}

function expNewId()
{
    const b = new Uint8Array( 8 );
    crypto.getRandomValues( b );
    return Array.from( b, function( x ) { return x.toString( 16 ).padStart( 2, '0' ); } ).join( '' );
}

// One expense as it is shown and saved, or null when it is not one.
function expClean( x )
{
    if( ! x || typeof x !== 'object' || typeof x.id !== 'string' || ! x.id ) return null;
    const what     = typeof x.what === 'string' ? x.what.trim().slice( 0, 200 ) : '';
    const amount   = Number( x.amount );
    const currency = typeof x.currency === 'string' ? x.currency.trim().toUpperCase() : '';
    const date     = typeof x.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test( x.date ) ? x.date : '';
    if( ! what || ! ( amount > 0 && amount <= EXP_MAX ) || ! EXP_CUR.test( currency ) || ! date ) return null;
    return { id: x.id, what: what, amount: Math.round( amount * 100 ) / 100, currency: currency, date: date,
             kind: EXP_KINDS.indexOf( x.kind ) >= 0 ? x.kind : 'other',
             note: typeof x.note === 'string' ? x.note.trim().slice( 0, 1000 ) : '' };
}

function expMoney( n, cur )
{
    try { return new Intl.NumberFormat( Ayni.i18n.lang(), { style: 'currency', currency: cur } ).format( n ); }
    catch( _ ) { return n.toFixed( 2 ) + ' ' + cur; }
}

function expKindLabel( k ) { return T( 'trips.expKind_' + ( EXP_KINDS.indexOf( k ) >= 0 ? k : 'other' ) ); }

// The amount typed: "23,50", "1.234,50", "23.5".
function expAmount( s )
{
    let t = String( s || '' ).replace( /[^\d.,]/g, '' );
    const mark = Math.max( t.lastIndexOf( '.' ), t.lastIndexOf( ',' ) );
    if( mark >= 0 && t.length - mark - 1 >= 1 && t.length - mark - 1 <= 2 ) t = t.slice( 0, mark ).replace( /[.,]/g, '' ) + '.' + t.slice( mark + 1 );
    else t = t.replace( /[.,]/g, '' );
    const n = Number( t );
    return n > 0 && n <= EXP_MAX ? Math.round( n * 100 ) / 100 : null;
}

//------------------------------------------------------------------------//
// THE SECTION - "Expenses  [+]" in the open trip, under the itinerary.

function buildExpensesSection( trip )
{
    const sec = collapsibleSection( T( 'trips.expenses' ), false, 'exp',
                                    [ headingBtn( T( 'trips.expAdd' ), ICON_PLUS, function() { openExpense( trip, null ); } ) ] );
    expOpen = { base: tripBase( trip ), body: sec.body };
    expFill( trip, sec.body );
    expLoad( trip );
    return sec.el;
}

function expRefill( base )
{
    if( ! expOpen || expOpen.base !== base || ! expOpen.body.isConnected ) return;
    const trip = trips.find( function( t ) { return tripBase( t ) === base; } );
    if( trip ) expFill( trip, expOpen.body );
}

function expFill( trip, body )
{
    body.textContent = '';
    const st = expState[ tripBase( trip ) ];
    if( ! st || st.ok === null ) { body.appendChild( emptyNote( T( 'trips.expReading' ) ) ); return; }
    if( st.ok === false ) { body.appendChild( emptyNote( T( 'trips.expUnread' ) ) ); return; }
    const list = st.list.map( expClean ).filter( Boolean )
        .sort( function( a, b ) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; } );
    if( ! list.length ) { body.appendChild( emptyNote( T( 'trips.expNone' ) ) ); return; }

    const rows = document.createElement( 'div' );
    rows.className = 'exp-list';
    list.forEach( function( x )
    {
        const row = document.createElement( 'button' );
        row.type = 'button';
        row.className = 'exp-row';
        Ayni.setTip( row, T( 'trips.expEdit' ) );
        const main = document.createElement( 'span' );
        main.className = 'exp-main';
        const what = document.createElement( 'span' );
        what.className = 'exp-what';
        what.textContent = x.what;
        const sub = document.createElement( 'span' );
        sub.className = 'exp-sub';
        sub.textContent = x.date + ' · ' + expKindLabel( x.kind );
        main.append( what, sub );
        const amt = document.createElement( 'span' );
        amt.className = 'exp-amount';
        amt.textContent = expMoney( x.amount, x.currency );
        row.append( main, amt );
        row.addEventListener( 'click', function() { openExpense( trip, x ); } );
        rows.appendChild( row );
    } );
    body.appendChild( rows );

    // the totals, one per currency, and about how much in euros
    const sums = {};
    list.forEach( function( x ) { sums[ x.currency ] = Math.round( ( ( sums[ x.currency ] || 0 ) + x.amount ) * 100 ) / 100; } );
    const tot = document.createElement( 'div' );
    tot.className = 'exp-total';
    tot.textContent = T( 'trips.expTotal' ) + ': ' + Object.keys( sums ).sort().map( function( c ) { return expMoney( sums[ c ], c ); } ).join( ' + ' );
    body.appendChild( tot );
    const eur = expEuros( sums );
    if( eur )
    {
        const e = document.createElement( 'div' );
        e.className = 'exp-total exp-eur' + ( eur.approx ? ' approx' : '' );
        e.textContent = TF( eur.approx ? 'trips.expInEurApprox' : 'trips.expInEur', { sum: expMoney( eur.sum, 'EUR' ), day: eur.day } );
        body.appendChild( e );
    }
}

// The sum in euros, when another currency is kept and every rate is known.
function expEuros( sums )
{
    const codes = Object.keys( sums );
    if( ! codes.some( function( c ) { return c !== 'EUR'; } ) || ! window.AyniFx ) return null;
    if( ! expFxOn )
    {
        expFxOn = true;
        AyniFx.onChange( function() { if( expOpen ) expRefill( expOpen.base ); } );
        AyniFx.start();
    }
    let sum = 0, approx = false;
    for( const c of codes )
    {
        if( c === 'EUR' ) { sum += sums[ c ]; continue; }
        let r = AyniFx.rate( c, 'EUR' );
        if( r == null )
        {
            const a = AyniFx.approx( c, 'EUR' );
            if( ! a ) return null;
            r = a.rate;
            approx = true;
        }
        sum += sums[ c ] * r;
    }
    return { sum: Math.round( sum * 100 ) / 100, approx: approx || AyniFx.offline(), day: AyniFx.date() || '' };
}

//------------------------------------------------------------------------//
// ONE EXPENSE - add, change or delete it (a dialog of its own).

function expDefaultCurrency( trip, list )
{
    if( list.length ) return list[ list.length - 1 ].currency;
    const c = ( trip.stages || [] ).length ? stageCurrency( trip.stages[ 0 ] ) : detectCurrency( trip.destination );
    return c && c.matched !== false && EXP_CUR.test( c.code ) ? c.code : 'EUR';
}

async function openExpense( trip, x )
{
    if( tripIsRO( trip ) ) return;
    const st = await expLoad( trip );
    if( ! st.ok ) { Ayni.toast( 'err', T( 'trips.expUnread' ) ); return; }
    const list  = st.list.map( expClean ).filter( Boolean );
    const today = new Date().toISOString().slice( 0, 10 );
    const draft = x ? { ...x } : { id: expNewId(), what: '', amount: '', currency: expDefaultCurrency( trip, list ),
                                   date: trip.startDate <= today && today <= ( trip.endDate || trip.startDate ) ? today : trip.startDate,
                                   kind: 'food', note: '' };

    const dl = Ayni.dialog( { title: T( x ? 'trips.expEdit' : 'trips.expAdd' ), cls: 'exp-dialog' } );
    const amount = textField( T( 'trips.expAmount' ), '0,00', x ? String( x.amount ) : '', function( v ) { draft.amount = v; } );
    amount.querySelector( 'input' ).inputMode = 'decimal';
    const cur = textField( T( 'trips.expCurrency' ), 'EUR', draft.currency, function( v ) { draft.currency = v.trim().toUpperCase(); } );
    const curIn = cur.querySelector( 'input' );
    curIn.maxLength = 3;
    curIn.autocapitalize = 'characters';
    const money = document.createElement( 'div' );
    money.className = 'exp-money';
    money.append( amount, cur );
    dl.body.append(
        textField( T( 'trips.expWhat' ), T( 'trips.expWhatHint' ), draft.what, function( v ) { draft.what = v; } ),
        money,
        dateField( T( 'trips.expDate' ), draft.date, function( v ) { draft.date = v; } ),
        selectField( T( 'trips.expKind' ), draft.kind, EXP_KINDS.map( function( k ) { return [ k, expKindLabel( k ) ]; } ),
                     function( v ) { draft.kind = v; } ),
        textAreaField( T( 'trips.expNote' ), '', draft.note, function( v ) { draft.note = v; }, 2 ) );

    const cancel = Ayni.dialogButton( 'close', T( 'ayni.cancel' ) );
    const ok     = Ayni.dialogButton( 'primary', T( 'ayni.accept' ) );
    const btns   = [ cancel ];
    if( x )
    {
        // inside a dialog already: it goes at once, no second question
        const del = Ayni.dialogButton( 'danger', T( 'trips.expDelete' ) );
        del.addEventListener( 'click', function()
        {
            const now = ( expState[ tripBase( trip ) ] || {} ).list || [];
            expSave( trip, now.filter( function( e ) { return ! e || e.id !== x.id; } ) );
            dl.close();
        } );
        btns.push( del );
    }
    btns.push( ok );
    dl.place( btns );
    cancel.addEventListener( 'click', function() { dl.close(); } );
    ok.addEventListener( 'click', function()
    {
        const n = expAmount( draft.amount );
        const clean = expClean( { ...draft, amount: n } );
        if( ! clean )
        {
            Ayni.toast( 'err', ! String( draft.what ).trim() ? T( 'trips.expNeedWhat' ) : n == null ? T( 'trips.expNeedAmount' )
                             : ! EXP_CUR.test( draft.currency ) ? T( 'trips.expNeedCurrency' ) : T( 'trips.expNeedDate' ) );
            return;
        }
        // on the list as it is NOW (a merge may have come in meanwhile): replaced in place, or added
        const now = ( expState[ tripBase( trip ) ] || {} ).list || [];
        const at  = now.findIndex( function( e ) { return e && e.id === clean.id; } );
        const next = now.slice();
        if( at >= 0 ) next[ at ] = clean; else next.push( clean );
        expSave( trip, next );
        expandSection( 'exp' );
        dl.close();
    } );
    dl.show();
}

//------------------------------------------------------------------------//
// AN ASSISTANT PROPOSAL "trip.expense" (proposal.js hands it over).

function expFromProp( e )
{
    if( ! e || typeof e !== 'object' || typeof e.id !== 'string' || ! EXP_ID.test( e.id ) ) return null;
    const c = expClean( e );
    return c && propDate( c.date ) ? c : null;
}

async function applyExpenseProposal( p )
{
    const d    = p.data;
    const tid  = d.trip && typeof d.trip === 'object' ? d.trip.id : null;
    const seen = new Set();
    const items = ( Array.isArray( d.expenses ) ? d.expenses : [] ).map( expFromProp )
        .filter( function( x ) { if( ! x || seen.has( x.id ) ) return false; seen.add( x.id ); return true; } );
    if( ! ( ( typeof tid === 'string' && tid ) || Number.isSafeInteger( tid ) ) || ! items.length ) { Ayni.toast( 'err', T( 'proposal.bad' ) ); return; }

    let trip = propFindTrip( tid );
    if( ! trip ) { Ayni.toast( 'err', T( 'proposal.noTrip' ) ); return; }
    if( tripIsRO( trip ) ) { Ayni.toast( 'err', T( 'proposal.readOnly' ) ); return; }

    const st = await expLoad( trip );
    if( ! st.ok ) { Ayni.toast( 'err', T( 'trips.expUnread' ) ); return; }
    const had = new Set( st.list.map( function( e ) { return e && e.id; } ) );
    const ids = await NayiveUI.proposalPick( p.title, items.map( function( x )
    {
        return { id: x.id, text: x.what, sub: expMoney( x.amount, x.currency ) + ' · ' + x.date + ' · ' + expKindLabel( x.kind ),
                 have: had.has( x.id ) };
    } ) );
    if( ids === null ) return;                              // Cancel: the proposal stays open
    if( ! ids.length ) { p.done( 'applied' ); return; }     // all of it is there already

    // the trip and its list as they are NOW (a re-read or a merge may have come in)
    trip = propFindTrip( tid );
    if( ! trip || tripIsRO( trip ) ) { Ayni.toast( 'err', T( 'proposal.noTrip' ) ); return; }
    const now  = ( expState[ tripBase( trip ) ] || {} ).list || [];
    const have = new Set( now.map( function( e ) { return e && e.id; } ) );
    const pick = new Set( ids );
    const add  = items.filter( function( x ) { return pick.has( x.id ) && ! have.has( x.id ); } );
    if( add.length && ! await expSave( trip, now.concat( add ) ) ) return;

    expandSection( 'exp' );
    if( ! anySheetOpen() ) { hoveredStageId = null; selectedTripId = trip.id; view = 'detail'; }
    renderAll();
    Ayni.toast( 'ok', T( 'proposal.applied' ) );
    p.done( 'applied' );
}
