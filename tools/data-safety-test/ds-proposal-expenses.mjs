// ds-proposal-expenses.mjs - a trip's expenses (client/apps/trips/expenses.js):
// data/trips/<dir>/expenses.json, written only by the page through its own
// AyniStore; an Assistant proposal "trip.expense" (?proposal=<id>) adds to it.
// The real app in Chromium.
//
// PE1 trip.expense on a trip of ours: the expense already there is left as it
//     was, the new one goes at the end under the proposal's id; applied.
// PE2 the same proposal again (its "done" lost): nothing written twice.
// PE3 an expenses.json that cannot be read: nothing is written over it, and the
//     proposal stays open.
// PE4 two devices saved from one copy (expMerge): both additions stay, the one
//     removed on one side stays removed, the one edited keeps the edit.
import fs from "node:fs";
import path from "node:path";
import { server, browser, ok, section, done, onDisk, disk, sleep } from "./lib.mjs";

const s = await server( { test: "test" } );
fs.writeFileSync( `${s.run}/config/assistant.json`, JSON.stringify( { users: [ "test" ] } ) );
const phone = await s.client();
const seed  = async ( rel, body ) => { const r = await phone.put( rel, body ); if( r.status !== 200 ) throw new Error( "seed " + rel + ": " + r.status ); };
const json  = rel => { try { return JSON.parse( onDisk( s, rel ) ); } catch { return null; } };

const trip = ( id, dirName, destination ) => JSON.stringify( { id, destination, dirName, startDate: "2027-06-01", endDate: "2027-06-10",
    lat: 41.9, lon: 12.5, documents: [], stages: [] }, null, 2 );
const old = { id: "e0e0e0e0e0e0e0e0", what: "Taxi", amount: 12.5, currency: "EUR", date: "2027-06-01", kind: "transport", note: "" };

const PF = "data/assistant/proposals.json";
const ID = { p1: "d1d1d1d1d1d1d1d1", p2: "d2d2d2d2d2d2d2d2", e1: "f1f1f1f1f1f1f1f1", e2: "f2f2f2f2f2f2f2f2" };
const proposals = [
    { id: ID.p1, type: "trip.expense", title: "Dinner", status: "open", at: Date.now(),
      data: { trip: { id: 7000, destination: "Italy", startDate: "2027-06-01" },
              expenses: [ { id: ID.e1, what: "Trattoria", amount: 41.2, currency: "EUR", date: "2027-06-02", kind: "food", note: "", extra: "x" } ] } },
    { id: ID.p2, type: "trip.expense", title: "Museum", status: "open", at: Date.now(),
      data: { trip: { id: 8000, destination: "Rome", startDate: "2027-06-01" },
              expenses: [ { id: ID.e2, what: "Museum", amount: 15, currency: "EUR", date: "2027-06-03", kind: "activities" } ] } } ];
const plant = () => { fs.mkdirSync( path.join( s.home( "test" ), "data/assistant" ), { recursive: true } );
                      fs.writeFileSync( path.join( s.home( "test" ), PF ), JSON.stringify( { proposals }, null, 2 ) ); };
plant();

const c = await browser( s );
await c.evaluate( "localStorage.setItem( 'balata-intro-dismiss:trips', '1' ); true" );
const APPLY = "document.querySelector( 'dialog[open] button.primary[aria-label=\"Apply\"]' )";
const saw = text => c.until( `( window.__toasts || [] ).includes( ${JSON.stringify( text )} ) || ( document.getElementById( 'ayni-toasts' ) || { textContent: '' } ).textContent.includes( ${JSON.stringify( text )} )` );
async function openProposal( id )
{
    await c.send( "Page.navigate", { url: "about:blank" } );
    await c.until( "location.href === 'about:blank'" );
    return c.open( "/nayive/trips/?proposal=" + id, "/nayive/trips/" );
}

const F1 = "data/trips/italy-2027/expenses.json";

//------------------------------------------------------------------------//
section( "PE1 · TRIP.EXPENSE ON A TRIP OF OURS" );
{
    await seed( "data/trips/italy-2027/trip.json", trip( 7000, "italy-2027", "Italy" ) );
    await seed( F1, JSON.stringify( { expenses: [ old ] }, null, 2 ) );
    await openProposal( ID.p1 );
    ok( await c.until( `!! ( ${APPLY} )` ), "the proposal's dialog shows" );
    await c.evaluate( `( ${APPLY} ).click(); true` );
    ok( await disk( () => json( F1 ) && json( F1 ).expenses.length === 2 ), "the new expense is saved", onDisk( s, F1 ) );
    const e = json( F1 ) || { expenses: [] };
    ok( JSON.stringify( e.expenses[ 0 ] ) === JSON.stringify( old ), "the expense already there is left as it was", e.expenses[ 0 ] );
    ok( e.expenses[ 1 ] && e.expenses[ 1 ].id === ID.e1 && e.expenses[ 1 ].amount === 41.2 && e.expenses[ 1 ].currency === "EUR",
        "the new one goes at the end, with its id", e.expenses[ 1 ] );
    ok( e.expenses[ 1 ] && ! ( "extra" in e.expenses[ 1 ] ), "no field the page does not know", e.expenses[ 1 ] );
    ok( await disk( () => ( json( PF ).proposals.find( p => p.id === ID.p1 ) || {} ).status === "applied" ), "the proposal is marked applied" );
}

//------------------------------------------------------------------------//
section( "PE2 · THE SAME PROPOSAL AGAIN: NOTHING TWICE" );
{
    plant();
    const before = onDisk( s, F1 );
    await openProposal( ID.p1 );
    ok( await saw( "Nothing new: it is all there already." ), "it says nothing is new" );
    await sleep( 1500 );
    ok( onDisk( s, F1 ) === before, "expenses.json is untouched" );
}

//------------------------------------------------------------------------//
section( "PE3 · AN EXPENSES FILE THAT CANNOT BE READ: NEVER WRITTEN OVER" );
{
    const F = "data/trips/rome-2027/expenses.json";
    await seed( "data/trips/rome-2027/trip.json", trip( 8000, "rome-2027", "Rome" ) );
    const broken = '{"expenses":[{"id":"e9e9e9e9e9e9e9e9","what":"Hot';
    await seed( F, broken );
    await openProposal( ID.p2 );
    ok( await saw( "The expenses could not be read. Try again with a connection." ), "it says the expenses could not be read" );
    await sleep( 1500 );
    ok( onDisk( s, F ) === broken, "the file is untouched" );
    ok( ( json( PF ).proposals.find( p => p.id === ID.p2 ) || {} ).status === "open", "the proposal stays open" );
}

//------------------------------------------------------------------------//
section( "PE4 · TWO DEVICES FROM ONE COPY: MERGED BY ID" );
{
    const got = await c.evaluate( `( function() {
        const a = { id: 'a', what: 'A', amount: 1, currency: 'EUR', date: '2027-06-01', kind: 'food' };
        const b = { id: 'b', what: 'B', amount: 2, currency: 'EUR', date: '2027-06-01', kind: 'food' };
        const base   = JSON.stringify( { expenses: [ a, b ] } );
        const mine   = JSON.stringify( { expenses: [ { ...a, amount: 5 }, { id: 'm', what: 'M', amount: 3, currency: 'EUR', date: '2027-06-02', kind: 'food' } ] } );
        const theirs = JSON.stringify( { expenses: [ a, b, { id: 't', what: 'T', amount: 4, currency: 'EUR', date: '2027-06-02', kind: 'food' } ] } );
        return expMerge( 'data/trips/x/expenses.json', base, mine, theirs );
    } )()` );
    const m = JSON.parse( got || "null" );
    const ids = m ? m.expenses.map( e => e.id ).sort().join( "," ) : "";
    ok( ids === "a,m,t", "both additions stay, the one removed stays removed", got );
    ok( m && m.expenses.find( e => e.id === "a" ).amount === 5, "the edit is kept", got );
    ok( await c.evaluate( "expMerge( 'data/trips/x/expenses.json', null, '{\"expenses\":[]}', '{oops' ) === null" ), "a side that is not an expenses file is never merged over" );
}

await done( c, s );
