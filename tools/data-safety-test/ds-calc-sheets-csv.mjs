// ds-calc-sheets-csv.mjs - Calc, what reaches the FILE when rows move and
// when a .csv is saved (audit 2026-11-27, C4-02 and C4-01):
//   - a row in or out of Hoja1 moves Hoja2's formulas that point at it and
//     the workbook's names (grid.js, followMovedLines / shiftNamedRefs), and
//     Ctrl+Z puts them back - also after a removal saved as #REF!;
//   - a sheet with a table refuses the insert (grid.js, keptLines): the file
//     is not touched;
//   - a .csv keeps every number whole, and through its format (codec.js,
//     csvNumber): no 45672 for a date, no 1.23457E+11.
import { server, browser, ok, section, done, sleep } from "./lib.mjs";
import { put, bytesOnDisk, unzipText, zip } from "./office-lib.mjs";

const NS  = "http://schemas.openxmlformats.org";
const REL = NS + "/officeDocument/2006/relationships";

// A workbook of `sheets` ([ { name, xml } ], xml = what goes inside <worksheet>),
// `names` (<definedNames>…), and `more` parts as they are.
function book( sheets, names = "", more = {} )
{
    const files = {
        "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="${NS}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
            sheets.map( ( s, i ) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` ).join( "" ) + `</Types>`,
        "_rels/.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS}/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
        "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="${NS}/spreadsheetml/2006/main" xmlns:r="${REL}"><sheets>` +
            sheets.map( ( s, i ) => `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>` ).join( "" ) + `</sheets>${names}</workbook>`,
        "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${NS}/package/2006/relationships">` +
            sheets.map( ( s, i ) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>` ).join( "" ) + `</Relationships>`
    };
    sheets.forEach( ( s, i ) => { files[ `xl/worksheets/sheet${i + 1}.xml` ] = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="${NS}/spreadsheetml/2006/main" xmlns:r="${REL}">${s.xml}</worksheet>`; } );
    return zip( Object.assign( files, more ) );
}

const HOJA1 = `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c></row><row r="5"><c r="B5"><v>10</v></c></row><row r="6"><c r="B6"><v>20</v></c></row></sheetData>`;
const HOJA2 = `<sheetData><row r="1"><c r="A1"><f>Hoja1!B5</f><v>10</v></c></row><row r="2"><c r="A2"><f>SUM(Hoja1!B5:B6)</f><v>30</v></c></row><row r="3"><c r="A3"><f>A1+1</f><v>11</v></c></row></sheetData>`;
const TWO   = book( [ { name: "Hoja1", xml: HOJA1 }, { name: "Hoja2", xml: HOJA2 } ],
                    `<definedNames><definedName name="Total">Hoja1!$B$5:$B$6</definedName></definedNames>` );

// Hoja1 carries a table (a part Calc keeps verbatim and cannot move).
const KEPT  = book( [ { name: "Hoja1", xml: HOJA1 + `<tableParts count="1"><tablePart r:id="rT"/></tableParts>` } ], "", {
    "xl/worksheets/_rels/sheet1.xml.rels": `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="${NS}/package/2006/relationships"><Relationship Id="rT" Type="${REL}/table" Target="../tables/table1.xml"/></Relationships>`,
    "xl/tables/table1.xml": `<?xml version="1.0" encoding="UTF-8"?><table xmlns="${NS}/spreadsheetml/2006/main" id="1" name="T1" displayName="T1" ref="A1:B6"><tableColumns count="2"><tableColumn id="1" name="x"/><tableColumn id="2" name="y"/></tableColumns></table>`
} );

const s = await server();
put( s, "files/two.xlsx", TWO );
put( s, "files/kept.xlsx", KEPT );
put( s, "files/t.csv", "a,b,c\n1,2,3\n" );
const c = await browser( s );

const G    = "( await import('/nayive/calc/grid.js') )";
const page = js => c.evaluate( `( async () => { const g = ${G}; ${js} } )()` );
const undo = () => page( "g.table.getPlugin( 'undoRedo' ).undo(); return true;" );
const TOLD = key => `( window.__toasts || [] ).some( function ( t ) { return t.indexOf( Ayni.t( '${key}' ) ) !== -1; } )`;

async function openSheet( rel )
{
    await c.open( "/nayive/calc/?file=" + rel, "/nayive/calc/" );
    const up = await c.until( "document.getElementById('nameBox').value === 'A1' && !! document.querySelector('#gridHost .ht_master tbody tr td')", 20000 );
    await c.evaluate( `( async () => { window.__g = ${G}; return true; } )()` );     // until() below reads it plainly
    return up;
}

// The formulas of Hoja2 and the workbook's names, as the file on disk has them.
function inFile()
{
    const b = bytesOnDisk( s, "files/two.xlsx" );
    const sheet = b && unzipText( b, "xl/worksheets/sheet2.xml" ) || "";
    const wb    = b && unzipText( b, "xl/workbook.xml" ) || "";
    return { f: ( sheet.match( /<f>[^<]*<\/f>/g ) || [] ).map( x => x.slice( 3, -4 ) ),
             names: ( wb.match( /<definedName\b[^>]*>[^<]*<\/definedName>/g ) || [] ).map( x => x.replace( /<[^>]*>/g, "" ) ) };
}

// Waits until the file says `want` (and the page says saved), then gives what it says.
async function fileSays( want )
{
    let now = inFile();
    for( let i = 0; i < 100 && JSON.stringify( now ) !== JSON.stringify( want ); i++ ) { await sleep( 200 ); now = inFile(); }
    await c.until( "document.getElementById( 'savedAt' ).dataset.state === 'saved'" );
    return now;
}

try
{
    section( "C4-02 · A ROW IN OR OUT OF HOJA1 MOVES HOJA2'S FORMULAS AND THE NAMES" );

    ok( await openSheet( "files/two.xlsx" ), "two.xlsx is open on Hoja1" );

    await page( "g.table.alter( 'insert_row_above', 0, 1 ); return true;" );
    let want = { f: [ "Hoja1!B6", "SUM(Hoja1!B6:B7)", "A1+1" ], names: [ "Hoja1!$B$6:$B$7" ] };
    let got  = await fileSays( want );
    ok( JSON.stringify( got ) === JSON.stringify( want ), "a row above row 1: the file has =Hoja1!B6, SUM(B6:B7), A1+1 untouched, Total = $B$6:$B$7", got );

    await undo();
    want = { f: [ "Hoja1!B5", "SUM(Hoja1!B5:B6)", "A1+1" ], names: [ "Hoja1!$B$5:$B$6" ] };
    got  = await fileSays( want );
    ok( JSON.stringify( got ) === JSON.stringify( want ), "Ctrl+Z: the file is back to B5 and $B$5:$B$6", got );

    await page( "g.table.alter( 'remove_row', 4, 1 ); return true;" );            // row 5: B5
    want = { f: [ "#REF!", "SUM(Hoja1!B5:B5)", "A1+1" ], names: [ "Hoja1!$B$5:$B$5" ] };
    got  = await fileSays( want );
    ok( JSON.stringify( got ) === JSON.stringify( want ), "row 5 removed: the formula on it is #REF! in the file, the sum and the name shrink", got );

    await undo();
    want = { f: [ "Hoja1!B5", "SUM(Hoja1!B5:B6)", "A1+1" ], names: [ "Hoja1!$B$5:$B$6" ] };
    got  = await fileSays( want );
    ok( JSON.stringify( got ) === JSON.stringify( want ), "Ctrl+Z of the removal, after the #REF! was saved: B5 is back in the file", got );

    // Insert, go to Hoja2 (the grid then shows the engine's copy), back, reopen.
    await page( "g.table.alter( 'insert_row_above', 0, 1 ); return true;" );
    await page( "g.switchToSheet( 1 ); return true;" );
    ok( await c.until( "window.__g.table.getSourceDataAtCell( 0, 0 ) === '=Hoja1!B6' && window.__g.table.getDataAtCell( 0, 0 ) === 10" ), "on Hoja2: =Hoja1!B6, showing 10" );
    await page( "g.switchToSheet( 0 ); return true;" );
    want = { f: [ "Hoja1!B6", "SUM(Hoja1!B6:B7)", "A1+1" ], names: [ "Hoja1!$B$6:$B$7" ] };
    got  = await fileSays( want );
    ok( JSON.stringify( got ) === JSON.stringify( want ), "back on Hoja1, the file says B6", got );
    ok( await openSheet( "files/two.xlsx" ), "two.xlsx opens again" );
    await page( "g.switchToSheet( 1 ); return true;" );
    ok( await c.until( "window.__g.table.getSourceDataAtCell( 0, 0 ) === '=Hoja1!B6' && window.__g.table.getDataAtCell( 0, 0 ) === 10" ), "reopened, Hoja2 still reads =Hoja1!B6 = 10" );

    section( "C4-02 · A SHEET WITH A TABLE REFUSES ROWS IN AND OUT" );

    const kept = bytesOnDisk( s, "files/kept.xlsx" );
    ok( await openSheet( "files/kept.xlsx" ), "kept.xlsx is open (its table on Hoja1)" );
    await c.evaluate( "( window.__toasts = [] ), true" );
    const moved = await page( `const r = g.table.countRows(), k = g.table.countCols();
        g.table.alter( 'insert_row_above', 1, 1 ); g.table.alter( 'remove_row', 0, 1 ); g.table.alter( 'insert_col_start', 0, 1 );
        return [ g.table.countRows() - r, g.table.countCols() - k, g.table.getSourceDataAtCell( 4, 1 ) ];` );
    ok( JSON.stringify( moved ) === JSON.stringify( [ 0, 0, 10 ] ), "no row or column went in or out: B5 is still 10", moved );
    ok( await c.until( TOLD( "calc.linesKept" ) ), "a toast says why" );
    await sleep( 4000 );                                                        // past the autosave's wait: nothing to write
    ok( bytesOnDisk( s, "files/kept.xlsx" ).equals( kept ), "kept.xlsx on disk is untouched" );

    section( "C4-01 · A .CSV KEEPS EVERY NUMBER, THROUGH ITS FORMAT" );

    ok( await openSheet( "files/t.csv" ), "t.csv is open" );
    await page( `g.activeSheet.cellStyles.E3 = { numFmt: '0.00%' };
        g.activeSheet.cellStyles.F3 = { numFmt: '#,##0.00' };
        g.activeSheet.cellStyles.G3 = { numFmt: 'm/d/yy' };
        g.table.setDataAtCell( [ [ 2, 0, '2025-01-15' ], [ 2, 1, '123456789012' ], [ 2, 2, '1234.56789012' ], [ 2, 3, '-32.5' ],
                                 [ 2, 4, '0.15' ], [ 2, 5, '1234.5' ], [ 2, 6, '45672' ] ], 'edit' );
        return true;` );
    const csvWant = 'a,b,c\n1,2,3\n2025-01-15,123456789012,1234.56789012,-32.5,15.00%,"1,234.50",01/15/2025\n';
    let csv = null;
    for( let i = 0; i < 100 && csv !== csvWant; i++ ) { await sleep( 200 ); csv = ( bytesOnDisk( s, "files/t.csv" ) || "" ).toString(); }
    ok( csv === csvWant, "the file: the date as a date, 123456789012 whole, 1234.56789012 whole, -32.5 with no apostrophe, 15.00%, \"1,234.50\", the short date", csv );
    ok( await c.until( "document.getElementById( 'savedAt' ).dataset.state === 'saved'" ), "the page says saved" );

    ok( await openSheet( "files/t.csv" ), "t.csv opens again" );
    const back = await page( "return JSON.stringify( g.table.getSourceData()[ 2 ].slice( 0, 4 ) );" );
    ok( back === JSON.stringify( [ "2025-01-15", 123456789012, 1234.56789012, -32.5 ] ), "the plain numbers come back as the same numbers", back );
}
catch( e ) { console.log( e ); ok( false, "threw: " + e.message ); }
finally { await done( c, s ); }
