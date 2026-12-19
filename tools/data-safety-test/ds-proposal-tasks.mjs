// ds-proposal-tasks.mjs - Tasks applies an Assistant proposal of type
// tasks.add (client/apps/tasks/index.html, maybeApplyProposal). The server
// only keeps the proposal (data/assistant/proposals.json, planted here); the
// page writes tasks.json with the app's own store. A real page in Chromium,
// each case in its own browser profile.
//
// PT1 Apply: the new task (with its sub-task) and the trip's sub-tasks reach
//     tasks.json; the missing "get ready for the trip" task is made once, with
//     tripReminder = the trip's id; the old task stays; the proposal is applied.
// PT2 a second proposal with the same elements: nothing new (no dialog),
//     tasks.json byte for byte the same; the daily trip sync then adds no
//     second reminder for that trip.
// PT3 the trip's reminder task is there: a new sub-task goes into it, no new task.
// PT4 a tasks.json the app cannot understand is never written; the proposal stays open.
// PT5 a proposal with a bad element (an id that is not hex): nothing written.
import fs from "node:fs";
import { server, browser, ok, section, done, onDisk, disk, sleep } from "./lib.mjs";

const s = await server();
// the admin switched the Assistant on for "test" (read on every request)
fs.writeFileSync( `${s.run}/config/assistant.json`, JSON.stringify( { users: [ "test" ] } ) );
const phone = await s.client();
const pages = [];

const F = "data/tasks.json", P = "data/assistant/proposals.json", TRIP = 4242;
fs.mkdirSync( `${s.home()}/data/assistant`, { recursive: true } );
const plant  = list => fs.writeFileSync( `${s.home()}/${P}`, JSON.stringify( { proposals: list } ) );
const prop   = ( id, data ) => ( { id, type: "tasks.add", title: "Roma", status: "open", at: Date.now(), data } );
const status = id => { try { return JSON.parse( onDisk( s, P ) ).proposals.find( p => p.id === id ).status; } catch { return null; } };
const json   = rel => { try { return JSON.parse( onDisk( s, rel ) ); } catch { return null; } };
const seed   = async ( rel, body ) => { const r = await phone.put( rel, body ); if( r.status !== 200 ) throw new Error( "seed " + rel + ": " + r.status ); };
const iso    = d => d.getFullYear() + "-" + String( d.getMonth() + 1 ).padStart( 2, "0" ) + "-" + String( d.getDate() ).padStart( 2, "0" );
const today  = new Date(), tomorrow = new Date( Date.now() + 86400000 ), later = new Date( Date.now() + 3 * 86400000 );
const hex    = n => n.toString( 16 ).padStart( 4, "0" ) + "a".repeat( 12 );   // a fixed 16-hex element id
const num    = n => parseInt( hex( n ).slice( 0, 13 ), 16 );                   // the task / sub-task id Tasks makes of it
const reminders = l => ( l || [] ).filter( t => t.tripReminder === TRIP );
const DIALOG = "document.querySelector( 'dialog[open] .btn.primary' )";
// The toasts said: those recorded, and those still on screen (one may come before the recorder).
const SAID   = "( window.__toasts || [] ).concat( [ ...document.querySelectorAll( '#ayni-toasts > .toast p' ) ].map( p => p.textContent ) )";

const trip = { id: TRIP, destination: "Roma", startDate: iso( tomorrow ) };
const data = { tasks: [ { id: hex( 1 ), text: "Pay the insurance", subtasks: [ { id: hex( 2 ), text: "Call the broker" } ] } ],
               trip, subtasks: [ { id: hex( 3 ), text: "Passport" }, { id: hex( 4 ), text: "Charger" } ] };

// A fresh profile on Tasks opened for proposal `id`. syncs: false = today's
// birthday and trip syncs count as done already on this device.
async function tasksPage( id, { syncs = false } = {} )
{
    const c = await browser( s );
    pages.push( c );
    await c.evaluate( `localStorage.setItem( 'balata-intro-dismiss:tasks', '1' );
        ${ syncs ? "" : `localStorage.setItem( 'tasks_birthday_sync_date', ${JSON.stringify( iso( today ) )} );
                         localStorage.setItem( 'tasks_trip_sync_date', ${JSON.stringify( iso( today ) )} );` } true` );
    await c.open( "/nayive/tasks/?proposal=" + id );
    return c;
}
const apply = async c => { await c.evaluate( `${DIALOG}.click(), true` ); };

//------------------------------------------------------------------------//
section( "PT1 · APPLY: NEW TASK, TRIP SUB-TASKS, REMINDER TASK MADE ONCE" );
{
    await seed( F, JSON.stringify( [ { id: 1, text: "Old", done: false, subtasks: [] } ], null, 2 ) );
    const P1 = hex( 0x101 );
    plant( [ prop( P1, data ) ] );
    const c = await tasksPage( P1 );
    ok( await c.until( DIALOG ), "the proposal dialog opens" );
    ok( await c.evaluate( "document.querySelectorAll( 'dialog[open] input[type=checkbox]:checked' ).length" ) === 3,
        "three items, all ticked (the task, two trip sub-tasks)" );
    await apply( c );
    ok( await disk( () => ( json( F ) || [] ).length === 3, 20000 ), "tasks.json holds three tasks", onDisk( s, F ) );
    const l = json( F ) || [];
    const t = l.find( x => x.id === num( 1 ) );
    ok( l.some( x => x.id === 1 && x.text === "Old" ), "the old task stays" );
    ok( t && t.text === "Pay the insurance" && t.subtasks.length === 1 && t.subtasks[ 0 ].id === num( 2 ) && t.subtasks[ 0 ].text === "Call the broker",
        "the new task, with its number id and its sub-task", JSON.stringify( t ) );
    const r = reminders( l );
    ok( r.length === 1 && r[ 0 ].subtasks.map( x => x.id ).join() === [ num( 3 ), num( 4 ) ].join(),
        "one reminder task for the trip (numeric tripReminder), the two sub-tasks in it", JSON.stringify( r ) );
    ok( await disk( () => status( P1 ) === "applied" ), "the proposal is applied" );
}

//------------------------------------------------------------------------//
section( "PT2 · THE SAME ELEMENTS AGAIN: NOTHING NEW; THE DAILY SYNC ADDS NO SECOND REMINDER" );
{
    await seed( "data/trips/roma-2026/trip.json", JSON.stringify( { id: TRIP, destination: "Roma", dirName: "roma-2026",
        startDate: iso( tomorrow ), endDate: iso( later ), stages: [], documents: [] } ) );
    const before = onDisk( s, F );
    const P2 = hex( 0x102 );
    plant( [ ...JSON.parse( onDisk( s, P ) ).proposals, prop( P2, data ) ] );
    const c = await tasksPage( P2, { syncs: true } );
    ok( await disk( () => status( P2 ) === "applied" ), "the proposal is closed as applied" );
    ok( await c.until( `${SAID}.some( x => x.includes( "Nothing new: it is all there already." ) )` ), "it says nothing is new", await c.toasts() );
    ok( ! await c.evaluate( "!! document.querySelector( 'dialog[open]' )" ), "no dialog" );
    // the trip sync ran (the trip starts within the window): it wrote what it reminded
    ok( await disk( () => ( ( json( "data/tasks-reminded.json" ) || {} ).trips || [] ).includes( TRIP ), 20000 ), "the daily trip sync ran" );
    await sleep( 1500 );   // a save it might have queued has reached the server
    ok( onDisk( s, F ) === before, "tasks.json is byte for byte the same", onDisk( s, F ) );
    ok( reminders( json( F ) ).length === 1, "still one reminder task for the trip" );
}

//------------------------------------------------------------------------//
section( "PT3 · THE REMINDER TASK IS THERE: THE SUB-TASK GOES INTO IT" );
{
    const P3 = hex( 0x103 );
    plant( [ prop( P3, { tasks: [], trip, subtasks: [ { id: hex( 3 ), text: "Passport" }, { id: hex( 5 ), text: "Adapter" } ] } ) ] );
    const c = await tasksPage( P3 );
    ok( await c.until( DIALOG ), "the proposal dialog opens" );
    ok( await c.evaluate( "document.querySelectorAll( 'dialog[open] input[type=checkbox]:checked' ).length" ) === 1, "only the new sub-task is ticked" );
    await apply( c );
    ok( await disk( () => reminders( json( F ) )[ 0 ]?.subtasks.length === 3, 20000 ), "the reminder task has the new sub-task", onDisk( s, F ) );
    const l = json( F );
    ok( l.length === 3 && reminders( l ).length === 1 && reminders( l )[ 0 ].subtasks[ 2 ].id === num( 5 ), "no new task, no second reminder", onDisk( s, F ) );
    ok( await disk( () => status( P3 ) === "applied" ), "the proposal is applied" );
}

//------------------------------------------------------------------------//
section( "PT4 · A TASKS.JSON THE APP CANNOT UNDERSTAND IS NOT WRITTEN" );
{
    await seed( F, "{ not a task list" );
    const before = onDisk( s, F );
    const P4 = hex( 0x104 );
    plant( [ prop( P4, data ) ] );
    const c = await tasksPage( P4 );
    ok( await c.until( `${SAID}.length > 0` ), "the app says it cannot read the file" );
    await sleep( 1500 );
    ok( ! await c.evaluate( "!! document.querySelector( 'dialog[open]' )" ), "no proposal dialog" );
    ok( onDisk( s, F ) === before, "tasks.json untouched", onDisk( s, F ) );
    ok( status( P4 ) === "open", "the proposal stays open" );
}

//------------------------------------------------------------------------//
section( "PT5 · A BAD ELEMENT: NOTHING WRITTEN" );
{
    await seed( F, JSON.stringify( [ { id: 1, text: "Old", done: false, subtasks: [] } ], null, 2 ) );
    const before = onDisk( s, F );
    const P5 = hex( 0x105 );
    plant( [ prop( P5, { tasks: [ { id: "../not-hex", text: "Bad", subtasks: [] } ] } ) ] );
    const c = await tasksPage( P5 );
    ok( await c.until( `${SAID}.some( x => x.includes( "This proposal cannot be read." ) )` ), "it says the proposal cannot be read" );
    ok( ! await c.evaluate( "!! document.querySelector( 'dialog[open]' )" ), "no dialog" );
    ok( onDisk( s, F ) === before && status( P5 ) === "open", "tasks.json untouched, the proposal stays open" );
}

await done( ...pages, s );
