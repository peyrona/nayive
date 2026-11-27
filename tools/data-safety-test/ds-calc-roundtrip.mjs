// ds-calc-roundtrip.mjs - Calc opens an .xlsx made the way Excel makes them,
// the user edits one cell, and what reaches the FILE (audit 2026-11-27,
// T1a-02: every Calc test used one-cell books; C4-03: what a save dropped in
// silence). fixtures/roundtrip.xlsx (fixtures/make-office.mjs): two sheets,
// a theme-coloured font, a plain list validation, a list validation from the
// other sheet (Excel's x14 block) and an array formula.
//   - the first save asks first, naming exactly what Calc cannot write back
//     (codec.js detectLossy: calc.lossyExt, calc.lossyArray) - and nothing
//     else: the theme colour and the plain list are kept, so not named;
//   - the file is untouched while it asks;
//   - "Save anyway": the edit is in the file, and so is everything that was
//     not named (both sheets, every value, the formula's text, the plain
//     list, the colour - as RGB, codec.js readStyleParts fontColor).
import fs from "node:fs";
import path from "node:path";
import { server, browser, ok, section, done, click, disk } from "./lib.mjs";
import { put, bytesOnDisk, unzipText } from "./office-lib.mjs";

const HERE = path.dirname( new URL( import.meta.url ).pathname );
const ORIG = fs.readFileSync( path.join( HERE, "fixtures/roundtrip.xlsx" ) );
const F    = "files/roundtrip.xlsx";
const ACCENT1 = "1F6FB2";       // the fixture's theme1.xml

const s = await server();
put( s, F, ORIG );
const c = await browser( s );

const CELL = ( r, col ) => `#gridHost .ht_master tbody tr:nth-child(${r}) td:nth-of-type(${col})`;
const TEXT = ( r, col ) => `( function () { var td = document.querySelector( ${JSON.stringify( CELL( r, col ) )} ); return td ? td.textContent : null; } )()`;

// Types into a cell the way a person does (Handsontable reads the key codes).
async function typeIn( r, col, text )
{
    await click( c, CELL( r, col ) );
    for( const ch of text )
    {
        await c.send( "Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, code: "Digit" + ch, windowsVirtualKeyCode: ch.charCodeAt( 0 ) } );
        await c.send( "Input.dispatchKeyEvent", { type: "keyUp", key: ch, code: "Digit" + ch, windowsVirtualKeyCode: ch.charCodeAt( 0 ) } );
    }
    await c.send( "Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 } );
    await c.send( "Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 } );
}

// A sheet part read back: { A1: { t, s, v, f, text } }, shared strings resolved.
function cells( buf, part )
{
    const sst = ( ( unzipText( buf, "xl/sharedStrings.xml" ) || "" ).match( /<si>[\s\S]*?<\/si>/g ) || [] )
        .map( si => ( si.match( /<t\b[^>]*>[^<]*<\/t>/g ) || [] ).map( t => t.replace( /<[^>]*>/g, "" ) ).join( "" ) );
    const out = {};
    for( const m of ( unzipText( buf, part ) || "" ).matchAll( /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g ) )
    {
        const at = n => { const x = new RegExp( "\\b" + n + "=\"([^\"]*)\"" ).exec( m[ 1 ] ); return x ? x[ 1 ] : null; };
        const body = m[ 2 ] || "";
        const v = ( /<v>([^<]*)<\/v>/.exec( body ) || [] )[ 1 ] ?? null;
        const f = ( /<f\b[^>]*>([^<]*)<\/f>/.exec( body ) || [] )[ 1 ] ?? null;
        const is = ( body.match( /<t\b[^>]*>[^<]*<\/t>/g ) || [] ).map( t => t.replace( /<[^>]*>/g, "" ) ).join( "" );
        const t = at( "t" );
        out[ at( "r" ) ] = { t, s: at( "s" ), v, f, text: t === "s" ? sst[ +v ] : t === "inlineStr" ? is : t === "str" ? v : null };
    }
    return out;
}

// The font a cell's style uses: { bold, rgb }.
function fontOf( buf, styleIndex )
{
    const xml   = unzipText( buf, "xl/styles.xml" ) || "";
    const block = tag => ( new RegExp( "<" + tag + "\\b[^>]*>([\\s\\S]*?)</" + tag + ">" ).exec( xml ) || [] )[ 1 ] || "";
    const items = ( body, tag ) => body.match( new RegExp( "<" + tag + "\\b[^>]*?(?:/>|>[\\s\\S]*?</" + tag + ">)", "g" ) ) || [];
    const xf    = items( block( "cellXfs" ), "xf" )[ +( styleIndex || 0 ) ] || "";
    const font  = items( block( "fonts" ), "font" )[ +( ( /\bfontId="(\d+)"/.exec( xf ) || [] )[ 1 ] || 0 ) ] || "";
    return { bold: /<b\s*\/>|<b\s+val="(?:1|true)"/.test( font ), rgb: ( ( /<color\b[^>]*\brgb="([0-9A-Fa-f]{6,8})"/.exec( font ) || [] )[ 1 ] || "" ).slice( -6 ).toUpperCase() };
}

try
{
    section( "T1a-02 · CALC: AN .XLSX AS EXCEL MAKES IT, ONE CELL EDITED" );

    await c.open( "/nayive/calc/?file=" + F, "/nayive/calc/" );
    ok( await c.until( `${TEXT( 1, 1 )} === 'Título' && ${TEXT( 2, 1 )} === '2' && document.getElementById( 'fileLabel' ).textContent`, 20000 ),
        "roundtrip.xlsx is open on Datos", await c.evaluate( TEXT( 1, 1 ) ) );
    ok( bytesOnDisk( s, F ).equals( ORIG ), "opening it writes nothing" );

    await typeIn( 2, 6, "77" );                                         // F2, a cell nothing else uses
    ok( await c.until( "document.getElementById( 'lossyBackdrop' ).open", 20000 ), "the first save asks first (the loss gate)" );
    const listed = await c.evaluate( "[ ...document.querySelectorAll( '#lossyList li' ) ].map( li => li.textContent )" );
    const want   = await c.evaluate( "[ 'calc.lossyArray', 'calc.lossyExt' ].map( k => Ayni.t( k ) )" );
    ok( JSON.stringify( [ ...listed ].sort() ) === JSON.stringify( [ ...want ].sort() ),
        "it names exactly the array formula and the list from another sheet (x14) - not the theme colour, not the plain list", { listed, want } );
    ok( bytesOnDisk( s, F ).equals( ORIG ), "while it asks, the file is untouched" );

    await c.evaluate( "document.getElementById( 'lossyAnywayBtn' ).click(), true" );       // "Save anyway"
    ok( await disk( () => { const b = bytesOnDisk( s, F ); return b && ! b.equals( ORIG ); }, 20000 ), "\"Save anyway\" writes the file" );
    ok( await c.until( "document.getElementById( 'savedAt' ).dataset.state === 'saved'", 20000 ), "and the page says saved" );

    section( "WHAT THE FILE HOLDS NOW" );

    const saved = bytesOnDisk( s, F );
    const wb = unzipText( saved, "xl/workbook.xml" ) || "";
    ok( JSON.stringify( ( wb.match( /<sheet\b[^>]*\bname="[^"]*"/g ) || [] ).map( x => /name="([^"]*)"/.exec( x )[ 1 ] ) ) === '["Datos","Listas"]',
        "both sheets, in order", wb.slice( 0, 400 ) );
    const d = cells( saved, "xl/worksheets/sheet1.xml" );
    ok( d.F2 && d.F2.v === "77" && d.F2.t !== "s", "the edit: F2 = 77, a number", d.F2 );
    ok( [ [ "A2", "2" ], [ "A3", "4" ], [ "B2", "3" ], [ "B3", "5" ] ].every( ( [ a, v ] ) => d[ a ] && d[ a ].v === v ), "every other number as it was",
        { A2: d.A2, A3: d.A3, B2: d.B2, B3: d.B3 } );
    ok( [ [ "A1", "Título" ], [ "B1", "Cantidad" ], [ "C1", "Total" ], [ "D1", "¿Pagado?" ], [ "E1", "Color" ], [ "F1", "Precio" ], [ "D2", "sí" ], [ "E2", "rojo" ] ]
        .every( ( [ a, t ] ) => d[ a ] && d[ a ].text === t ), "every text as it was", d );
    ok( d.C2 && /^=?SUM\(A2:A3\*B2:B3\)$/i.test( d.C2.f || "" ), "the formula's text is kept (an ordinary one now: that much was named)", d.C2 );
    const l = cells( saved, "xl/worksheets/sheet2.xml" );
    ok( [ "rojo", "verde", "azul" ].every( ( t, i ) => l[ "A" + ( i + 1 ) ] && l[ "A" + ( i + 1 ) ].text === t ), "the other sheet, Listas, as it was", l );

    const sheet = unzipText( saved, "xl/worksheets/sheet1.xml" ) || "";
    const plain = ( /<dataValidations\b[\s\S]*?<\/dataValidations>/.exec( sheet ) || [ "" ] )[ 0 ];
    ok( /type="list"/.test( plain ) && /sqref="D2:D3"/.test( plain ) && /(?:"|&quot;)sí,no(?:"|&quot;)/.test( plain ), "the plain list (D2:D3, \"sí,no\") is kept", plain || sheet.slice( 0, 600 ) );

    const font = fontOf( saved, d.A1 && d.A1.s );
    ok( font.rgb === ACCENT1, "A1's theme colour (accent1) is kept, as RGB " + ACCENT1, font );
    ok( font.bold, "and A1 is still bold", font );

    section( "CALC OPENS WHAT IT SAVED" );

    await c.send( "Page.navigate", { url: "about:blank" } );
    await c.until( "location.href === 'about:blank'" );
    await c.open( "/nayive/calc/?file=" + F, "/nayive/calc/" );
    ok( await c.until( `${TEXT( 1, 1 )} === 'Título' && ${TEXT( 2, 6 )} === '77'`, 20000 ), "the edit is on screen", await c.evaluate( TEXT( 2, 6 ) ) );
    ok( bytesOnDisk( s, F ).equals( saved ), "opening it again writes nothing" );
}
catch( e ) { ok( false, "the test itself threw", String( e && e.stack || e ) ); }

const ex = c.logs.filter( l => /^EXCEPTION/.test( l ) );
ok( ex.length === 0, "no exception in the page", ex );
await done( c, s );
