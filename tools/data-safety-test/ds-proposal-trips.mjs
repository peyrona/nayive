// ds-proposal-trips.mjs - Trips applies an Assistant proposal (client/apps/trips/
// proposal.js, ?proposal=<id>): the server only keeps the proposal
// (data/assistant/proposals.json); the trip.json is written by the page, with
// Trips' own create path (claimNewTripDir + persistTrip) and mutateTrip.
// The real app in Chromium; a second user over plain HTTP.
//
// PT1 trip.new: Apply makes ONE trip folder, the trip and its stages under the
//     proposal's ids; the proposal is marked applied.
// PT2 the same proposal again (its "done" lost): nothing new, nothing written twice.
// PT3 trip.stages on a trip of ours (a number id, as Trips makes them by hand;
//     the server sends it as a number): the new
//     stage is added at the end, the one already there is left as it was.
// PT4 trip.stages on a trip shared with us (read-only): nothing is written,
//     neither in the owner's trip nor as a copy in our own home.
import fs from "node:fs";
import path from "node:path";
import { server, browser, ok, section, done, onDisk, disk, sleep } from "./lib.mjs";

const s = await server( { test: "test", ana: "ana" } );
// the admin switched the Assistant on for "test" (read on every request)
fs.writeFileSync( `${s.run}/config/assistant.json`, JSON.stringify( { users: [ "test" ] } ) );
const phone = await s.client();
const ana   = await s.client( "ana" );
const seed  = async ( cl, rel, body ) => { const r = await cl.put( rel, body ); if( r.status !== 200 ) throw new Error( "seed " + rel + ": " + r.status ); };
const json  = ( rel, user ) => { try { return JSON.parse( onDisk( s, rel, user ) ); } catch { return null; } };
const tripDirs = () => { try { return fs.readdirSync( path.join( s.home( "test" ), "data/trips" ) ).sort(); } catch { return []; } };

// Stages with their place and zone known: no lookups, no automatic saves.
const stage = ( id, location, extra = {} ) => ( { id, location, startDate: "2027-06-02", startTime: "", endDate: "2027-06-03", endTime: "",
    transport: "train", tz: "Europe/Rome", tzLabel: "Europe/Rome", lat: 41.9, lon: 12.5, notes: "", enabled: true, documents: [], ...extra } );
const trip = ( id, dirName, destination, extra = {} ) => JSON.stringify( { id, destination, dirName, startDate: "2027-06-01", endDate: "2027-06-10",
    lat: 41.9, lon: 12.5, documents: [], stages: [], ...extra }, null, 2 );

// The proposals, as the server keeps them.
const PF = "data/assistant/proposals.json";
const ID = { p1: "a1a1a1a1a1a1a1a1", p2: "a2a2a2a2a2a2a2a2", p3: "a3a3a3a3a3a3a3a3",
             trip: "b1b1b1b1b1b1b1b1", s1: "c1c1c1c1c1c1c1c1", s2: "c2c2c2c2c2c2c2c2", s3: "c3c3c3c3c3c3c3c3", s4: "c4c4c4c4c4c4c4c4" };
const pst = ( id, location, startDate, transport ) => ( { id, location, startDate, startTime: "10:30", endDate: startDate, endTime: "", transport, notes: "" } );
const proposals = [
    { id: ID.p1, type: "trip.new", title: "Porto", status: "open", at: Date.now(),
      data: { trip: { id: ID.trip, destination: "Porto", startDate: "2027-05-01", endDate: "2027-05-05", notes: "" },
              stages: [ pst( ID.s1, "Porto", "2027-05-01", "flight" ), pst( ID.s2, "Lisboa", "2027-05-03", "rocket" ) ] } },
    { id: ID.p2, type: "trip.stages", title: "Italy", status: "open", at: Date.now(),
      data: { trip: { id: 7000, destination: "Italy", startDate: "2027-06-01" },
              stages: [ pst( ID.s3, "Firenze", "2027-06-04", "train" ) ] } },
    { id: ID.p3, type: "trip.stages", title: "Rome", status: "open", at: Date.now(),
      data: { trip: { id: 8000, destination: "Rome", startDate: "2027-06-01" },
              stages: [ pst( ID.s4, "Ostia", "2027-06-05", "bus" ) ] } } ];
const plant = () => { fs.mkdirSync( path.join( s.home( "test" ), "data/assistant" ), { recursive: true } );
                      fs.writeFileSync( path.join( s.home( "test" ), PF ), JSON.stringify( { proposals }, null, 2 ) ); };
plant();

const c = await browser( s );
await c.evaluate( "localStorage.setItem( 'balata-intro-dismiss:trips', '1' ); true" );
// The Apply button is an icon: its name is its aria-label.
const APPLY = "document.querySelector( 'dialog[open] button.primary[aria-label=\"Apply\"]' )";
// A toast, seen by the recorder or still on screen (it may come before the recorder is in).
const saw = text => c.until( `( window.__toasts || [] ).includes( ${JSON.stringify( text )} ) || ( document.getElementById( 'ayni-toasts' ) || { textContent: '' } ).textContent.includes( ${JSON.stringify( text )} )` );
async function openProposal( id )
{
    await c.send( "Page.navigate", { url: "about:blank" } );
    await c.until( "location.href === 'about:blank'" );
    return c.open( "/nayive/trips/?proposal=" + id, "/nayive/trips/" );
}
// The dialog is up: the place lookups are stubbed ("no connection" = nothing
// written, ever), then Apply.
async function apply()
{
    ok( await c.until( `!! ( ${APPLY} )` ), "the proposal's dialog shows" );
    await c.evaluate( "geocodeLocation = async function() { return { unreachable: true }; }; true" );
    await c.evaluate( `( ${APPLY} ).click(); true` );
}

//------------------------------------------------------------------------//
section( "PT1 · TRIP.NEW: ONE TRIP, ITS STAGES, UNDER THE PROPOSAL'S IDS" );
{
    await openProposal( ID.p1 );
    await apply();
    const F = "data/trips/porto-2027/trip.json";
    ok( await disk( () => json( F ) && json( F ).stages.length === 2 ), "trip.json is made with both stages", onDisk( s, F ) );
    const t = json( F ) || { stages: [] };
    ok( t.id === ID.trip && t.destination === "Porto" && t.startDate === "2027-05-01" && t.endDate === "2027-05-05", "the trip is the proposal's", t );
    ok( t.stages[ 0 ].id === ID.s1 && t.stages[ 1 ].id === ID.s2, "the stages carry the proposal's ids, in order", t.stages );
    ok( t.stages[ 0 ].transport === "flight" && t.stages[ 1 ].transport === "other", "a transport not on the list is \"other\"", t.stages );
    ok( ! ( "notes" in t ), "no field Trips does not have", Object.keys( t ) );
    ok( tripDirs().length === 1, "one trip folder", tripDirs() );
    ok( await disk( () => ( json( PF ).proposals.find( p => p.id === ID.p1 ) || {} ).status === "applied" ), "the proposal is marked applied" );
    ok( await c.until( "syncState === 'synced'" ), "the page has nothing left to send" );
}

//------------------------------------------------------------------------//
section( "PT2 · THE SAME PROPOSAL AGAIN: NOTHING TWICE" );
{
    plant();   // its "done" lost: open again
    const before = onDisk( s, "data/trips/porto-2027/trip.json" );
    await openProposal( ID.p1 );
    ok( await saw( "Nothing new: it is all there already." ), "it says nothing is new" );
    ok( await disk( () => ( json( PF ).proposals.find( p => p.id === ID.p1 ) || {} ).status === "applied" ), "the proposal is marked applied again" );
    await sleep( 1500 );
    ok( tripDirs().length === 1, "still one trip folder", tripDirs() );
    const t = json( "data/trips/porto-2027/trip.json" );
    ok( t && t.stages.length === 2 && onDisk( s, "data/trips/porto-2027/trip.json" ) === before, "its trip.json is untouched", t );
}

//------------------------------------------------------------------------//
section( "PT3 · TRIP.STAGES ON A TRIP OF OURS" );
{
    const F = "data/trips/italy-2027/trip.json";
    await seed( phone, F, trip( 7000, "italy-2027", "Italy", { stages: [ stage( 71, "Roma" ) ] } ) );
    const roma = JSON.stringify( json( F ).stages[ 0 ] );
    await openProposal( ID.p2 );
    await apply();
    ok( await disk( () => json( F ).stages.length === 2 ), "the new stage is saved", onDisk( s, F ) );
    const t = json( F );
    ok( t.id === 7000 && JSON.stringify( t.stages[ 0 ] ) === roma, "the stage already there is left as it was", t.stages[ 0 ] );
    ok( t.stages[ 1 ].id === ID.s3 && t.stages[ 1 ].location === "Firenze", "the new one goes at the end, with its id", t.stages[ 1 ] );
    ok( await c.until( "syncState === 'synced'" ), "the page has nothing left to send" );
}

//------------------------------------------------------------------------//
section( "PT4 · TRIP.STAGES ON A TRIP SHARED WITH US: NOTHING WRITTEN" );
{
    const F = "data/trips/rome-2027/trip.json";
    await seed( ana, F, trip( 8000, "rome-2027", "Rome", { stages: [ stage( 81, "Roma" ) ] } ) );
    const sh = await ana.post( "/api/shares", JSON.stringify( { to: "test", root: "data/trips/rome-2027", app: "trips" } ), { "Content-Type": "application/json" } );
    ok( sh.status === 201, "Ana shares her trip with test", sh.status );
    const anaBefore = onDisk( s, F, "ana" );
    const mine = tripDirs();
    await openProposal( ID.p3 );
    ok( await saw( "This trip is shared with you: it cannot be changed here." ), "it says the trip cannot be changed" );
    await sleep( 1500 );
    ok( onDisk( s, F, "ana" ) === anaBefore, "Ana's trip.json is untouched" );
    ok( JSON.stringify( tripDirs() ) === JSON.stringify( mine ), "no copy in test's own trips", tripDirs() );
    ok( ( json( PF ).proposals.find( p => p.id === ID.p3 ) || {} ).status === "open", "the proposal stays open" );
}

await done( c, s );
