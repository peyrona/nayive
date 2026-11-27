// ds-sheet-merge.mjs - a merge (or a re-read) lands while an edit sheet is
// open: ✓ writes only what the sheet changed, so the other device's change
// stays. The real apps in Chromium; a second "device" over plain HTTP.
// (Trips has the same case in ds-listapps-trips.mjs, H6 and C11-02.)
//
// C9-01 (audit 2026-11-27): Calendar, Habits and Tasks wrote every field the
//     sheet showed - the title or the time the phone had just changed went back.
// C9-04: a Habits sheet opened while a re-read was out worked on a loose copy:
//     Archive was lost, Save dropped the ticks the re-read brought.
// C10-08: the Split people sheet wrote its copy of the members: a person the
//     phone added (with an expense) was dropped.
import { server, browser, ok, section, done, onDisk, disk, sleep } from "./lib.mjs";

const s = await server();
const c = await browser( s );
const phone = await s.client();
await c.evaluate( "[ 'calendar', 'habits', 'tasks', 'split' ].forEach( a => localStorage.setItem( 'balata-intro-dismiss:' + a, '1' ) ); true" );

const seed = async ( rel, body ) => { const r = await phone.put( rel, body ); if( r.status !== 200 ) throw new Error( "seed " + rel + ": " + r.status ); };
const json = rel => { try { return JSON.parse( onDisk( s, rel ) ); } catch { return null; } };
// The phone edits the file on top of what the server has (a conditional PUT).
async function phoneEdit( rel, fn )
{
    const r = await phone.get( rel );
    return ( await phone.put( rel, fn( r.text ), { "If-Unmodified-Since": r.headers.get( "last-modified" ) } ) ).status;
}
async function reopen( p )
{
    await c.send( "Page.navigate", { url: "about:blank" } );
    await c.until( "location.href === 'about:blank'" );
    return c.open( p );
}
const net = async off => { await c.send( "Network.emulateNetworkConditions", { offline: off, latency: 0, downloadThroughput: -1, uploadThroughput: -1 } );
                           await c.until( off ? "! navigator.onLine" : "navigator.onLine" ); };
const fill = ( sel, v ) => c.evaluate( `( () => { const e = document.querySelector( ${JSON.stringify( sel )} ); e.value = ${JSON.stringify( v )};
    e.dispatchEvent( new Event( 'input', { bubbles: true } ) ); e.dispatchEvent( new Event( 'change', { bubbles: true } ) ); return true; } )()` );
const click  = sel => c.evaluate( `( () => { const e = document.querySelector( ${JSON.stringify( sel )} ); if( ! e ) return false; e.click(); return true; } )()` );
const isOpen = id => c.until( `document.getElementById( ${JSON.stringify( id )} ).open` );
const shut   = id => c.until( `! document.getElementById( ${JSON.stringify( id )} ).open` );

//------------------------------------------------------------------------//
section( "C9-01 · CALENDAR: THE PHONE RENAMES AND MOVES AN EVENT UNDER ITS OPEN SHEET" );
{
    const F  = "data/calendar.ics";
    const ev = ( uid, title, h, note ) => [ "BEGIN:VEVENT", "UID:" + uid, "DTSTAMP:20261101T000000Z",
        "DTSTART;TZID=Europe/Madrid:20261203T" + h + "0000", "DTEND;TZID=Europe/Madrid:20261203T" + h + "3000",
        "SUMMARY:" + title, "DESCRIPTION:" + note, "END:VEVENT" ];
    const ics = ( ...evs ) => [ "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//ds//EN", ...evs.flat(), "END:VCALENDAR", "" ].join( "\r\n" );
    const evSel = t => `[ ...document.querySelectorAll( '.fc-event' ) ].find( e => e.textContent.includes( ${JSON.stringify( t )} ) )`;

    await seed( F, ics( ev( "ev-a@ds", "Old title", "09", "a note" ), ev( "ev-b@ds", "Other", "15", "b note" ) ) );
    await reopen( "/nayive/calendar/?date=2026-12-03" );
    ok( await c.until( evSel( "Old title" ) + " && " + evSel( "Other" ), 20000 ), "both events are on the day" );

    // This device, offline: a change waits in the outbox; then the event's sheet is opened.
    await net( true );
    await c.evaluate( evSel( "Other" ) + ".click(), true" );
    await isOpen( "sheetBackdrop" );
    await fill( "#fNotes", "b note from pc" );
    await click( "#saveBtn" );
    ok( await shut( "sheetBackdrop" ), "offline, another event is saved (it waits)" );
    await c.evaluate( evSel( "Old title" ) + ".click(), true" );
    ok( await isOpen( "sheetBackdrop" ), "the event's sheet is open" );

    ok( 200 === await phoneEdit( F, t => t.replace( "SUMMARY:Old title", "SUMMARY:Phone title" )
                                         .replace( "20261203T090000", "20261203T110000" ).replace( "20261203T093000", "20261203T113000" ) ),
        "the phone renames it and moves it to 11:00" );
    // Back online: the waiting save meets the phone's (412 -> merge) under the open sheet.
    await net( false );
    ok( await disk( () => { const t = onDisk( s, F ); return t.includes( "b note from pc" ) && t.includes( "SUMMARY:Phone title" ); } ), "the merge landed" );
    await sleep( 1000 );

    await fill( "#fNotes", "a note from pc" );   // the one field touched in the sheet
    await click( "#saveBtn" );
    ok( await disk( () => onDisk( s, F ).includes( "a note from pc" ) ), "✓: the note typed in the sheet is saved" );
    const t = onDisk( s, F );
    ok( t.includes( "SUMMARY:Phone title" ) && ! t.includes( "Old title" ), "...the phone's new title is kept", t );
    ok( /DTSTART;TZID=Europe\/Madrid:20261203T110000/.test( t ), "...and its new time (11:00)", t.match( /DTSTART[^\r\n]*/g ) );
    ok( t.includes( "b note from pc" ), "...and the change that waited offline" );

    // Without a merge, a touched field is still written (the "when" block too).
    await seed( F, ics( ev( "ev-c@ds", "Plain", "09", "c note" ) ) );
    await reopen( "/nayive/calendar/?date=2026-12-03" );
    ok( await c.until( evSel( "Plain" ), 20000 ), "a calendar with one event" );
    await c.evaluate( evSel( "Plain" ) + ".click(), true" );
    ok( await isOpen( "sheetBackdrop" ), "its sheet opens" );
    await fill( "#fTitle", "Typed title" );
    await fill( "#fStartTime", "12:00" );
    await c.evaluate( "document.getElementById( 'fStartTime' ).dispatchEvent( new Event( 'blur' ) ), true" );
    await fill( "#fEndTime", "12:45" );   // a start alone, set from here, fails "ends before it starts"
    await click( "#saveBtn" );
    ok( await disk( () => onDisk( s, F ).includes( "SUMMARY:Typed title" ) ), "a typed title is saved" );
    ok( /DTSTART;TZID=Europe\/Madrid:20261203T120000/.test( onDisk( s, F ) ), "...and a typed start time", onDisk( s, F ).match( /DTSTART[^\r\n]*/g ) );
}

//------------------------------------------------------------------------//
const HF = "data/habits/habits.json";
const habit = ( id, name ) => ( { id, name, icon: "star", color: 0, days: [], target: null, created: "2026-09-01", archived: null, paused: [], done: [], counts: {} } );
const rowMain = name => `[ ...document.querySelectorAll( '.habit-row .row-main' ) ].find( e => e.querySelector( '.row-title' ).textContent === ${JSON.stringify( name )} )`;
// From here on a GET of the habits file is held until window.release() (a slow network).
const HOLD = `( () => { const f0 = window.fetch; window.hang = false; window.hung = 0; window.held = [];
    window.fetch = function ( u, o ) { if( window.hang && String( u ).includes( 'habits.json' ) && ( ! o || ! o.method || o.method === 'GET' ) )
        { window.hung++; const self = this, args = arguments; return new Promise( ( res, rej ) => window.held.push( () => f0.apply( self, args ).then( res, rej ) ) ); }
        return f0.apply( this, arguments ); };
    window.release = () => { window.hang = false; const h = window.held; window.held = []; h.forEach( f => f() ); }; } )(), true`;

section( "C9-01 · HABITS: THE PHONE RENAMES A HABIT AND TICKS IT UNDER ITS OPEN SHEET" );
{
    await seed( HF, JSON.stringify( [ habit( "h_a", "Run" ), habit( "h_b", "Read" ) ], null, 2 ) );
    await reopen( "/nayive/habits/" );
    ok( await c.until( rowMain( "Run" ) + " && " + rowMain( "Read" ), 20000 ), "Habits is up" );

    await net( true );
    await c.evaluate( rowMain( "Read" ) + ".closest( '.habit-row' ).querySelector( '.check-btn' ).click(), true" );   // a tick waits
    await c.evaluate( rowMain( "Run" ) + ".click(), true" );
    ok( await isOpen( "habitSheetBackdrop" ), "the Run sheet is open, a tick waiting offline" );
    ok( 200 === await phoneEdit( HF, t => { const v = JSON.parse( t ); v[ 0 ].name = "Run (phone)"; v[ 0 ].done = [ "2026-11-20" ]; return JSON.stringify( v, null, 2 ); } ),
        "the phone renames Run and ticks a day" );
    await net( false );
    ok( await disk( () => { const v = json( HF ); return v[ 0 ].name === "Run (phone)" && v[ 1 ].done.length === 1; } ), "the merge landed" );
    await sleep( 800 );

    await click( ".swatch[data-c='3']" );   // the one thing changed in the sheet: its colour
    await click( "#saveBtn" );
    ok( await disk( () => json( HF )[ 0 ].color === 3 ), "Save: the colour picked in the sheet is saved" );
    const v = json( HF );
    ok( v[ 0 ].name === "Run (phone)", "...the phone's name is kept", v[ 0 ].name );
    ok( JSON.stringify( v[ 0 ].done ) === '["2026-11-20"]', "...and its tick", v[ 0 ].done );
    ok( v[ 1 ].done.length === 1, "...and the tick that waited offline" );
}

section( "C9-04 · HABITS: THE SHEET OPENS WHILE A RE-READ IS OUT; ARCHIVE OR SAVE AFTER IT LANDS" );
for( const how of [ "archive", "save" ] )
{
    await seed( HF, JSON.stringify( [ habit( "h_a", "Run" ), habit( "h_b", "Read" ) ], null, 2 ) );
    await reopen( "/nayive/habits/" );
    ok( await c.until( rowMain( "Run" ), 20000 ), "Habits is up" );
    await c.evaluate( HOLD );
    await c.evaluate( "window.hang = true, document.getElementById( 'syncIndicator' ).click(), true" );   // the plug: a re-read
    ok( await c.until( "window.hung >= 1", 10000 ), "a re-read is out (held)" );
    await c.evaluate( rowMain( "Run" ) + ".click(), true" );
    ok( await isOpen( "habitSheetBackdrop" ), "the Run sheet opens meanwhile" );
    const day = how === "archive" ? "2026-11-21" : "2026-11-22";
    ok( 200 === await phoneEdit( HF, t => { const v = JSON.parse( t ); v[ 0 ].done = [ day ]; return JSON.stringify( v, null, 2 ); } ), "the phone ticks a day on Run" );
    await c.evaluate( "window.release(), true" );
    ok( await c.until( "window.held.length === 0" ), "the re-read lands" );
    await sleep( 1000 );

    if( how === "archive" )
    {
        await click( "#archiveBtn" );
        ok( await disk( () => !! json( HF )[ 0 ].archived ), "Archive: the habit is archived in the file" );
    }
    else
    {
        await fill( "#nameInput", "Run daily" );
        await click( "#saveBtn" );
        ok( await disk( () => json( HF )[ 0 ].name === "Run daily" ), "Save: the typed name is saved" );
    }
    ok( JSON.stringify( json( HF )[ 0 ].done ) === JSON.stringify( [ day ] ), "...and the phone's tick is kept", json( HF )[ 0 ].done );
}

//------------------------------------------------------------------------//
section( "C9-01 · TASKS: THE PHONE CHANGES A SUB-TASK UNDER THE OPEN PLAN SHEET" );
{
    const F = "data/tasks.json";
    const planBtn = text => `[ ...document.querySelectorAll( '.subtask-row' ) ].find( r => r.textContent.includes( ${JSON.stringify( text )} ) ).querySelector( '.subtask-plan-btn' )`;
    const fresh = async () =>
    {
        await seed( F, JSON.stringify( [ { id: 1, text: "Trip", done: false, subtasks: [ { id: 11, text: "Book", done: false, days: 2 }, { id: 12, text: "Pack", done: false } ] },
                                         { id: 2, text: "Other", done: false, subtasks: [] } ], null, 2 ) );
        await reopen( "/nayive/tasks/" );
        await c.until( "document.querySelectorAll( '.task-row' ).length === 2", 20000 );
        await click( ".task-chevron" );
        return c.until( "document.querySelectorAll( '.subtask-row' ).length === 2" );
    };

    // A merge (412): the phone renames Book and sets 5 days; ✓ with nothing changed.
    ok( await fresh(), "Tasks is up, the sub-tasks shown" );
    await net( true );
    await c.evaluate( "[ ...document.querySelectorAll( '.task-row' ) ].find( r => r.textContent.includes( 'Other' ) ).querySelector( '.btn.check' ).click(), true" );   // waits
    await c.evaluate( planBtn( "Book" ) + ".click(), true" );
    ok( await isOpen( "planSheetBackdrop" ), "the plan sheet of Book is open, a change waiting offline" );
    ok( 200 === await phoneEdit( F, t => { const v = JSON.parse( t ); v[ 0 ].subtasks[ 0 ].text = "Book flights"; v[ 0 ].subtasks[ 0 ].days = 5; return JSON.stringify( v, null, 2 ); } ),
        "the phone renames Book and sets 5 days" );
    await net( false );
    ok( await disk( () => { const v = json( F ); return v[ 1 ].done === true && v[ 0 ].subtasks[ 0 ].text === "Book flights"; } ), "the merge landed" );
    await sleep( 800 );
    await click( "#planSaveBtn" );
    ok( await shut( "planSheetBackdrop" ), "✓ closes the sheet" );
    await sleep( 1500 );
    let b = json( F )[ 0 ].subtasks[ 0 ];
    ok( b.text === "Book flights" && b.days === 5, "...the phone's name and days are kept", b );
    ok( json( F )[ 1 ].done === true, "...and the change that waited offline" );

    // A plain re-read (the phone's save, pushed by /api/watch) while the sheet is open; only the days typed.
    ok( await fresh(), "fresh list" );
    await c.evaluate( planBtn( "Book" ) + ".click(), true" );
    await isOpen( "planSheetBackdrop" );
    ok( 200 === await phoneEdit( F, t => { const v = JSON.parse( t ); v[ 0 ].subtasks[ 0 ].text = "Book flights + hotel"; return JSON.stringify( v, null, 2 ); } ),
        "the phone renames Book" );
    // Time for that re-read to land under the sheet, were it not held (over http the watch polls).
    await c.until( "[ ...document.querySelectorAll( '.subtask-row' ) ].some( r => r.textContent.includes( 'hotel' ) )", 10000 );
    await net( true );
    await fill( "#planDaysInput", "3" );
    await click( "#planSaveBtn" );     // waits offline; meets the phone's save on the way back
    await net( false );
    ok( await disk( () => json( F )[ 0 ].subtasks[ 0 ].days === 3 ), "Save: the days typed are saved" );
    b = json( F )[ 0 ].subtasks[ 0 ];
    ok( b.text === "Book flights + hotel", "...and the phone's name is kept", b );

    // Closed with ✕: no longer busy - the next save from the phone shows by itself.
    ok( await fresh(), "fresh list" );
    await c.evaluate( planBtn( "Pack" ) + ".click(), true" );
    await isOpen( "planSheetBackdrop" );
    await click( "#planSheetBackdrop [data-close]" );
    ok( await shut( "planSheetBackdrop" ), "✕ closes the plan sheet" );
    ok( 200 === await phoneEdit( F, t => { const v = JSON.parse( t ); v[ 1 ].text = "Other (phone)"; return JSON.stringify( v, null, 2 ); } ), "the phone renames Other" );
    ok( await c.until( "document.body.textContent.includes( 'Other (phone)' )", 30000 ), "...and it shows here by itself" );   // http: the watch looks every 10 s
}

//------------------------------------------------------------------------//
section( "C10-08 · SPLIT: THE PHONE ADDS A PERSON WITH AN EXPENSE UNDER THE OPEN PEOPLE SHEET" );
{
    const F = "data/split/g1/group.json";
    const nameBox = i => `#memberRows .member-row:nth-child(${i}) input.input`;
    await seed( F, JSON.stringify( { name: "Trip", currency: "EUR", rates: {}, created: "2026-11-01",
        members: [ { id: "m1", name: "Ana", me: true }, { id: "m2", name: "Bea" } ], entries: [] }, null, 2 ) );
    await reopen( "/nayive/split/?open=data/split/g1" );
    ok( await c.until( "document.getElementById( 'peopleBtn' ) && document.getElementById( 'peopleBtn' ).offsetParent !== null", 20000 ), "the group is open" );

    await net( true );
    await click( "#peopleBtn" );
    await isOpen( "membersSheetBackdrop" );
    await fill( nameBox( 1 ), "Ana P" );
    await click( "#membersSaveBtn" );
    ok( await shut( "membersSheetBackdrop" ), "offline, a rename is saved (it waits)" );
    await click( "#peopleBtn" );
    ok( await isOpen( "membersSheetBackdrop" ), "the people sheet is open again" );
    ok( 200 === await phoneEdit( F, t => { const v = JSON.parse( t ); v.members.push( { id: "m3", name: "Carla" } );
        v.entries.push( { id: "e1", type: "expense", date: "2026-11-20", amount: 3000, currency: "EUR", created: 1, text: "taxi", paidBy: "m3", split: { mode: "equal", among: [ "m1", "m2", "m3" ] } } );
        return JSON.stringify( v, null, 2 ); } ), "the phone adds Carla, who paid a taxi" );
    await net( false );
    ok( await disk( () => { const v = json( F ); return v.members[ 0 ].name === "Ana P" && v.members.some( m => m.id === "m3" ); } ), "the merge landed" );
    await sleep( 800 );

    await fill( nameBox( 2 ), "Bea Q" );   // the change made in the sheet
    await click( "#membersSaveBtn" );
    ok( await disk( () => json( F ).members.some( m => m.name === "Bea Q" ) ), "Save: the rename made in the sheet is saved" );
    const v = json( F );
    ok( v.members.some( m => m.id === "m3" && m.name === "Carla" ), "...Carla stays in the group", v.members );
    ok( v.members.find( m => m.id === "m1" ).name === "Ana P" && v.members.filter( m => m.me ).length === 1, "...Ana P is still me, the only one", v.members );
    ok( v.entries.length === 1 && v.entries[ 0 ].paidBy === "m3", "...and her taxi" );

    // No merge: a new person, and "me" moved to another one.
    await click( "#peopleBtn" );
    await isOpen( "membersSheetBackdrop" );
    await click( "#addMemberBtn" );
    await c.until( "document.querySelectorAll( '#memberRows .member-row' ).length === 4" );
    await fill( nameBox( 4 ), "Dani" );
    await c.evaluate( "document.querySelector( '#memberRows .member-row:nth-child(2) input[type=radio]' ).click(), true" );   // Bea Q is me now
    await click( "#membersSaveBtn" );
    ok( await disk( () => json( F ).members.some( m => m.name === "Dani" ) ), "a new person is saved" );
    const w = json( F );
    ok( w.members.filter( m => m.me ).map( m => m.id ).join() === "m2", "...me is Bea Q only", w.members );
    ok( w.members.map( m => m.id ).slice( 0, 3 ).join() === "m1,m2,m3", "...the others in their order", w.members );

    // Binned in the sheet while a merge gives that person an expense they paid: they stay.
    const dani = w.members.find( m => m.name === "Dani" ).id;
    await net( true );
    await click( "#peopleBtn" );
    await isOpen( "membersSheetBackdrop" );
    await fill( nameBox( 3 ), "Carla R" );
    await click( "#membersSaveBtn" );
    ok( await shut( "membersSheetBackdrop" ), "offline, a rename is saved (it waits)" );
    await click( "#peopleBtn" );
    await isOpen( "membersSheetBackdrop" );
    await click( "#memberRows .member-row:nth-child(4) .btn.danger" );   // Dani, in no expense yet: the bin
    ok( await c.until( "document.querySelectorAll( '#memberRows .member-row' ).length === 3" ), "Dani is binned in the sheet" );
    ok( 200 === await phoneEdit( F, t => { const x = JSON.parse( t );
        x.entries.push( { id: "e2", type: "expense", date: "2026-11-21", amount: 1000, currency: "EUR", created: 2, text: "lunch", paidBy: dani, split: { mode: "equal", among: [ "m1", dani ] } } );
        return JSON.stringify( x, null, 2 ); } ), "the phone adds a lunch Dani paid" );
    await net( false );
    ok( await disk( () => { const x = json( F ); return x.members.some( m => m.name === "Carla R" ) && x.entries.length === 2; } ), "the merge landed" );
    await sleep( 800 );
    await click( "#membersSaveBtn" );
    ok( await shut( "membersSheetBackdrop" ), "Save closes the sheet" );
    await sleep( 1500 );
    const x = json( F );
    ok( x.members.some( m => m.id === dani ), "...Dani stays: the lunch is not left paid by nobody", x.members );
    ok( x.entries.length === 2 && x.members.some( m => m.name === "Carla R" ), "...the lunch and the rename are kept", x.entries.map( e => e.id ) );
}

await done( c, s );
