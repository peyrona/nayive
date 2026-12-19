// ds-proposal-calendar.mjs - Calendar applies an Assistant proposal of type
// calendar.add (calendar/index.html applyProposal, shared/ui.js
// NayiveUI.proposal). The server never writes calendar.ics: the page adds the
// events through its own save (store.write + calendarToIcs).
//
// PC1 ?proposal=<id> + Apply: each event is in calendar.ics once, as UID
//     asst-<id> (timed and all-day), and the event that was there stays.
// PC2 the same proposal opened again: "nothing new", no dialog, the file
//     holds each event once still.
import fs from "node:fs";
import { server, browser, ok, section, done, onDisk, disk } from "./lib.mjs";

const CAL = "data/calendar.ics";
const PID = "0123456789abcdef", E1 = "aaaaaaaaaaaa0001", E2 = "aaaaaaaaaaaa0002";

const s = await server();
// the admin switched the Assistant on for "test" (read on every request)
fs.writeFileSync( `${s.run}/config/assistant.json`, JSON.stringify( { users: [ "test" ] } ) );
const plant = () =>
{
    fs.mkdirSync( `${s.home()}/data/assistant`, { recursive: true } );
    fs.writeFileSync( `${s.home()}/data/assistant/proposals.json`, JSON.stringify( { proposals: [ {
        id: PID, type: "calendar.add", title: "Dentist and trip", status: "open", at: Date.now(),
        data: { events: [
            { id: E1, title: "Dentist", date: "2027-01-10", time: "09:30", end_date: "2027-01-10", end_time: "10:30", location: "Main St 1", notes: "" },
            { id: E2, title: "Porto", date: "2027-01-12", time: "", end_date: "2027-01-13", end_time: "", location: "", notes: "Trip" } ] } } ] } ) );
};
const phone = await s.client();
const kept = [ "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:x", "BEGIN:VEVENT", "UID:keep-1", "DTSTAMP:20260901T100000Z",
               "DTSTART;TZID=Europe/Madrid:20270105T100000", "DTEND;TZID=Europe/Madrid:20270105T110000", "SUMMARY:Kept",
               "END:VEVENT", "END:VCALENDAR", "" ].join( "\r\n" );
ok( ( await phone.put( CAL, kept ) ).status === 200, "a calendar with one event is there" );

const count = ( text, part ) => ( text || "" ).split( part ).length - 1;
const whole = t => count( t, "UID:asst-" + E1 ) === 1 && count( t, "UID:asst-" + E2 ) === 1 &&
                   count( t, "UID:keep-1" ) === 1 && t.includes( "SUMMARY:Kept" );

const c = await browser( s );
const apply = async () =>
{
    await c.open( `/nayive/calendar/?proposal=${PID}` );
    return c.until( "document.querySelector( 'dialog[open] footer .btn.primary' )", 30000 );
};

//------------------------------------------------------------------------//
section( "PC1 · APPLY ADDS EACH EVENT ONCE, THE OLD ONE STAYS" );
plant();
ok( await apply(), "the proposal dialog shows" );
await c.evaluate( "document.querySelector( 'dialog[open] footer .btn.primary' ).click()" );
ok( await disk( () => whole( onDisk( s, CAL ) ), 30000 ), "calendar.ics holds asst-<id> once each, and the old event", onDisk( s, CAL ) );
{
    const t = onDisk( s, CAL ) || "";
    ok( /DTSTART;VALUE=DATE:20270112/.test( t ), "the event with no time is all-day", t );
    ok( /SUMMARY:Dentist/.test( t ) && /LOCATION:Main St 1/.test( t ), "title and place kept", t );
}

//------------------------------------------------------------------------//
section( "PC2 · OPENED A SECOND TIME, NOTHING IS ADDED" );
{
    const before = onDisk( s, CAL );
    plant();   // open again, whatever the server made of the first done
    await c.open( `/nayive/calendar/?proposal=${PID}` );
    const none = await c.evaluate( "Ayni.i18n.ready.then( () => Ayni.t( 'proposal.none' ) )" );
    // a toast shown before open() put its recorder in is still on the page
    ok( await c.until( `( window.__toasts || [] ).includes( ${JSON.stringify( none )} ) ||
                        [ ...document.querySelectorAll( '#ayni-toasts > .toast p' ) ].some( p => p.textContent.includes( ${JSON.stringify( none )} ) )`, 30000 ),
        "it says nothing is new", await c.toasts() );
    ok( ! await c.evaluate( "!! document.querySelector( 'dialog[open] footer .btn.primary' )" ), "no dialog to apply" );
    ok( whole( onDisk( s, CAL ) ) && onDisk( s, CAL ) === before, "the file is as it was: nothing duplicated", onDisk( s, CAL ) );
}

await done( c, s );
