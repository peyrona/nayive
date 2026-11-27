// make-office.mjs - writes the two small office files the round-trip tests
// open (ds-write-roundtrip.mjs, ds-calc-roundtrip.mjs), made for them by hand:
//
//   node tools/data-safety-test/fixtures/make-office.mjs
//
// roundtrip.docx - "Normal" only, as files from outside Word come (Write adds
//     Heading 1-3 on opening: docx-patch.js), a numbered list, bold, docProps.
// roundtrip.xlsx - two sheets: a cell whose font colour is a THEME colour
//     (accent1 = 1F6FB2, own theme1.xml), a plain list validation (Calc keeps
//     it), a list validation taken from the other sheet (Excel's x14 block in
//     <extLst>: Calc warns, calc.lossyExt) and an array formula (calc.lossyArray).
//
// Deflated, like Word's and Excel's own, with a fixed date in every entry:
// the bytes only change when this script does. Not a test (run.mjs runs
// ds-*.mjs beside it, never this folder).
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const HERE = path.dirname( new URL( import.meta.url ).pathname );
const DOS_DATE = ( ( 2026 - 1980 ) << 9 ) | ( 1 << 5 ) | 1;     // 2026-01-01, 00:00

function zip( files )
{
    const locals = [], centrals = [];
    let off = 0;
    for( const [ name, text ] of Object.entries( files ) )
    {
        const data = Buffer.from( text );
        const comp = zlib.deflateRawSync( data, { level: 9 } );
        const nm   = Buffer.from( name );
        const crc  = zlib.crc32( data );
        const lh = Buffer.alloc( 30 );
        lh.writeUInt32LE( 0x04034b50, 0 ); lh.writeUInt16LE( 20, 4 ); lh.writeUInt16LE( 0x0800, 6 ); lh.writeUInt16LE( 8, 8 );
        lh.writeUInt16LE( 0, 10 ); lh.writeUInt16LE( DOS_DATE, 12 ); lh.writeUInt32LE( crc, 14 ); lh.writeUInt32LE( comp.length, 18 );
        lh.writeUInt32LE( data.length, 22 ); lh.writeUInt16LE( nm.length, 26 ); lh.writeUInt16LE( 0, 28 );
        const ch = Buffer.alloc( 46 );
        ch.writeUInt32LE( 0x02014b50, 0 ); ch.writeUInt16LE( 20, 4 ); ch.writeUInt16LE( 20, 6 ); ch.writeUInt16LE( 0x0800, 8 );
        ch.writeUInt16LE( 8, 10 ); ch.writeUInt16LE( 0, 12 ); ch.writeUInt16LE( DOS_DATE, 14 ); ch.writeUInt32LE( crc, 16 );
        ch.writeUInt32LE( comp.length, 20 ); ch.writeUInt32LE( data.length, 24 ); ch.writeUInt16LE( nm.length, 28 ); ch.writeUInt32LE( off, 42 );
        locals.push( lh, nm, comp );
        centrals.push( ch, nm );
        off += 30 + nm.length + comp.length;
    }
    const cd  = Buffer.concat( centrals );
    const end = Buffer.alloc( 22 );
    end.writeUInt32LE( 0x06054b50, 0 ); end.writeUInt16LE( centrals.length / 2, 8 ); end.writeUInt16LE( centrals.length / 2, 10 );
    end.writeUInt32LE( cd.length, 12 ); end.writeUInt32LE( off, 16 );
    return Buffer.concat( [ ...locals, cd, end ] );
}

const XML  = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`;
const OPC  = "http://schemas.openxmlformats.org";
const REL  = `${OPC}/officeDocument/2006/relationships`;
const PROPS = {
    "docProps/core.xml": XML + `<cp:coreProperties xmlns:cp="${OPC}/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">` +
        `<dc:title>Ida y vuelta</dc:title><dc:creator>ds-test</dc:creator><cp:lastModifiedBy>ds-test</cp:lastModifiedBy>` +
        `<dcterms:created xsi:type="dcterms:W3CDTF">2026-01-01T00:00:00Z</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">2026-01-01T00:00:00Z</dcterms:modified></cp:coreProperties>`,
    "docProps/app.xml": XML + `<Properties xmlns="${OPC}/officeDocument/2006/extended-properties"><Application>ds-test</Application></Properties>`
};
const PROPS_TYPES = `<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>` +
                    `<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>`;
const PROPS_RELS  = `<Relationship Id="rId2" Type="${OPC}/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>` +
                    `<Relationship Id="rId3" Type="${REL}/extended-properties" Target="docProps/app.xml"/>`;

//------------------------------------------------------------------------//
// roundtrip.docx

const W = `${OPC}/wordprocessingml/2006/main`;
const item = text => `<w:p><w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
const DOCX = {
    "[Content_Types].xml": XML + `<Types xmlns="${OPC}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
        `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
        `<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>` + PROPS_TYPES + `</Types>`,
    "_rels/.rels": XML + `<Relationships xmlns="${OPC}/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/>${PROPS_RELS}</Relationships>`,
    "word/_rels/document.xml.rels": XML + `<Relationships xmlns="${OPC}/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${REL}/numbering" Target="numbering.xml"/></Relationships>`,
    "word/document.xml": XML + `<w:document xmlns:w="${W}" xmlns:r="${REL}"><w:body>` +
        `<w:p><w:r><w:t>Primera línea del documento.</w:t></w:r></w:p>` +
        item( "Uno" ) + item( "Dos" ) +
        `<w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Texto en negrita</w:t></w:r><w:r><w:t xml:space="preserve"> y normal.</w:t></w:r></w:p>` +
        `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1417" w:right="1701" w:bottom="1417" w:left="1701" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>` +
        `</w:body></w:document>`,
    "word/styles.xml": XML + `<w:styles xmlns:w="${W}">` +
        `<w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="22"/><w:lang w:val="es-ES"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>` +
        `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>` +
        `<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/><w:uiPriority w:val="1"/><w:semiHidden/></w:style>` +
        `<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="34"/><w:qFormat/><w:pPr><w:ind w:left="720"/></w:pPr></w:style>` +
        `</w:styles>`,
    "word/numbering.xml": XML + `<w:numbering xmlns:w="${W}">` +
        `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum>` +
        `<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`,
    ...PROPS
};

//------------------------------------------------------------------------//
// roundtrip.xlsx

const S   = `${OPC}/spreadsheetml/2006/main`;
const X14 = "http://schemas.microsoft.com/office/spreadsheetml/2009/9/main";
const XM  = "http://schemas.microsoft.com/office/excel/2006/main";
const A   = `${OPC}/drawingml/2006/main`;
const STRINGS = [ "Título", "Cantidad", "Precio", "Total", "¿Pagado?", "Color", "sí", "rojo", "verde", "azul" ];
const str = ( r, i, s ) => `<c r="${r}"${s ? ` s="${s}"` : ""} t="s"><v>${i}</v></c>`;
const num = ( r, v ) => `<c r="${r}"><v>${v}</v></c>`;
const clr = ( n, hex ) => `<a:${n}><a:srgbClr val="${hex}"/></a:${n}>`;
const fill = `<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>`;
const line = `<a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>`;
const XLSX = {
    "[Content_Types].xml": XML + `<Types xmlns="${OPC}/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>` +
        `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
        `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
        `<Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
        `<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>` +
        `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
        `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>` + PROPS_TYPES + `</Types>`,
    "_rels/.rels": XML + `<Relationships xmlns="${OPC}/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/>${PROPS_RELS}</Relationships>`,
    "xl/workbook.xml": XML + `<workbook xmlns="${S}" xmlns:r="${REL}"><sheets><sheet name="Datos" sheetId="1" r:id="rId1"/><sheet name="Listas" sheetId="2" r:id="rId2"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": XML + `<Relationships xmlns="${OPC}/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="${REL}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${REL}/worksheet" Target="worksheets/sheet2.xml"/>` +
        `<Relationship Id="rId3" Type="${REL}/theme" Target="theme/theme1.xml"/><Relationship Id="rId4" Type="${REL}/styles" Target="styles.xml"/>` +
        `<Relationship Id="rId5" Type="${REL}/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
    // Datos: A1 in the theme colour; C2 = {=SUM(A2:A3*B2:B3)} = 2*3 + 4*5;
    // D2:D3 a plain list ("sí,no"), E2:E3 a list from Listas (the x14 block).
    "xl/worksheets/sheet1.xml": XML + `<worksheet xmlns="${S}" xmlns:r="${REL}" xmlns:x14="${X14}" xmlns:xm="${XM}"><dimension ref="A1:F3"/><sheetData>` +
        `<row r="1">${str( "A1", 0, 1 )}${str( "B1", 1 )}${str( "C1", 3 )}${str( "D1", 4 )}${str( "E1", 5 )}${str( "F1", 2 )}</row>` +
        `<row r="2">${num( "A2", 2 )}${num( "B2", 3 )}<c r="C2"><f t="array" ref="C2">SUM(A2:A3*B2:B3)</f><v>26</v></c>${str( "D2", 6 )}${str( "E2", 7 )}</row>` +
        `<row r="3">${num( "A3", 4 )}${num( "B3", 5 )}</row>` +
        `</sheetData>` +
        `<dataValidations count="1"><dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1" sqref="D2:D3"><formula1>"sí,no"</formula1></dataValidation></dataValidations>` +
        `<extLst><ext uri="{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}"><x14:dataValidations count="1"><x14:dataValidation type="list" allowBlank="1" showInputMessage="1" showErrorMessage="1">` +
        `<x14:formula1><xm:f>Listas!$A$1:$A$3</xm:f></x14:formula1><xm:sqref>E2:E3</xm:sqref></x14:dataValidation></x14:dataValidations></ext></extLst></worksheet>`,
    "xl/worksheets/sheet2.xml": XML + `<worksheet xmlns="${S}" xmlns:r="${REL}"><dimension ref="A1:A3"/><sheetData>` +
        `<row r="1">${str( "A1", 7 )}</row><row r="2">${str( "A2", 8 )}</row><row r="3">${str( "A3", 9 )}</row></sheetData></worksheet>`,
    "xl/sharedStrings.xml": XML + `<sst xmlns="${S}" count="${STRINGS.length + 2}" uniqueCount="${STRINGS.length}">` + STRINGS.map( t => `<si><t>${t}</t></si>` ).join( "" ) + `</sst>`,
    // Font 1 (A1): bold, theme colour 4 = accent1. Font 0: theme 1 = plain text.
    "xl/styles.xml": XML + `<styleSheet xmlns="${S}">` +
        `<fonts count="2"><font><sz val="11"/><color theme="1"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font>` +
        `<font><b/><sz val="11"/><color theme="4"/><name val="Calibri"/><family val="2"/><scheme val="minor"/></font></fonts>` +
        `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>` +
        `<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>` +
        `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
        `<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs>` +
        `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    "xl/theme/theme1.xml": XML + `<a:theme xmlns:a="${A}" name="ds-test"><a:themeElements>` +
        `<a:clrScheme name="ds-test"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>` +
        clr( "dk2", "44546A" ) + clr( "lt2", "E7E6E6" ) + clr( "accent1", "1F6FB2" ) + clr( "accent2", "ED7D31" ) + clr( "accent3", "A5A5A5" ) +
        clr( "accent4", "FFC000" ) + clr( "accent5", "5B9BD5" ) + clr( "accent6", "70AD47" ) + clr( "hlink", "0563C1" ) + clr( "folHlink", "954F72" ) + `</a:clrScheme>` +
        `<a:fontScheme name="ds-test"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>` +
        `<a:fmtScheme name="ds-test"><a:fillStyleLst>${fill}${fill}${fill}</a:fillStyleLst><a:lnStyleLst>${line}${line}${line}</a:lnStyleLst>` +
        `<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>` +
        `<a:bgFillStyleLst>${fill}${fill}${fill}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`,
    ...PROPS
};

fs.writeFileSync( path.join( HERE, "roundtrip.docx" ), zip( DOCX ) );
fs.writeFileSync( path.join( HERE, "roundtrip.xlsx" ), zip( XLSX ) );
console.log( "fixtures/roundtrip.docx, fixtures/roundtrip.xlsx written" );
