/* render.js - the header and the content (trip list / open trip). */

//------------------------------------------------------------------------//
// RENDERING - HEADER

function renderHeader()
{
    const header = document.getElementById( 'tripHeader' );
    searchHadFocus = !! tripSearchEls && document.activeElement === tripSearchEls[ 0 ].firstChild;
    header.innerHTML = '';

    // Trailing controls go in their own group so the whole button bar
    // wraps below the title as a unit when the header is too narrow. Inside
    // it, the two groups of every header (shared/app.css HEADER): the tools,
    // then the help.
    const actions = document.createElement( 'div' );
    actions.className = 'trip-header-actions header-actions tall';
    actions.setAttribute( 'role', 'toolbar' );          // an Ayni toolbar: one Tab stop, the arrows move
    actions.setAttribute( 'aria-label', Ayni.t( 'ui.actions' ) );
    const tools = document.createElement( 'div' );
    tools.className = 'tb-group';
    const sys = document.createElement( 'div' );
    sys.className = 'tb-group tb-sys';

    // The search comes first in the tools (shared/app.css HEADER), on both screens.
    tools.append( ...searchParts() );

    if( view === 'list' )
    {
        header.appendChild( svgIcon( ICON_TRIP, 26, 'app-icon' ) );

        const h1 = document.createElement( 'h1' );
        h1.className = 'app-title';
        h1.textContent = 'Trips';
        header.appendChild( h1 );

        const addBtn = document.createElement( 'button' );
        addBtn.className = 'btn';
        addBtn.id    = 'addTripBtn';          // the help dialog points at it
        Ayni.setTip( addBtn, T( 'trips.addTrip' ) );
        addBtn.appendChild( svgIcon( ICON_PLUS, 18 ) );
        addBtn.addEventListener( 'click', openAddTrip );
        tools.appendChild( addBtn );

        // Settings: Location (the URL that feeds every trip's Journey map)
        // and General (the trip reminder) - route.js openSettings.
        const setBtn = document.createElement( 'button' );
        setBtn.className = 'btn';
        setBtn.type  = 'button';
        setBtn.id    = 'settingsBtn';         // the help dialog points at it
        Ayni.setTip( setBtn, T( 'ui.settings' ) );
        setBtn.setAttribute( 'aria-label', setBtn.dataset.tip );
        setBtn.innerHTML = Ayni.icon( 'settings' );
        setBtn.addEventListener( 'click', openSettings );
        sys.appendChild( setBtn );

        sys.appendChild( buildAsstBtn() );
        sys.appendChild( buildHelpBtn() );
        actions.append( tools, sys, buildSyncIndicator() );
        header.appendChild( actions );
        Ayni.init( actions );                 // made after Ayni started: one Tab stop, the arrows move
    }
    else
    {
        const trip = findTrip( selectedTripId );

        if( ! trip ) { view = 'list'; renderHeader(); return; }

        const backBtn = iconBtn( 'btn', T( 'trips.backToTrips' ), ICON_ARROW_L, 17, goToList );
        header.appendChild( backBtn );

        const titleWrap = document.createElement( 'div' );
        titleWrap.className = 'trip-header-title';

        // The name and, on a trip somebody shared with us, the read-only pill
        // right after it: the pill says something about THIS trip, so it reads
        // next to its name instead of among the action buttons at the far end.
        const nameRow = document.createElement( 'div' );
        nameRow.className = 'trip-header-name';
        const h1 = document.createElement( 'h1' );
        h1.textContent = trip.destination;
        nameRow.appendChild( h1 );

        if( tripIsRO( trip ) ) nameRow.appendChild( NayiveUI.sharedBadge( sharedBy( trip ) ) );

        const sub = document.createElement( 'span' );
        sub.className = 'trip-header-sub';
        sub.textContent = fmtRange( trip.startDate, trip.endDate );
        titleWrap.appendChild( nameRow );
        titleWrap.appendChild( sub );
        header.appendChild( titleWrap );

        const mapBtn = document.createElement( 'button' );
        mapBtn.id = 'mapBtn';
        mapBtn.className = 'btn';
        Ayni.setTip( mapBtn, T( 'trips.routeMap' ) );
        mapBtn.appendChild( svgIcon( ICON_MAP, 17 ) );
        mapBtn.addEventListener( 'click', openMapSheet );
        tools.appendChild( mapBtn );

        // The currency converter lives in the header only when the whole trip uses one
        // currency (or has no stages yet). When stages span several currencies it moves
        // onto each stage card instead - see buildStageItem().
        if( currencyPlacement( trip ) === 'trip' )
        {
            const calcBtn = iconBtn( 'btn', null, ICON_CALCULATOR, 17, function() { openCurrency(); } );

            // With no stages AND a destination that isn't a recognisable place, the
            // converter can only fall back to a guessed EUR - worse than nothing for
            // money. Disable it and say why. (A trip WITH stages keeps it: the sheet's
            // own "couldn't determine the currency" disclaimer covers a vague title.)
            const noStages     = ( trip.stages || [] ).length === 0;
            const unknownPlace = ! detectCurrency( trip.destination ).matched;

            if( noStages && unknownPlace )
            {
                calcBtn.ariaDisabled = true;
                Ayni.setTip( calcBtn, T( 'trips.fxNoCountry' ) );
            }
            else
            {
                Ayni.setTip( calcBtn, T( 'trips.fxTitle' ) );
            }

            tools.appendChild( calcBtn );
        }

        // Share and export-PDF are NOT here: both sit on the trip's card in the
        // list (buildTripCard), where they act on a whole trip without opening it.

        // A trip another user shared with us can be read and mapped - never
        // changed. The server refuses every write on a shared/... path, so these
        // buttons simply are not built. (The read-only pill itself sits next to
        // the title, see above.)
        if( ! tripIsRO( trip ) )
        {
            const editBtn = iconBtn( 'btn', T( 'trips.editTrip' ), ICON_PENCIL, 17, openEditTrip );
            tools.appendChild( editBtn );

            const delBtn = iconBtn( 'btn danger', T( 'trips.deleteTrip' ), ICON_TRASH, 16 );
            // A whole trip asks first (Ayni.confirm); a stage or a document
            // goes at once, with an Undo instead.
            delBtn.addEventListener( 'click', async function()
            {
                if( await Ayni.confirm( { title: T( 'trips.deleteTrip' ), body: TF( 'trips.deleteTripBody', { name: trip.destination } ),
                                              confirm: Ayni.t( 'ui.delete' ), danger: true } ) )
                    deleteTrip();
            });
            tools.appendChild( delBtn );

            // The stages help: a shared trip has none of the buttons it explains.
            sys.appendChild( buildAsstBtn() );
            sys.appendChild( buildHelpBtn() );
        }

        actions.append( tools, sys, buildSyncIndicator() );
        header.appendChild( actions );
        Ayni.init( actions );                 // made after Ayni started: one Tab stop, the arrows move
    }

    // The field had the keys: it gets them back after the rebuild.
    if( searchHadFocus ) { tripSearchEls[ 0 ].firstChild.focus( { preventScroll: true } ); searchHadFocus = false; }

    // The "?" answers about the screen you are on (see TRIPS_INTRO).
    if( window.TRIPS_INTRO )
        Ayni.help( view === 'detail' ? TRIPS_INTRO.stages : TRIPS_INTRO.home );
}

// The Assistant's button, beside the "?": shown only for an account that
// has the Assistant (NayiveUI.assistantButton asks once per page).
function buildAsstBtn()
{
    return NayiveUI.assistantButton( 'trips' );
}

// The toolbar "?" - opens whichever card Ayni.help last picked.
function buildHelpBtn()
{
    const b = document.createElement( 'button' );
    b.className = 'btn';
    b.type = 'button';
    Ayni.setTip( b, Ayni.t( 'ayni.help' ) );
    b.setAttribute( 'aria-label', Ayni.t( 'ayni.help' ) );
    b.setAttribute( 'data-help-open', '' );
    b.appendChild( svgIcon( ICON_HELP, 18 ) );
    return b;
}

//------------------------------------------------------------------------//
// SEARCH - Ayni's folded search field, as in every app: the magnifier
// opens the field in the toolbar (a bar too narrow wraps below the title),
// its × (or Escape) empties and folds it. On the
// list it filters the trips (name, places, documents), in a trip its
// documents and stages. Built once: renderHeader puts the same box back.

let tripSearch     = null;      // the fold's handle
let tripSearchEls  = null;      // [ box, magnifier ]
let tripSearchView = null;      // the screen it was opened on: another one empties it
let tripQuery      = '';
let searchHadFocus = false;

function searchParts()
{
    if( tripSearchView !== view && tripSearch ) { tripSearch.close( true ); tripQuery = ''; }
    tripSearchView = view;
    if( tripSearchEls ) return tripSearchEls;

    const input = document.createElement( 'input' );
    input.type = 'search';
    input.className = 'input';
    input.autocomplete = 'off';
    input.setAttribute( 'enterkeyhint', 'search' );
    input.placeholder = Ayni.t( 'ui.search' );
    input.setAttribute( 'aria-label', Ayni.t( 'ui.search' ) );
    input.addEventListener( 'input', function() { tripQuery = input.value; applySearch(); } );
    const box = document.createElement( 'div' );
    box.className = 'input-group search-field fold';
    box.appendChild( input );

    const btn = document.createElement( 'button' );
    btn.className = 'btn';
    btn.type = 'button';
    btn.id = 'searchBtn';                 // the help dialog points at it
    btn.dataset.rank = 20;
    btn.setAttribute( 'data-search', '' );
    Ayni.setTip( btn, Ayni.t( 'ui.search' ) );
    btn.setAttribute( 'aria-label', btn.dataset.tip );
    btn.innerHTML = Ayni.icon( 'search' );

    tripSearchEls = [ box, btn ];
    tripSearch = Ayni.searchField( box, { toggle: btn } );
    return tripSearchEls;
}

// Accent- and case-blind.

// Hides what does not match, after every content render. A section label
// with nothing left under it goes too; a folded section opens while searching.
function applySearch()
{
    const content = document.getElementById( 'tripContent' );
    const q = Ayni.matcher( tripQuery );
    // A stage's own documents go with their stage.
    const items = content.querySelectorAll( view === 'list' ? '.trip-card' : '.stage-item, .file-row:not(.stage-item .file-row)' );
    let shown = 0;
    items.forEach( function( el )
    {
        const hit = ! q || q( el._find || el.textContent );
        el.hidden = ! hit;
        if( hit ) shown++;
    } );
    content.querySelectorAll( '.section-label' ).forEach( function( lab )
    {
        let any = false;
        for( let n = lab.nextElementSibling; n && ! n.classList.contains( 'section-label' ); n = n.nextElementSibling )
            if( ! n.hidden ) any = true;
        lab.hidden = ! any;
    } );
    content.querySelectorAll( '.detail-section' ).forEach( function( sec )
    {
        const body = sec.querySelector( '.section-body' );
        body.hidden = q ? false : sec.classList.contains( 'collapsed' );
    } );
    if( tripSearch ) tripSearch.count( q ? shown + ' / ' + items.length : '' );
}

//------------------------------------------------------------------------//
// RENDERING - CONTENT (list / detail)

function renderContent()
{
    // A stage drag is on: drawing now would take away the card that holds the
    // pointer, and leave its ghost frozen on screen. Every end of the drag
    // draws (drag.js), so nothing is missed (T4).
    if( stageDragCtx ) return;

    const content = document.getElementById( 'tripContent' );
    content.innerHTML = '';

    if( view === 'list' )
        content.appendChild( buildListView() );
    else
        content.appendChild( buildDetailView() );
    if( tripQuery ) applySearch();
}

function buildListView()
{
    const wrap  = document.createElement( 'div' );
    const today = Ayni.dates.today();

    const upcoming = trips.filter( function( t ) { return t.endDate >= today; } ).sort( function( a, b ) { return a.startDate.localeCompare( b.startDate, Ayni.i18n.lang() ); } );
    const past     = trips.filter( function( t ) { return t.endDate < today; } ).sort( function( a, b ) { return b.startDate.localeCompare( a.startDate, Ayni.i18n.lang() ); } );

    if( trips.length === 0 )
    {
        const note = document.createElement( 'div' );
        note.className = 'empty-list-note';
        note.textContent = T( 'trips.noTrips' );
        wrap.appendChild( note );
        return wrap;
    }

    if( upcoming.length )
    {
        wrap.appendChild( sectionLabel( T( 'trips.upcoming' ), false ) );
        upcoming.forEach( function( t ) { wrap.appendChild( buildTripCard( t, false ) ); } );
    }

    if( past.length )
    {
        wrap.appendChild( sectionLabel( T( 'trips.past' ), true ) );
        past.forEach( function( t ) { wrap.appendChild( buildTripCard( t, true ) ); } );
    }

    return wrap;
}

function sectionLabel( sText, bSpaced )
{
    const el = document.createElement( 'div' );
    el.className = 'section-label' + (bSpaced ? ' spaced' : '');
    el.textContent = sText;
    return el;
}

// Whole days from today (local) until `isoDate`. 0 = today, negative = in the past.
function daysUntil( isoDate )
{
    if( ! isoDate ) return null;
    const ms = new Date( isoDate + 'T00:00:00' ) - new Date( Ayni.dates.today() + 'T00:00:00' );
    return isNaN( ms ) ? null : Math.round( ms / 86400000 );
}

// The right-aligned countdown pill for an upcoming trip: "Faltan N días" until it
// starts, "Empieza hoy", or "En curso" once the start date has passed. Past trips
// (their end date is gone) get nothing.
function tripCountdownPill( t, bPast )
{
    if( bPast ) return null;

    const d = daysUntil( t.startDate );
    if( d == null ) return null;

    const txt = d <  0 ? T( 'trips.ongoing' )
              : d === 0 ? T( 'trips.startsToday' )
              : d === 1 ? T( 'trips.oneDayLeft' )
              :           TF( 'trips.nDaysLeft', { n: d } );

    const p = pill( txt );
    p.classList.add( 'meta-pill-right' );
    return p;
}

function buildTripCard( t, bPast )
{
    const totalDocs = t.documents.length + t.stages.reduce( function( a, st ) { return a + st.documents.length; }, 0 );
    const nStages   = t.stages.length;

    const card = document.createElement( 'div' );
    card.className = 'trip-card' + (bPast ? ' past' : '');
    // The card opens the trip - its own action buttons must not (same guard the
    // stage cards use).
    card.addEventListener( 'click', function( e )
    {
        if( e.target.closest( 'button' ) ) return;
        goToDetail( t.id );
    });

    const top = document.createElement( 'div' );
    top.className = 'trip-card-top';

    const avatar = document.createElement( 'div' );
    avatar.className = 'trip-avatar';
    avatar.appendChild( svgIcon( ICON_TRIP, 24 ) );
    top.appendChild( avatar );

    const info = document.createElement( 'div' );
    info.className = 'trip-info';
    const name = document.createElement( 'div' );
    name.className = 'trip-name';
    name.textContent = t.destination;
    const dates = document.createElement( 'div' );
    dates.className = 'trip-dates';
    dates.textContent = fmtRange( t.startDate, t.endDate );
    info.appendChild( name );
    info.appendChild( dates );
    top.appendChild( info );

    // The card's toolbar: this trip's own actions. No "open" button - the card
    // body itself opens the trip (see the click handler above).
    const actions = document.createElement( 'div' );
    actions.className = 'trip-card-actions';

    // trip-pdf-btn / trip-share-btn: the help dialog points at them.
    const pdfBtn = iconBtn( 'btn sm trip-pdf-btn', T( 'trips.exportPdf' ), ICON_EXPORT, 17, function( e ) { exportTripPdf( t, e.currentTarget ); } );
    actions.appendChild( pdfBtn );

    // A trip somebody shared with us is not ours to pass on - the server refuses
    // every write on a shared/... path. Printing it is fine, so only Share goes.
    if( ! tripIsRO( t ) )
    {
        const shareBtn = iconBtn( 'btn sm trip-share-btn', T( 'trips.shareTrip' ), ICON_SHARE, 17 );
        shareBtn.addEventListener( 'click', function()
        {
            NayiveUI.shareSheet( { path: tripBase( t ), app: 'trips',
                                   title: t.destination || T( 'trips.trip' ) } );
        });
        actions.appendChild( shareBtn );
    }

    top.appendChild( actions );
    card.appendChild( top );

    const meta = document.createElement( 'div' );
    meta.className = 'trip-card-meta';
    meta.appendChild( pill( nStages   === 0 ? T( 'trips.noStages' )
                          : nStages   === 1 ? T( 'trips.oneStage' ) : TF( 'trips.nStages', { n: nStages } ) ) );
    meta.appendChild( pill( totalDocs === 0 ? T( 'trips.noDocsShort' )
                          : totalDocs === 1 ? T( 'trips.oneDoc' )   : TF( 'trips.nDocs',   { n: totalDocs } ) ) );

    const countdown = tripCountdownPill( t, bPast );
    if( countdown ) meta.appendChild( countdown );

    card.appendChild( meta );

    // What the search looks in (applySearch): more than the card shows.
    card._find = [ t.destination ].concat( t.stages.map( function( st ) { return st.location; } ),
                                           t.documents.map( function( d ) { return d.name; } ),
                                           ...t.stages.map( function( st ) { return ( st.documents || [] ).map( function( d ) { return d.name; } ); } ) ).join( ' ' );

    return card;
}

function pill( sText )
{
    const el = document.createElement( 'span' );
    el.className = 'meta-pill';
    el.textContent = sText;
    return el;
}

function buildDetailView()
{
    const trip = findTrip( selectedTripId );
    const wrap = document.createElement( 'div' );

    if( ! trip )
        return wrap;

    const tz     = viewerTz();
    const hereId = hereStageId( trip );

    // A shared trip lends its photo folder too (see sharedRef), so the row
    // is shown there as well - just without the pick / clear buttons.
    if( ! tripIsRO( trip ) || (trip.photosDir || '').trim() )
        wrap.appendChild( buildPhotosRow( trip ) );

    const uploadWarn = buildUploadWarn( trip );
    if( uploadWarn ) wrap.appendChild( uploadWarn );

    // "Documentos  (i) [+]" - the "+" opens the trip sheet on a fresh, blank
    // document row; the info dot is the one that used to sit in that sheet.
    const ro       = tripIsRO( trip );
    const docsCtls = ro ? [] : [ docsLabelInfoDot(),
                                 headingBtn( T( 'trips.addDoc' ), ICON_PLUS, addTripDocFromDetail ) ];

    const docsSec = collapsibleSection( T( 'trips.documents' ), true, 'docs', docsCtls );
    if( trip.documents.length )
        docsSec.body.appendChild( buildFileList( trip, trip.documents, deleteTripDoc ) );
    else
        docsSec.body.appendChild( emptyNote( T( 'trips.noDocsYet' ) ) );
    wrap.appendChild( docsSec.el );

    const itinSec = collapsibleSection( T( 'trips.itinerary' ), false, 'itin',
                                        ro ? [] : [ headingBtn( T( 'trips.addStage' ), ICON_PLUS, openAddStage ) ] );
    if( trip.stages.length )
    {
        const timeline = document.createElement( 'div' );
        timeline.className = 'timeline';
        trip.stages.forEach( function( st, i ) { timeline.appendChild( buildStageItem( trip, st, tz, i === trip.stages.length - 1, hereId ) ); } );
        itinSec.body.appendChild( timeline );
    }
    else
    {
        itinSec.body.appendChild( emptyNote( T( 'trips.noStagesOneLeg' ) ) );
    }

    wrap.appendChild( itinSec.el );

    // Expenses (expenses.js): the owner's only - a trip shared with us shows none
    if( ! ro ) wrap.appendChild( buildExpensesSection( trip ) );

    return wrap;
}

// The "Fotos" row: the "Fotos" label (styled like the Documentos / Itinerario
// headings, just inline - no row to spare) and its buttons: the folder opens
// the trip's photo folder in Photos (new tab; its path is the tooltip), the
// pencil picks another one, the x forgets it. trip.photosDir is a pointer into
// the user's files/ tree: nothing reads the pictures here.
function photoDirDisplay( sPath )
{
    const parts = String( sPath || '' ).replace( /^\/+/, '' ).replace( /^files\//, '' ).split( '/' ).filter( Boolean );
    if( parts.length <= 2 ) return parts.join( '/' );
    return '…/' + parts.slice( -2 ).join( '/' );
}

function buildPhotosRow( trip )
{
    const ro  = tripIsRO( trip );
    const row = document.createElement( 'div' );
    row.className = 'photos-row';

    const label = document.createElement( 'span' );
    label.className = 'photos-label';
    label.textContent = T( 'trips.photos' );
    row.appendChild( label );

    const dir = (trip.photosDir || '').trim();

    if( dir )
    {
        // On a shared trip that is the "shared/<slug>/~/..." path the share
        // lends us (read-only); on our own, the folder itself.
        const openBtn = iconBtn( 'btn', ( ro ? photoDirDisplay( dir ) : dir ) + '\n' + T( 'trips.openInPhotos' ), ICON_FOLDER, 15 );
        openBtn.setAttribute( 'aria-label', T( 'trips.openPhotoFolder' ) );
        openBtn.addEventListener( 'click', function()
        {
            window.open( '../photos/index.html?dir=' +
                         encodeURIComponent( sharedRef( tripBase( trip ), dir ) ),
                         '_blank', 'noopener' );
        });
        row.appendChild( openBtn );
    }
    else
    {
        const none = document.createElement( 'span' );
        none.className = 'photos-path empty';
        none.textContent = T( 'trips.noFolder' );
        row.appendChild( none );
    }

    // Someone else's trip: look at the folder, never repoint it.
    if( ro ) return row;

    const btn = iconBtn( 'btn', T( 'trips.pickPhotoFolder' ), ICON_PENCIL, 15 );
    btn.setAttribute( 'aria-label', T( 'trips.pickPhotoFolder' ) );
    btn.addEventListener( 'click', function() { pickTripPhotoFolder( trip ); } );
    row.appendChild( btn );

    if( dir )
    {
        const clearBtn = iconBtn( 'btn', T( 'trips.clearPhotoFolder' ), ICON_X, 15 );
        clearBtn.addEventListener( 'click', function()
        {
            const tripId = selectedTripId;
            const old    = trip.photosDir;
            mutateTrip( tripId, function( t ) { const u = { ...t }; delete u.photosDir; return u; } );
            Ayni.toast( 'ok', T( 'ui.toast.removed' ), { undo: function()
            {
                mutateTrip( tripId, function( t ) { return { ...t, photosDir: old }; } );
            } } );
        });
        row.appendChild( clearBtn );
    }

    return row;
}

// The folder Photos keeps its albums in (data/photos/config.json), or null.
async function photosLibraryDir()
{
    try
    {
        const cfg = await AyniNet.readJson( 'data/photos/config.json' );
        const f   = cfg && typeof cfg.folder === 'string' ? cfg.folder.replace( /\/+$/, '' ) : '';
        return f || null;
    }
    catch( e ) { return null; }
}

// The pencil: the same folder picker Photos / Music / Movies use
// (NayiveUI.pickFolder). A folder outside the Photos folder is not shown in
// Photos' albums, so it says so and offers <Photos folder>/<Trips>/<trip>
// instead (made if missing), or keeps the pick.
async function pickTripPhotoFolder( trip )
{
    const tripId = trip.id;
    let   sPath  = await NayiveUI.pickFolder( { title: T( 'trips.pickPhotoFolderNote' ) } );
    if( ! sPath ) return;

    const lib = await photosLibraryDir();
    if( lib && sPath !== lib && sPath.indexOf( lib + '/' ) !== 0 )
    {
        const sub  = T( 'trips.tripsFolder' );
        const name = trip.dirName || trip.destination || 'trip';
        const want = lib + '/' + sub + '/' + name;
        const pick = await Ayni.confirm( {
            title:     T( 'trips.outsidePhotosTitle' ),
            body:      TF( 'trips.outsidePhotosBody', { lib: photoDirDisplay( lib ), want: photoDirDisplay( want ) } ),
            confirm:   T( 'trips.outsidePhotosUse' ),
            other:     T( 'trips.outsidePhotosKeep' ),
            otherIcon: 'folder' } );
        if( pick !== true && pick !== 'other' ) return;
        if( pick === true )
        {
            try
            {
                if( ! ( await AyniNet.namesIn( lib ) ).has( sub ) ) await AyniNet.makeDir( lib, sub );
                if( ! ( await AyniNet.namesIn( lib + '/' + sub ) ).has( name ) ) await AyniNet.makeDir( lib + '/' + sub, name );
            }
            catch( e ) { Ayni.toast( 'err', T( 'ui.saveFailed' ) ); return; }
            sPath = want;
        }
    }
    mutateTrip( tripId, function( t ) { return { ...t, photosDir: sPath }; } );
}

// Shown on an own trip that starts within two weeks or is under way, when no
// phone of the account uploads its new photos (My account › Phones, the
// Nayive app's "Upload new photos and videos"). The x hides it for that trip.
const UPLOAD_WARN_KEY = 'trips-upload-warn-off';

function uploadWarnOff()
{
    try { return JSON.parse( localStorage.getItem( UPLOAD_WARN_KEY ) || '{}' ); }
    catch( e ) { return {}; }
}

let phonesUpload = null;       // promise: true when some phone uploads photos (one GET per page)

function buildUploadWarn( trip )
{
    if( tripIsRO( trip ) || uploadWarnOff()[ trip.dirName || trip.id ] ) return null;
    const start = daysUntil( trip.startDate ), end = daysUntil( trip.endDate || trip.startDate );
    if( start == null || start > 14 || ( end != null && end < 0 ) ) return null;

    const box = document.createElement( 'div' );
    box.className = 'warn-box upload-warn';
    box.hidden = true;

    const text = document.createElement( 'span' );
    text.textContent = TF( 'trips.uploadOffWarn', { sw: T( 'dev.media' ), account: T( 'ui.account' ), phones: T( 'dev.title' ) } );
    box.appendChild( text );

    const x = iconBtn( 'btn sm', T( 'ui.close' ), ICON_X, 14, function()
    {
        const off = uploadWarnOff();
        off[ trip.dirName || trip.id ] = true;
        try { localStorage.setItem( UPLOAD_WARN_KEY, JSON.stringify( off ) ); } catch( e ) {}
        box.remove();
    });
    x.setAttribute( 'aria-label', T( 'ui.close' ) );
    box.appendChild( x );

    if( ! phonesUpload )
        phonesUpload = fetch( window.location.origin + '/api/device' )
            .then( function( r ) { if( ! r.ok ) throw new Error( 'HTTP ' + r.status ); return r.json(); } )
            .then( function( j ) { return ( j.devices || [] ).some( function( d ) { return d.media; } ); } );
    phonesUpload.then( function( on ) { box.hidden = on; }, function() { phonesUpload = null; } );
    return box;
}

const collapsedSections = (function()
{
    try { return JSON.parse( localStorage.getItem( 'trip-collapsed' ) || '{}' ); }
    catch( e ) { return {}; }
})();

function saveCollapsedSections()
{
    try { localStorage.setItem( 'trip-collapsed', JSON.stringify( collapsedSections ) ); }
    catch( e ) {}
}

// Unfold a section (e.g. "Documentos" after a document was added, so the user
// sees it there). Call before the redraw.
function expandSection( sKey )
{
    if( ! collapsedSections[ sKey ] ) return;
    collapsedSections[ sKey ] = false;
    saveCollapsedSections();
}

// A "Documentos" / "Itinerario" block: a heading that folds the body away, and -
// like the "Fotos" row above them - room for one or two controls after the label.
// `aControls` are appended NEXT TO the heading, not inside it: the heading is
// itself a <button> and a button may not contain another one.
function collapsibleSection( sText, bFirst, sKey, aControls )
{
    const el = document.createElement( 'div' );
    el.className = 'detail-section';

    const row = document.createElement( 'div' );
    row.className = 'detail-heading-row' + (bFirst ? ' first' : '');

    const head = document.createElement( 'button' );
    head.type = 'button';
    head.className = 'detail-heading collapsible';
    head.appendChild( svgIcon( ICON_CHEVRON_DOWN, 16, 'sec-chevron' ) );
    head.appendChild( document.createTextNode( sText ) );
    row.appendChild( head );

    ( aControls || [] ).forEach( function( c ) { if( c ) row.appendChild( c ); } );

    const body = document.createElement( 'div' );
    body.className = 'section-body';

    let bCollapsed = !! collapsedSections[ sKey ];

    function apply()
    {
        el.classList.toggle( 'collapsed', bCollapsed );
        body.hidden = bCollapsed;
        head.setAttribute( 'aria-expanded', String( ! bCollapsed ) );
    }

    head.addEventListener( 'click', function()
    {
        bCollapsed = ! bCollapsed;
        collapsedSections[ sKey ] = bCollapsed;
        saveCollapsedSections();
        apply();
    });

    apply();
    el.appendChild( row );
    el.appendChild( body );
    return { el: el, body: body };
}

// A plain icon button: <button class="sClass" data-tip="sTitle"> (no title when
// sTitle is null) with the icon drawn at nSize px, fnClick on click if given.
function iconBtn( sClass, sTitle, sIcon, nSize, fnClick )
{
    const b = document.createElement( 'button' );
    b.className = sClass;
    if( sTitle !== null ) Ayni.setTip( b, sTitle );
    b.appendChild( svgIcon( sIcon, nSize ) );
    if( fnClick ) b.addEventListener( 'click', fnClick );
    return b;
}

// A heading control, styled like the folder button on the "Fotos" row.
function headingBtn( sTitle, sIcon, fnClick )
{
    const b = document.createElement( 'button' );
    b.type = 'button';
    b.className = 'btn';
    Ayni.setTip( b, sTitle );
    b.setAttribute( 'aria-label', sTitle );
    b.appendChild( svgIcon( sIcon, 15 ) );
    b.addEventListener( 'click', fnClick );
    return b;
}

function emptyNote( sText )
{
    const el = document.createElement( 'div' );
    el.className = 'empty-note';
    el.textContent = sText;
    return el;
}

// `fnDelete( doc )`, when given (and the trip is ours), adds a trash button at the
// right end of every row.
function buildFileList( trip, docs, fnDelete )
{
    const list = document.createElement( 'div' );
    list.className = 'file-list';
    const canDelete = !! fnDelete && ! tripIsRO( trip );

    docs.forEach( function( d )
    {
        const has = docHasFile( d );
        const row = document.createElement( has && ! canDelete ? 'a' : 'div' );
        row.className = 'file-row';

        // With a delete button the link is an inner element, so the button is not inside it.
        const link = canDelete ? document.createElement( has ? 'a' : 'span' ) : row;
        if( canDelete )
        {
            link.className = 'file-open';
            row.appendChild( link );
        }

        if( has )
        {
            link.href = docHref( trip, d );
            link.target = '_blank';
            link.rel = 'noopener';
        }

        const iconWrap = document.createElement( 'span' );
        iconWrap.className = 'file-icon';
        iconWrap.appendChild( svgIcon( docIsLink( d ) ? ICON_LINK : DOC_ICONS[ docTypeBucket( d.type ) ], 16 ) );
        link.appendChild( iconWrap );

        // One line: the file itself (with its extension), or "no attachment".
        const name = document.createElement( 'span' );
        name.className = 'file-name';
        name.textContent = ! has          ? T( 'trips.noAttachment' )
                         : docIsLink( d ) ? d.path
                         : ( d.file || docPath( tripBase( trip ), d ) );
        if( docIsLink( d ) )
            link.title = tripIsRO( trip )
                       ? TF( 'trips.linkedFromOwner', { who: sharedBy( trip ) || T( 'trips.whoShares' ) } )
                       : T( 'trips.linkedFromFiles' );
        link.appendChild( name );

        if( canDelete )
        {
            const delBtn = iconBtn( 'btn sm danger file-del', T( 'trips.deleteDoc' ), ICON_TRASH, 15 );
            // No question: it goes at once, with an Undo (deleteDocWithUndo).
            delBtn.addEventListener( 'click', function() { fnDelete( d ); } );
            row.appendChild( delBtn );
        }

        list.appendChild( row );
    });

    return list;
}

function docTypeBucket( sType )
{
    if( sType === 'passport' ) return 'passport';
    if( sType === 'visa' )     return 'visa';
    if( sType === 'ticket' || sType === 'hotel' ) return 'booking';
    return 'other';
}

function buildStageItem( trip, st, sViewerTz, bIsLast, hereId )
{
    const isHere  = hereId != null && st.id === hereId;
    const enabled = stageEnabled( st );

    const item = document.createElement( 'div' );
    item.className = 'stage-item' + (enabled ? '' : ' disabled');
    item.dataset.stageId = st.id;

    const node = document.createElement( 'div' );
    node.className = 'stage-node' + (isHere ? ' here' : '');
    // The node icon is this stage's onward transport (matches the map leg leaving it);
    // the final stage has no onward journey, so it shows a location pin instead.
    node.appendChild( svgIcon( bIsLast ? ICON_PIN : ( ownKey( TRANSPORT_ICONS, st.transport ) || TRANSPORT_ICONS.other ), 17 ) );
    // The node is a second drag handle (same as the grip below).
    if( ! tripIsRO( trip ) )
    {
        node.classList.add( 'drag' );
        node.title = T( 'trips.dragToReorder' );
        node.addEventListener( 'pointerdown', function( e ) { onStageDragStart( e, st.id ); } );
    }
    item.appendChild( node );

    const card = document.createElement( 'div' );
    card.className = 'stage-card' + (isHere ? ' here' : '') + (enabled ? '' : ' disabled');

    const top = document.createElement( 'div' );
    top.className = 'stage-top';

    // Drag handle - grab it to reorder the stage within the itinerary. Shown on
    // every card, including a disabled (collapsed) one, so any stage can be moved.
    if( ! tripIsRO( trip ) )
    {
        const grip = document.createElement( 'span' );
        grip.className = 'stage-drag';
        grip.title = T( 'trips.dragToReorder' );
        grip.innerHTML = GRIP_SVG;
        grip.addEventListener( 'pointerdown', function( e ) { onStageDragStart( e, st.id ); } );
        top.appendChild( grip );
    }

    const loc = document.createElement( 'span' );
    loc.className = 'stage-loc' + (enabled ? '' : ' disabled');
    loc.textContent = st.location;
    top.appendChild( loc );

    // Only show the destination clock when its wall time differs from the viewer's
    // own local time (same offset -> no point repeating what the device clock says).
    const stageTime = st.tz ? localTimeIn( st.tz ) : '';
    if( enabled && stageTime && stageTime !== localTimeIn( sViewerTz ) )
    {
        const clock = document.createElement( 'span' );
        clock.className = 'stage-clock';
        clock.title = T( 'trips.localTimeNow' );
        clock.appendChild( svgIcon( ICON_CLOCK, 12 ) );
        clock.appendChild( document.createTextNode( ' ' + stageTime ) );
        top.appendChild( clock );
    }

    if( isHere && enabled )
    {
        const badge = document.createElement( 'span' );
        badge.className = 'here-badge';
        badge.appendChild( svgIcon( ICON_PIN, 11 ) );
        badge.appendChild( document.createTextNode( ' ' + T( 'trips.youAreHere' ) ) );
        top.appendChild( badge );
    }

    const actions = document.createElement( 'div' );
    actions.className = 'stage-actions';

    const editBtn = iconBtn( 'btn', T( 'trips.editStage' ), ICON_PENCIL, 15, function() { openEditStage( st.id ); } );

    const delBtn = iconBtn( 'btn danger', T( 'trips.deleteStage' ), ICON_TRASH, 15 );
    // No question: it goes at once, with an Undo (see deleteStage).
    delBtn.addEventListener( 'click', function() { deleteStage( st.id ); } );

    // The eye toggles this stage enabled/disabled - same control as a password field.
    const eyeBtn = iconBtn( 'btn', enabled ? T( 'trips.disableStage' ) : T( 'trips.enableStage' ), enabled ? ICON_EYE : ICON_EYE_OFF, 15, function() { toggleStage( st.id ); } );

    // "Que hay aqui": the chooser, then the device's own browser (discover.js).
    // Deliberately outside the read-only gate below - looking a city up changes
    // nothing, so a trip somebody shared with us gets it too.
    const discBtn = iconBtn( 'btn', T( 'trips.disc.btn' ), ICON_COMPASS, 15, function() { openDiscover( st ); } );

    if( enabled && ( st.location || '' ).trim() )
        actions.appendChild( discBtn );

    // Edit + delete + eye all live in the top row (reordering is the drag handle
    // before the title). A disabled stage collapses to just grip + title + eye.
    if( ! tripIsRO( trip ) )
    {
        if( enabled )
        {
            actions.appendChild( editBtn );
            actions.appendChild( delBtn );
        }
        actions.appendChild( eyeBtn );
    }
    top.appendChild( actions );

    card.appendChild( top );

    // Clicking anywhere on the card (except a link, a button or the drag handle)
    // opens the stage editor. Press-and-drag on the card body reorders instead
    // (onStageCardPointerDown) - and leaves a fresh stageDragEndedAt so the
    // click the browser fires after a drop doesn't also open the editor.
    // Not on a trip shared with us: it is read-only, the reorder would not be saved (T11).
    if( ! tripIsRO( trip ) )
        card.addEventListener( 'pointerdown', function( e ) { onStageCardPointerDown( e, st.id, card ); } );

    // Pointing at a card draws the leg it departs on as a solid line, so you can see on
    // the map which hop of the trip the card is. Mouse only - a touch screen has no
    // hover, and below 920px there is no map beside the list anyway (it opens in a sheet).
    card.addEventListener( 'mouseenter', function()
    {
        if( hoveredStageId && hoveredStageId !== st.id ) setLegActive( hoveredStageId, false );

        hoveredStageId = st.id;
        setLegActive( st.id, true );
    });
    card.addEventListener( 'mouseleave', function()
    {
        if( hoveredStageId === st.id ) hoveredStageId = null;
        setLegActive( st.id, false );
    });
    card.addEventListener( 'click', function( e )
    {
        if( tripIsRO( trip ) ) return;                      // someone else's trip: look, don't touch
        if( e.target.closest( 'a, button, .stage-drag' ) ) return;
        if( Date.now() - stageDragEndedAt < 350 ) return;   // just finished a reorder drag, not a click
        openEditStage( st.id );
    });

    // A disabled stage shows nothing but grip + title + eye - no dates, weather,
    // notes or documents.
    if( ! enabled )
    {
        item.appendChild( card );
        return item;
    }

    const dtRow = document.createElement( 'div' );
    dtRow.className = 'stage-row stage-daterow';
    dtRow.appendChild( svgIcon( ICON_CALENDAR, 14 ) );
    const dtText = document.createElement( 'span' );
    const startTxt = st.startDate + ( st.startTime ? ' ' + st.startTime : '' );
    const endTxt   = st.endDate   + ( st.endTime   ? ' ' + st.endTime   : '' );
    dtText.textContent = fmtRange( startTxt, endTxt );   // one date-range format in the app
    dtRow.appendChild( dtText );

    const dtRight = document.createElement( 'div' );
    dtRight.className = 'stage-daterow-right';

    // The (optional) per-stage converter, then the weather.
    if( currencyPlacement( trip ) === 'stage' )
    {
        const cur     = stageCurrency( st );
        const stCalc  = iconBtn( 'btn', TF( 'trips.fxTitleCode', { code: cur.code } ), ICON_CALCULATOR, 15, function() { openCurrency( cur.code, cur.matched, st.location ); } );
        dtRight.appendChild( stCalc );
    }

    // Weather forecast for the stage's start date - min temp, glyph, max temp.
    const wx = document.createElement( 'div' );
    wx.className = 'stage-weather';
    dtRight.appendChild( wx );
    fillStageWeather( wx, st );

    dtRow.appendChild( dtRight );
    card.appendChild( dtRow );

    const notesTxt = stageNotesText( st );
    if( notesTxt )
    {
        const notes = document.createElement( 'div' );
        notes.className = 'stage-notes';
        fillLinkedText( notes, notesTxt );
        card.appendChild( notes );
    }

    if( st.documents.length )
    {
        const docsWrap = document.createElement( 'div' );
        docsWrap.className = 'stage-docs';
        docsWrap.appendChild( buildFileList( trip, st.documents, function( d ) { deleteStageDoc( st.id, d ); } ) );
        card.appendChild( docsWrap );
    }

    item.appendChild( card );
    return item;
}
