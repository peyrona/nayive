// SEALED - a user-data write path (docs/sealed-crud.md): announce a change, keep it minimal, then `node tools/data-safety-test/run.mjs` must be ALL GREEN.
/* proposal.js - an Assistant proposal (?proposal=<id>, shared/ui.js NayiveUI.proposal):
   expenses go to expenses.js (applyExpenseProposal); here a new trip and/or new stages, shown in a pick list, then made with this app's own
   code - a new trip through claimNewTripDir + persistTrip (as saveTrip), stages
   through mutateTrip. Every element carries a fixed id, used as the trip's or the
   stage's own: applying twice never adds anything twice. Stages are only ADDED.

   What is in p.data was written by a language model from mails and web pages:
   every field is checked here, and nothing but the fields below is taken. */

const PROP_ID   = /^[0-9a-f]{16}$/;
const PROP_DATE = /^\d{4}-\d{2}-\d{2}$/;
const PROP_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function propText( v, max ) { return typeof v === 'string' ? v.trim().slice( 0, max ) : ''; }
function propTime( v )      { return typeof v === 'string' && PROP_TIME.test( v ) ? v : ''; }
function propDate( v )
{
    if( typeof v !== 'string' || ! PROP_DATE.test( v ) ) return '';
    const d = new Date( v + 'T00:00:00Z' );
    return ! isNaN( d ) && d.toISOString().slice( 0, 10 ) === v ? v : '';   // never 2027-02-31
}

// One proposed stage as openAddStage makes a new one, or null when it is not
// one: no place, no start day, or it ends before it starts (with no end time,
// the days alone count: a same-day stage "from 10:30" is one). lat/lon stay
// absent and tz empty: the map's own lookup (ensureRouteCoords) fills them in
// once the trip is open.
function propStage( s )
{
    if( ! s || typeof s !== 'object' || typeof s.id !== 'string' || ! PROP_ID.test( s.id ) ) return null;
    const location  = propText( s.location, 200 );
    const startDate = propDate( s.startDate );
    if( ! location || ! startDate ) return null;
    const st = { id: s.id, location: location, startDate: startDate, startTime: propTime( s.startTime ),
                 endDate: propDate( s.endDate ) || startDate, endTime: propTime( s.endTime ),
                 transport: typeof s.transport === 'string' && ownKey( TRANSPORT_COLORS, s.transport ) ? s.transport : 'other',
                 tz: null, tzLabel: '', tzStatus: 'idle', notes: propText( s.notes, 2000 ), enabled: true, documents: [] };
    const ends = st.endTime ? stageDateTimeKey( st.endDate, st.endTime ) < stageDateTimeKey( st.startDate, st.startTime ) : st.endDate < st.startDate;
    return ends ? null : st;
}

function propStageSub( st )
{
    const when = function( d, t ) { return d + ( t ? ' ' + t : '' ); };
    return fmtRange( when( st.startDate, st.startTime ), when( st.endDate, st.endTime ) ) + ' · ' + ( ownKey( TRANSPORT_LABELS(), st.transport ) || '' );
}

// The trip by its id as trip.json has it: a number (made by hand) or a string
// (made from a proposal) - the server sends it with its own JSON type.
function propFindTrip( id ) { return trips.find( function( t ) { return t.id === id; } ) || null; }

// Called once, after the first load of the trips (init.js).
async function applyTripProposal()
{
    // How the first load went: a trip.json it could not read (an error, or
    // offline - the list then came from this device's copy) may be this very
    // trip, so a NEW trip is not made over that doubt.
    const readState = syncState;
    const p = await NayiveUI.proposal( [ 'trip.new', 'trip.stages', 'trip.expense' ] );
    if( ! p ) return;
    if( p.type === 'trip.expense' ) return applyExpenseProposal( p );     // expenses.js

    const d    = p.data;
    const pt   = d.trip && typeof d.trip === 'object' && ! Array.isArray( d.trip ) ? d.trip : {};
    const tid  = pt.id;
    const seen = new Set();
    const stages = ( Array.isArray( d.stages ) ? d.stages : [] ).map( propStage )
        .filter( function( st ) { if( ! st || seen.has( st.id ) ) return false; seen.add( st.id ); return true; } );

    if( ! ( ( typeof tid === 'string' && tid ) || Number.isSafeInteger( tid ) ) || ( p.type === 'trip.stages' && ! stages.length ) )
    {
        Ayni.toast( 'err', T( 'proposal.bad' ) );
        return;
    }

    // The trip: one of ours with that id (a trip.new already applied counts),
    // or, for trip.new, the new one. Its trip notes have no place in Trips.
    let trip    = propFindTrip( tid );
    let newTrip = null;

    if( ! trip )
    {
        if( p.type !== 'trip.new' ) { Ayni.toast( 'err', T( 'proposal.noTrip' ) ); return; }
        const destination = propText( pt.destination, 200 );
        const startDate   = propDate( pt.startDate );
        const endDate     = propDate( pt.endDate ) || startDate;
        if( typeof tid !== 'string' || ! PROP_ID.test( tid ) || seen.has( tid ) || ! destination || ! startDate || endDate < startDate )
        {
            Ayni.toast( 'err', T( 'proposal.bad' ) );
            return;
        }
        newTrip = { id: tid, destination: destination, startDate: startDate, endDate: endDate, documents: [] };
    }
    else if( tripIsRO( trip ) ) { Ayni.toast( 'err', T( 'proposal.readOnly' ) ); return; }

    const had   = new Set( trip ? trip.stages.map( function( st ) { return st.id; } ) : [] );
    const items = [];
    if( newTrip )                    items.push( { id: newTrip.id, text: newTrip.destination, sub: fmtRange( newTrip.startDate, newTrip.endDate ) } );
    else if( p.type === 'trip.new' ) items.push( { id: tid, text: trip.destination, sub: fmtRange( trip.startDate, trip.endDate ), have: true } );
    stages.forEach( function( st ) { items.push( { id: st.id, text: st.location, sub: propStageSub( st ), have: had.has( st.id ) } ); } );

    const ids = await NayiveUI.proposalPick( p.title, items );
    if( ids === null ) return;                              // Cancel: the proposal stays open
    if( ! ids.length ) { p.done( 'applied' ); return; }     // all of it is there already

    const pick = new Set( ids );
    const add  = stages.filter( function( st ) { return pick.has( st.id ); } );

    // The list may have been read again while the dialog was open: the trip as it is NOW.
    trip = propFindTrip( tid );
    if( trip && tripIsRO( trip ) ) { Ayni.toast( 'err', T( 'proposal.readOnly' ) ); return; }

    if( ! trip )
    {
        if( ! newTrip || ! pick.has( newTrip.id ) ) return;   // stages with no trip to go in
        if( ! navigator.onLine || readState === 'error' || readState === 'offline' ) { Ayni.toast( 'err', T( 'proposal.offline' ) ); return; }

        // As saveTrip: the folder claimed on the server, trip.json create-only,
        // never over another trip; then the store takes the file over. Once
        // claimed it IS a trip (in the list at once): applying again finds it.
        const make = function( dirName ) { return { ...newTrip, stages: add.map( function( st ) { return { ...st }; } ), dirName: dirName, _base: 'data/trips/' + dirName }; };
        let dirName;
        try { dirName = await claimNewTripDir( newTrip.destination, newTrip.startDate, function( dn ) { return JSON.stringify( make( dn ), null, 2 ); } ); }
        catch( _ )
        {
            setSyncStatus( 'error' );
            Ayni.toast( 'err', navigator.onLine ? T( 'trips.createFailed' ) : T( 'proposal.offline' ) );
            return;
        }
        const created = make( dirName );
        if( ! propFindTrip( tid ) ) trips = [ ...trips, created ];
        try { await persistTrip( created ); } catch( _ ) { setSyncStatus( 'error' ); }
    }
    else
    {
        // Only stages it does not have yet, checked on the trip as mutateTrip
        // finds it; nothing already there is changed.
        const fresh = function( t ) { const have = new Set( t.stages.map( function( st ) { return st.id; } ) );
                                      return add.filter( function( st ) { return ! have.has( st.id ); } ); };
        if( fresh( trip ).length )
            mutateTrip( trip.id, function( t ) { const more = fresh( t ); return more.length ? { ...t, stages: [ ...t.stages, ...more.map( function( st ) { return { ...st }; } ) ] } : t; } );
    }

    // Open it (as ?open= does: no location prompt): drawing its detail runs the
    // map's lookup for the new stages' place and zone.
    const done = propFindTrip( tid );
    if( done && ! anySheetOpen() ) { hoveredStageId = null; selectedTripId = done.id; view = 'detail'; }
    renderAll();
    Ayni.toast( 'ok', T( 'proposal.applied' ) );
    p.done( 'applied' );
}
