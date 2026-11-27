// run.mjs - the eMail app in a real (headless) browser, against a real
// Nayive built from server/go with a mail account on an in-memory IMAP
// server (TestMailE2EServe in server/go/mail_e2e_test.go). See README.md.
//
//   node tools/email-test/run.mjs
//
// Needs Go (GO=/path/to/go, default ~/sdk/go1.27.1/bin/go) and Chromium.
// Nothing of the real store/ is touched; screenshots go to a temp folder.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { browser, attach } from "../cdp.mjs";

const HERE = path.dirname( new URL( import.meta.url ).pathname );
const REPO = path.resolve( HERE, "../.." );
const GO   = process.env.GO || path.join( os.homedir(), "sdk/go1.27.1/bin/go" );

let pass = 0, fail = 0;
// the writer's text: Squire's box takes HTML; a change reaches it by its
// MutationObserver (a moment later, hence the pause); read back as plain text
const TYPE = html => `( async () => { document.getElementById('cText').innerHTML = ${ JSON.stringify( html ) }; await new Promise( r => setTimeout( r, 80 ) ); } )()`;
const TEXT = "NayiveMail.composeText()";
function ok( cond, what, extra ) { if( cond ) { pass++; console.log( "  ok  " + what ); } else { fail++; console.log( "  FAIL " + what + ( extra !== undefined ? "  -> " + JSON.stringify( extra ) : "" ) ); } }
const sleep = ms => new Promise( r => setTimeout( r, ms ) );

// ---------------------------------------------------------------------------
// the server: TestMailE2EServe on a free port, until the stop file appears
const PORT = await new Promise( res => { const s = net.createServer(); s.listen( 0, "127.0.0.1", () => { const p = s.address().port; s.close( () => res( p ) ); } ); } );
const BASE = `http://127.0.0.1:${PORT}`;
const TMP  = fs.mkdtempSync( path.join( os.tmpdir(), "email-test-" ) );
const STOP = path.join( TMP, "stop" );
const SHOTS = path.join( TMP, "shots" );
fs.mkdirSync( SHOTS );
const server = spawn( GO, [ "test", "-v", "-count=1", "-timeout", "20m", "-run", "^TestMailE2EServe$", "." ],
                      { cwd: path.join( REPO, "server/go" ), env: { ...process.env, NAYIVE_MAIL_E2E: "127.0.0.1:" + PORT, NAYIVE_MAIL_E2E_STOP: STOP },
                        stdio: [ "ignore", "pipe", "inherit" ] } );
await new Promise( ( res, rej ) =>
{
    let buf = "";
    const t = setTimeout( () => rej( new Error( "the test server did not start: " + buf ) ), 180000 );
    server.stdout.on( "data", d => { buf += d; if( buf.includes( "E2E READY" ) ) { clearTimeout( t ); res(); } } );
    server.on( "exit", code => rej( new Error( "the test server stopped: " + code + " " + buf ) ) );
} );

function cleanup()
{
    try { fs.writeFileSync( STOP, "" ); } catch {}
    setTimeout( () => { try { server.kill(); } catch {} }, 1500 );
}

const MOUSE = [ "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4" ];
async function launch()
{
    const b = await browser( MOUSE );
    const list = await ( await fetch( `http://127.0.0.1:${b.port}/json` ) ).json();
    const c = await attach( list.find( t => t.type === "page" ).webSocketDebuggerUrl );
    c.kill = b.kill;
    c.port = b.port;
    return c;
}
async function waitFor( c, expr, ms = 15000 )
{
    const end = Date.now() + ms;
    while( Date.now() < end ) { try { if( await c.evaluate( "!!(" + expr + ")" ) ) return true; } catch {} await sleep( 100 ); }
    return false;
}
async function nav( c, url, pathWant )
{
    await c.send( "Page.navigate", { url } );
    await waitFor( c, `location.pathname === ${JSON.stringify( pathWant )} && document.readyState === 'complete'` );
}
async function shot( c, name )
{
    const r = await c.send( "Page.captureScreenshot", { format: "png" } );
    fs.writeFileSync( `${SHOTS}/${name}.png`, Buffer.from( r.result.data, "base64" ) );
}
const get = async p => ( await fetch( BASE + p ) ).json();
const TOASTS = `window.__toasts = []; new MutationObserver( ms => ms.forEach( m => m.addedNodes.forEach( n => { if( n.nodeType === 1 && n.matches( '#ayni-toasts > .toast:not(.progress)' ) ) window.__toasts.push( n.querySelector( 'p' ).firstChild.textContent ); } ) ) ).observe( document.body, { childList: true, subtree: true } ); true`;
const lastToast = c => c.evaluate( "window.__toasts[ window.__toasts.length - 1 ] || ''" );

async function openMail( c, extra = "" )
{
    await nav( c, `${BASE}/nayive/email/index.html${extra}`, "/nayive/email/index.html" );
    const up = await waitFor( c, "document.getElementById('app').style.display !== 'none' && document.querySelectorAll('#list .mail-row').length > 0" );
    await c.evaluate( TOASTS );
    return up;
}
const row = subject => `[...document.querySelectorAll('#list .mail-row')].find( r => r.querySelector('.subj span').textContent === ${JSON.stringify( subject )} )`;
// the item browser: a click picks a row, a double-click opens it
const OPEN = subject => row( subject ) + ".dispatchEvent( new MouseEvent( 'dblclick', { bubbles: true } ) )";

const c = await launch();
try
{
    await c.send( "Network.enable" );
    await c.send( "Network.setBypassServiceWorker", { bypass: true } );
    await c.send( "Emulation.setDeviceMetricsOverride", { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false } );
    await nav( c, `${BASE}/nayive/login.html`, "/nayive/login.html" );
    await c.evaluate( `localStorage.setItem('balata-coach-seen','1'); localStorage.setItem('nayive-install-snooze','never');
        ['launcher','email','chat'].forEach( a => localStorage.setItem('balata-intro-dismiss:' + a, '1') ); localStorage.setItem('nayive-sos-tip','1');
        localStorage.setItem('ayni-lang','es');
        fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({user:'ana',password:'abc'})}).then(r=>r.status)` );

    console.log( "BOOT" );
    ok( await openMail( c ), "eMail opens with the account's Inbox" );
    await shot( c, "01-inbox" );
    // the tree: each tray's badge is how many are not read, its tooltip says that and the total
    const trays = await c.evaluate( `[...document.querySelectorAll('#tree [role=treeitem]')].filter( r => ! /^(labels|l:)/.test( r.dataset.id ) )
        .map( r => r.dataset.id + '=' + ( ( r.querySelector('.count') || {} ).textContent || '0' ) + '/' + ( ( ( r.firstElementChild.dataset.tip || '' ).match( /(\\d+)\\D+(\\d+)/ ) || [] )[ 2 ] || '?' ) )` );
    ok( trays.length === 5 && trays.every( t => /=\d+\/\d+$/.test( t ) ), "every tray shows not read (badge) / all (tooltip)", trays );
    const srv = await c.evaluate( "fetch('/api/mail/' + encodeURIComponent( NayiveMail.S.acct ) + '/trays').then( r => r.json() ).then( j => j.trays.find( t => t.role === 'inbox' ) )" );
    ok( trays.includes( `inbox=${srv.unread}/${srv.total}` ) && srv.total > 0, "the Inbox's numbers are the server's", { trays, srv } );
    await c.send( "Emulation.setDeviceMetricsOverride", { width: 400, height: 800, deviceScaleFactor: 1, mobile: true } );
    await sleep( 300 );
    ok( await c.evaluate( "document.documentElement.scrollWidth <= innerWidth && getComputedStyle( document.getElementById('treeBtn') ).display !== 'none'" ), "phone: no side scroll; the trays slide in from the folder button" );
    await shot( c, "01b-trays-phone" );
    await c.send( "Emulation.setDeviceMetricsOverride", { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false } );

    // -----------------------------------------------------------------------
    console.log( "THE CLIP (Chat's panel)" );
    await c.evaluate( "document.getElementById('composeBtn').click(); true" );
    await waitFor( c, "!document.getElementById('composeView').hidden" );
    ok( await c.evaluate( "!document.getElementById('cDrive')" ), "no folder button any more" );
    ok( await c.evaluate( "document.getElementById('cTo').placeholder === 'Una o más direcciones, separadas por comas'" ), "To says more than one address fits",
        await c.evaluate( "document.getElementById('cTo').placeholder" ) );
    ok( await c.evaluate( "document.getElementById('cAttach').dataset.tip === 'Adjuntar'" ), "the clip's tooltip is 'Adjuntar'",
        await c.evaluate( "document.getElementById('cAttach').title" ) );
    await c.evaluate( "document.getElementById('cAttach').click(); true" );
    const panel = await c.evaluate( `( () => { const p = document.querySelector('.attach.mail-attach'); if( ! p ) return null;
        const b = p.querySelectorAll('.att'), cs = getComputedStyle( p ), ai = getComputedStyle( b[0].querySelector('.ai') );
        const r = p.getBoundingClientRect(), clip = document.getElementById('cAttach').getBoundingClientRect();
        return { n: b.length, labels: [...b].map( x => x.textContent.trim() ), colors: [...b].map( x => getComputedStyle( x.querySelector('.ai') ).backgroundColor ),
                 display: cs.display, cols: cs.gridTemplateColumns.split(' ').length, ai: ai.width + 'x' + ai.height, round: ai.borderRadius,
                 under: r.top >= clip.bottom && r.top - clip.bottom < 20, inside: r.left >= 0 && r.right <= innerWidth }; } )()` );
    ok( panel && panel.n === 3 && panel.labels.join( "|" ) === "Doc. local|Doc. de Nayive|Galería", "the panel: this device, Nayive, gallery", panel );
    ok( panel && panel.display === "grid" && panel.cols === 3 && panel.ai === "54px x 54px".replace( / x /, "x" ) && panel.round === "50%", "Chat's look: 3 columns, round 54px buttons", panel );
    ok( panel && new Set( panel.colors ).size === 3, "each choice its own colour", panel && panel.colors );
    ok( await c.evaluate( "!! document.querySelector( '#i-nayive image' ) && !! document.querySelector( '.attach .att[data-c=\"0\"] .ai use' )" ), "the Nayive tile draws the real logo" );
    ok( panel && panel.under && panel.inside, "under the clip, on screen", panel );
    await shot( c, "02-clip-panel" );
    await c.evaluate( "document.body.click(); true" );
    ok( await c.evaluate( "!document.querySelector('.attach.mail-attach')" ), "a tap elsewhere closes it" );
    await c.evaluate( "document.getElementById('cAttach').click(); true" );
    await c.send( "Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 } );
    ok( await c.evaluate( "!document.querySelector('.attach.mail-attach') && !document.getElementById('composeView').hidden" ), "Escape closes it (the writer stays)" );
    // Doc. de Nayive: the file picker, and the file goes on the message
    await c.evaluate( "document.getElementById('cAttach').click(); [...document.querySelectorAll('.attach .att')][1].click(); true" );
    ok( await waitFor( c, "document.querySelector('dialog.panel[open]')" ), "Doc. de Nayive opens Nayive's file picker" );
    await shot( c, "03-nayive-picker" );
    await waitFor( c, "[...document.querySelectorAll('dialog.panel[open] .fp-row')].some( r => /Docs/.test( r.textContent ) )" );
    await c.evaluate( "[...document.querySelectorAll('dialog.panel[open] .fp-row')].find( r => /Docs/.test( r.textContent ) ).click(); true" );
    await waitFor( c, "[...document.querySelectorAll('dialog.panel[open] .fp-row')].some( r => /nota\\.txt/.test( r.textContent ) )" );
    await c.evaluate( "[...document.querySelectorAll('dialog.panel[open] .fp-row')].find( r => /nota\\.txt/.test( r.textContent ) ).dispatchEvent( new MouseEvent( 'dblclick', { bubbles: true } ) ); true" );
    ok( await waitFor( c, "/nota\\.txt/.test( document.getElementById('cFiles').textContent )", 5000 ), "the Nayive file is on the message",
        await c.evaluate( "document.getElementById('cFiles').textContent + ' | ' + ( document.querySelector('dialog.panel[open]') ? document.querySelector('dialog.panel[open]').textContent.slice( 0, 200 ) : '' )" ) );
    // Galería: a file input for pictures
    await c.evaluate( `window.__clicked = null; ( () => { const i = document.getElementById('cFileInput'); i.click = function () { window.__clicked = i.accept; }; } )(); true` );
    await c.evaluate( "document.getElementById('cAttach').click(); [...document.querySelectorAll('.attach .att')][2].click(); true" );
    ok( await c.evaluate( "window.__clicked === 'image/*'" ), "Galería asks for pictures" );
    // ...and they go through the photo step (AyniPhoto.review; the OCR stubbed):
    // after Read text, Text puts the text in the mail and attaches nothing
    const textWas = await c.evaluate( "document.getElementById('cText').innerHTML" );
    await c.evaluate( `NayiveUI.ocr = () => ( { langs: [ "es" ], lang: "es", setLang() {}, recognize: async () => ( { text: "Alquilo piso", truncated: false } ) } );
        ( async () => { const cv = document.createElement( "canvas" ); cv.width = 60; cv.height = 40;
            const b = await new Promise( r => cv.toBlob( r, "image/jpeg" ) );
            const i = document.getElementById( "cFileInput" ), dt = new DataTransfer(); dt.items.add( new File( [ b ], "anuncio.jpg", { type: "image/jpeg" } ) );
            i.files = dt.files; i.dispatchEvent( new Event( "change" ) ); } )(); true` );
    ok( await waitFor( c, "document.querySelector('dialog.panel[open].photo-review-sheet')", 5000 ), "Galería's pictures open the photo step" );
    await c.evaluate( "document.querySelector('dialog.panel[open] .prev-tools .btn:nth-child(3)').click(); true" );
    ok( await waitFor( c, "document.querySelector('dialog.panel[open] .prev-text textarea')?.value === 'Alquilo piso'", 5000 ), "Read text reads it" );
    await c.evaluate( "document.querySelector('dialog.panel[open] footer button:last-child').click(); true" );
    ok( await waitFor( c, "! document.querySelector('dialog.panel[open].photo-review-sheet') && /Alquilo piso/.test( document.getElementById('cText').textContent )", 5000 ), "Text puts it in the mail" );
    ok( await c.evaluate( "! /anuncio/.test( document.getElementById('cFiles').textContent )" ), "and attaches nothing" );
    await c.evaluate( TYPE( textWas ) );
    await c.evaluate( "document.getElementById('cAttach').click(); [...document.querySelectorAll('.attach .att')][0].click(); true" );
    ok( await c.evaluate( "window.__clicked === ''" ), "Doc. local asks for any file" );

    // -----------------------------------------------------------------------
    console.log( "WRITING" );
    // #9: a file added while a save is on its way stays (a fresh writer: no
    // files yet, so it saves 4 s after typing)
    await c.evaluate( "document.getElementById('backBtn').click(); true" );
    await waitFor( c, "document.getElementById('composeView').hidden", 8000 );
    await c.evaluate( "document.getElementById('composeBtn').click(); true" );
    await fetch( BASE + "/e2e/draft?slow=2500" );
    await c.evaluate( "var t = document.getElementById('cTo'); t.value = 'bob@example.com'; t.dispatchEvent( new Event('input') ); var s = document.getElementById('cSubject'); s.value = 'Race'; s.dispatchEvent( new Event('input') ); true" );
    ok( await waitFor( c, "/Guardando/.test( document.getElementById('cStatus').textContent )", 8000 ), "a save starts" );
    const { root } = await c.send( "DOM.getDocument", {} ).then( r => r.result );
    const fin = await c.send( "DOM.querySelector", { nodeId: root.nodeId, selector: "#cFileInput" } );
    const upFile = path.join( TMP, "added-during-save.txt" );
    fs.writeFileSync( upFile, "hola\n" );
    await c.evaluate( "delete document.getElementById('cFileInput').click; true" );
    await c.send( "DOM.setFileInputFiles", { nodeId: fin.result.nodeId, files: [ upFile ] } );
    ok( await waitFor( c, "/Borrador guardado/.test( document.getElementById('cStatus').textContent )", 10000 ), "the slow save ends",
        await c.evaluate( "document.getElementById('cStatus').textContent" ) );
    ok( await c.evaluate( "/added-during-save/.test( document.getElementById('cFiles').textContent )" ),
        "a file added during the save is still there", await c.evaluate( "document.getElementById('cFiles').textContent" ) );
    await fetch( BASE + "/e2e/draft?slow=0" );

    // #8: leaving while saves fail keeps the writer
    await fetch( BASE + "/e2e/draft?fail=1" );
    await c.evaluate( TYPE( "<div>Texto que no se pierde</div>" ) );
    await c.evaluate( "document.getElementById('backBtn').click(); true" );
    await sleep( 1500 );
    ok( await c.evaluate( "!document.getElementById('composeView').hidden && " + TEXT + " === 'Texto que no se pierde'" ),
        "a failed save keeps the writer and the text" );
    ok( /No se pudo guardar/.test( await lastToast( c ) ), "and says so", await lastToast( c ) );
    await fetch( BASE + "/e2e/draft?fail=0" );
    await c.evaluate( "document.getElementById('backBtn').click(); true" );
    ok( await waitFor( c, "document.getElementById('composeView').hidden", 8000 ), "with saves working again, ← leaves" );
    ok( /Guardado en Borradores/.test( await lastToast( c ) ), "…saved to Drafts", await lastToast( c ) );

    // the × Close: the same as ←, kept in Drafts
    await c.evaluate( "document.getElementById('composeBtn').click(); true" );
    await c.evaluate( TYPE( "<div>Cerrado con la equis</div>" ) );
    await c.evaluate( "document.getElementById('cClose').click(); true" );
    ok( await waitFor( c, "document.getElementById('composeView').hidden", 8000 ) && /Guardado en Borradores/.test( await lastToast( c ) ), "× Close: kept in Drafts", await lastToast( c ) );

    // #75: Discard, then Undo
    await c.evaluate( "document.getElementById('composeBtn').click(); true" );
    await c.evaluate( TYPE( "<div>Casi lo pierdo</div>" ) );
    await c.evaluate( "document.getElementById('cDiscard').click(); true" );
    ok( await waitFor( c, "document.getElementById('composeView').hidden" ), "Discard leaves at once" );
    ok( await c.evaluate( "!!document.querySelector('#ayni-toasts .toast.undo .act')" ), "…with an Undo" );
    await c.evaluate( "document.querySelector('#ayni-toasts .toast.undo .act').click(); true" );
    ok( await waitFor( c, "!document.getElementById('composeView').hidden && " + TEXT + " === 'Casi lo pierdo'" ), "Undo brings the text back" );

    // the format bar: bold on the words picked, a list, a link; the placeholder
    await c.evaluate( TYPE( "<div><br></div>" ) );
    ok( await c.evaluate( "document.querySelector('.mail-cbox').classList.contains('is-empty')" ), "empty: the placeholder shows" );
    await shot( c, "02a-placeholder" );
    await c.evaluate( TYPE( "<div>Hola negrita</div><div>uno</div>" ) );
    ok( await c.evaluate( "!document.querySelector('.mail-cbox').classList.contains('is-empty')" ), "with words, no placeholder" );
    await c.evaluate( `( async () => { const t = document.getElementById('cText'); t.focus();
        const n = t.firstChild.firstChild, r = document.createRange(); r.setStart( n, 5 ); r.setEnd( n, 12 );
        const s = getSelection(); s.removeAllRanges(); s.addRange( r );
        await new Promise( r => setTimeout( r, 80 ) );
        document.getElementById('fBold').click();
        await new Promise( r => setTimeout( r, 80 ) );
        const n2 = t.children[ 1 ].firstChild, r2 = document.createRange(); r2.setStart( n2, 1 ); r2.collapse( true );
        s.removeAllRanges(); s.addRange( r2 );
        await new Promise( r => setTimeout( r, 80 ) );
        document.getElementById('fBullet').click();
        await new Promise( r => setTimeout( r, 80 ) ); } )()` );
    const fmt = await c.evaluate( "document.getElementById('cText').innerHTML" );
    ok( /<b>negrita<\/b>/.test( fmt ) && /<ul><li>uno/.test( fmt ), "Bold and the list button format the text", fmt );
    ok( await c.evaluate( "document.getElementById('fBullet').getAttribute('aria-pressed') === 'true'" ), "…the list button lit in the list" );
    ok( await c.evaluate( TEXT ) === "Hola negrita\n- uno", "…the plain text has the list as '- '", await c.evaluate( TEXT ) );
    await c.evaluate( `( async () => { const t = document.getElementById('cText'); t.focus();
        const n = t.querySelector('b').firstChild, r = document.createRange(); r.setStart( n, 0 ); r.setEnd( n, n.length );
        const s = getSelection(); s.removeAllRanges(); s.addRange( r );
        await new Promise( r => setTimeout( r, 80 ) );
        document.getElementById('fLink').click();
        await new Promise( r => setTimeout( r, 150 ) );
        document.getElementById('linkHref').value = 'x.es';
        document.getElementById('linkOkBtn').click();
        await new Promise( r => setTimeout( r, 150 ) ); } )()` );
    const lnk = await c.evaluate( "document.getElementById('cText').innerHTML" );
    ok( /<a href="https:\/\/x\.es">negrita<\/a>/.test( lnk ), "the link sheet links the words picked", lnk );
    ok( await c.evaluate( TEXT ) === "Hola negrita <https://x.es>\n- uno", "…its address after them in plain text", await c.evaluate( TEXT ) );
    await shot( c, "02b-format-bar" );

    // Send closes the writer at once: the draft saves behind it (slow here),
    // the busy line runs meanwhile, then the Undo. Refused (To "juan"): the
    // writer comes back as it was, saying so.
    await fetch( BASE + "/e2e/draft?slow=2500" );
    await c.evaluate( "var e = document.getElementById('cTo'); e.value = 'juan'; e.dispatchEvent( new Event('input') ); window.__toasts = []; document.getElementById('cSend').click(); true" );
    ok( await waitFor( c, "document.getElementById('composeView').hidden", 500 ), "Send: the writer closes at once, its save still on its way" );
    ok( await waitFor( c, "! document.getElementById('busyLine').hidden", 2000 ), "…the busy line runs meanwhile" );
    ok( await waitFor( c, "!! document.querySelector('#ayni-toasts .toast.undo .act')", 10000 ), "…then the Undo" );
    await fetch( BASE + "/e2e/draft?slow=0" );
    await c.evaluate( "Ayni.settleUndo(); true" );
    ok( await waitFor( c, "!document.getElementById('composeView').hidden && document.getElementById('cTo').value === 'juan'", 10000 ), "refused: the writer is back as it was" );
    ok( /No se envió/.test( await lastToast( c ) ), "…saying so", await lastToast( c ) );
    ok( await waitFor( c, "document.getElementById('busyLine').hidden", 3000 ), "…the busy line is gone" );

    // send, with Bcc: fresh Message-ID, no Bcc on the wire. The send waits for
    // its Undo (6 s): Undo first brings the writer back with nothing sent.
    const sentBefore = ( await get( "/e2e/sent" ) || [] ).length;
    await c.evaluate( `document.getElementById('cCcBtn').click();
        var set = ( id, v ) => { var e = document.getElementById( id ); e.value = v; e.dispatchEvent( new Event('input') ); };
        set( 'cTo', '"Pérez, Ana" <perez@example.com>' ); set( 'cBcc', 'carol@example.com' ); set( 'cSubject', 'Hola' );
        document.getElementById('cSend').click(); true` );
    ok( await waitFor( c, "document.getElementById('composeView').hidden && document.querySelector('#ayni-toasts .toast.undo .act')", 10000 ), "Send leaves at once, with an Undo" );
    await c.evaluate( "document.querySelector('#ayni-toasts .toast.undo .act').click(); true" );
    ok( await waitFor( c, "!document.getElementById('composeView').hidden && document.getElementById('cBcc').value === 'carol@example.com'" ), "Undo: the writer is back, all fields" );
    await sleep( 7000 );
    ok( ( await get( "/e2e/sent" ) || [] ).length === sentBefore, "…and nothing was sent" );
    await c.evaluate( "document.getElementById('cSend').click(); true" );
    ok( await waitFor( c, "document.getElementById('composeView').hidden && document.querySelector('#ayni-toasts .toast.undo .act')", 10000 ), "sent (Undo on show)" );
    await c.evaluate( "Ayni.settleUndo(); true" );
    let out = false;
    for( let i = 0; i < 100 && ! out; i++ ) { out = ( await get( "/e2e/sent" ) || [] ).length > sentBefore; if( ! out ) await sleep( 100 ); }
    ok( out, "no Undo: it goes out" );
    const sent = await get( "/e2e/sent" );
    const last = sent && sent[ sent.length - 1 ];
    ok( last && last.rcpts.includes( "carol@example.com" ) && last.rcpts.includes( "perez@example.com" ) && ! /\nBcc:/i.test( last.raw ), "Bcc gets it, and is not in the mail", last && last.rcpts );
    const body = last ? last.raw.replace( /=\r?\n/g, "" ) : "";
    ok( /multipart\/alternative/.test( body ) && /<b><a href=3D"https:\/\/x\.es">negrita<\/a><\/b>/.test( body ) && /\n- uno/.test( body ), "it goes as HTML and plain text", body.slice( -900 ) );

    // -----------------------------------------------------------------------
    console.log( "DRAFT RACES (review 2026-11-14)" );
    const SET = ( id, v ) => `( () => { var e = document.getElementById( ${ JSON.stringify( id ) } ); e.value = ${ JSON.stringify( v ) }; e.dispatchEvent( new Event('input') ); } )();`;
    const DRAFTS = "( async () => { const E = NayiveMail, a = encodeURIComponent( E.S.acct ); const p = await E.api( 'GET', a + '/list?tray=drafts' ); return ( p.items || [] ).map( m => ( { s: m.subject, ref: m.ref } ) ); } )()";
    const drafts = () => c.evaluate( DRAFTS );
    const dropDraft = ref => c.evaluate( `NayiveMail.api( 'POST', encodeURIComponent( NayiveMail.S.acct ) + '/draft/delete', { ref: ${ JSON.stringify( ref ) } } ).then( () => true )` );

    // C5: Send while the first save is on its way - still an Undo, the later words go
    const sentBefore2 = ( await get( "/e2e/sent" ) || [] ).length;
    await c.evaluate( "document.getElementById('composeBtn').click(); true" );
    await fetch( BASE + "/e2e/draft?slow=2500" );
    await c.evaluate( SET( "cTo", "dora@example.com" ) + SET( "cSubject", "Carrera" ) + " true" );
    ok( await waitFor( c, "/Guardando/.test( document.getElementById('cStatus').textContent )", 8000 ), "C5: a first save starts" );
    await c.evaluate( SET( "cSubject", "Carrera dos" ) + " document.getElementById('cSend').click(); true" );
    ok( await waitFor( c, "document.getElementById('composeView').hidden && !! document.querySelector('#ayni-toasts .toast.undo .act')", 15000 ), "C5: Send during a save still has its Undo" );
    await fetch( BASE + "/e2e/draft?slow=0" );
    await c.evaluate( "Ayni.settleUndo(); true" );
    let out2 = false;
    for( let i = 0; i < 100 && ! out2; i++ ) { out2 = ( await get( "/e2e/sent" ) || [] ).length > sentBefore2; if( ! out2 ) await sleep( 100 ); }
    const sent2 = ( await get( "/e2e/sent" ) || [] ).pop();
    ok( out2 && /Subject: Carrera dos/.test( sent2.raw ), "C5: …and it goes with the words typed after the save began", sent2 && sent2.raw.slice( 0, 300 ) );

    // C9: emptied while its first save is on its way, then ←: no draft stays
    await c.evaluate( "document.getElementById('composeBtn').click(); true" );
    await fetch( BASE + "/e2e/draft?slow=2500" );
    await c.evaluate( SET( "cSubject", "Vaciado" ) + " true" );
    ok( await waitFor( c, "/Guardando/.test( document.getElementById('cStatus').textContent )", 8000 ), "C9: a first save starts" );
    await c.evaluate( SET( "cSubject", "" ) + " document.getElementById('backBtn').click(); true" );
    ok( await waitFor( c, "document.getElementById('composeView').hidden", 3000 ), "C9: ← leaves the emptied writer" );
    await fetch( BASE + "/e2e/draft?slow=0" );
    let left = true;
    for( let i = 0; i < 40 && left; i++ ) { await sleep( 250 ); left = ( await drafts() ).some( d => d.s === "Vaciado" ); }
    ok( ! left, "C9: …and its save, landing late, leaves no draft" );

    // C11: bin, start a new one, Undo the bin: the binned words go to Drafts
    await c.evaluate( "document.getElementById('composeBtn').click(); true" );
    await c.evaluate( SET( "cSubject", "Papelera" ) + " true" );
    ok( await waitFor( c, "/Borrador guardado/.test( document.getElementById('cStatus').textContent )", 10000 ), "C11: its draft is saved" );
    await c.evaluate( TYPE( "<div>Palabras nuevas</div>" ) );
    await c.evaluate( "document.getElementById('cText').dispatchEvent( new Event('input', { bubbles: true }) ); document.getElementById('cDiscard').click(); true" );
    ok( await waitFor( c, "document.getElementById('composeView').hidden && !! document.querySelector('#ayni-toasts .toast.undo .act')" ), "C11: binned, with an Undo" );
    await c.evaluate( "window.__c11 = document.querySelector('#ayni-toasts .toast.undo .act'); true" );
    await c.evaluate( "window.__toasts = []; document.getElementById('composeBtn').click(); true" );
    await c.evaluate( "window.__c11.click(); true" );
    ok( await waitFor( c, "window.__toasts.some( t => /Guardado en Borradores/.test( t ) )", 10000 ), "C11: Undo while writing another: saved in Drafts", await lastToast( c ) );
    const pap = ( await drafts() ).filter( d => d.s === "Papelera" );
    const papText = pap.length ? await c.evaluate( `NayiveMail.api( 'GET', encodeURIComponent( NayiveMail.S.acct ) + '/msg/' + encodeURIComponent( ${ JSON.stringify( pap[ 0 ].ref ) } ) ).then( m => m.text || m.html || '' )` ) : "";
    ok( pap.length === 1 && /Palabras nuevas/.test( papText ), "C11: …one draft, with the words typed after its last save", { n: pap.length, papText } );
    for( const d of pap ) await dropDraft( d.ref );
    await c.evaluate( "document.getElementById('backBtn').click(); true" );
    await waitFor( c, "document.getElementById('composeView').hidden", 8000 );

    // -----------------------------------------------------------------------
    console.log( "READING: the frame" );
    await c.evaluate( OPEN( "Pictures" ) + "; true" );
    ok( await waitFor( c, "document.querySelector('#readBody iframe')" ), "the HTML message opens in a frame" );
    const fr = await c.evaluate( "( () => { const f = document.querySelector('#readBody iframe'); return { sandbox: f.getAttribute('sandbox'), h: f.style.height }; } )()" );
    ok( fr.sandbox === "allow-scripts allow-popups allow-popups-to-escape-sandbox", "sandboxed without allow-same-origin", fr );
    ok( await waitFor( c, "parseInt( document.querySelector('#readBody iframe').style.height ) > 300", 5000 ), "the frame sizes itself (its script's message)",
        await c.evaluate( "document.querySelector('#readBody iframe').style.height" ) );
    ok( await c.evaluate( "/src=\"data:image\\/png;base64/.test( document.querySelector('#readBody iframe').srcdoc )" ), "its own picture (cid:) comes in as data:" );
    ok( await c.evaluate( "/url\\(&quot;data:image\\/png;base64/.test( document.querySelector('#readBody iframe').srcdoc )" ), "…in a style's url() too",
        await c.evaluate( "( document.querySelector('#readBody iframe').srcdoc.match( /id=\"bg\"[^>]*/ ) || [''] )[0].slice( 0, 160 )" ) );
    ok( await c.evaluate( "!document.getElementById('imagesBar') && !document.getElementById('imagesBtn').hidden" ), "no 'pictures are hidden' bar: the toolbar's button shows" );
    // the head: subject, chevron, labels; From/To/Date folded away
    const head = await c.evaluate( `( () => { const s = document.getElementById('readSubject').getClientRects(), b = document.getElementById('metaBtn').getBoundingClientRect();
        const last = s[ s.length - 1 ];
        return { meta: document.getElementById('readMeta').hidden, exp: document.getElementById('metaBtn').getAttribute('aria-expanded'),
                 beside: b.left >= last.right - 1 && b.left - last.right < 16 && b.top < last.bottom && b.bottom > last.top }; } )()` );
    ok( head.meta && head.exp === "false", "From/To/Date start folded", head );
    ok( head.beside, "the chevron sits right after the subject", head );
    await shot( c, "04a-head-closed" );
    // a phone, a long subject and a label: the chevron still after the last word
    await c.send( "Emulation.setDeviceMetricsOverride", { width: 400, height: 800, deviceScaleFactor: 1, mobile: true } );
    await c.evaluate( `document.getElementById('readSubject').textContent = 'A rather long subject line that has to wrap over two or three lines on a phone';
        NayiveMail.S.labels = ( NayiveMail.S.labels || [] ).concat( [ { id: 'lt', name: 'Trabajo', color: 'blue' } ] ); NayiveMail.renderReadLabels( [ 'lt' ] ); true` );
    await sleep( 300 );
    const phone = await c.evaluate( `( () => { const s = document.getElementById('readSubject').getClientRects(), b = document.getElementById('metaBtn').getBoundingClientRect();
        const last = s[ s.length - 1 ], l = document.getElementById('readLabels');
        return { lines: s.length, beside: b.left >= last.right - 1 && b.left - last.right < 16 && b.top < last.bottom && b.bottom > last.top,
                 label: !l.hidden && l.textContent, fits: document.documentElement.scrollWidth <= innerWidth }; } )()` );
    ok( phone.lines > 1 && phone.beside && phone.fits, "phone, long subject: chevron after the last word, no side scroll", phone );
    await shot( c, "04b-head-phone" );
    await c.send( "Emulation.setDeviceMetricsOverride", { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false } );
    await c.evaluate( "document.getElementById('metaBtn').click(); true" );
    await sleep( 400 );
    ok( await c.evaluate( "!document.getElementById('readMeta').hidden && document.querySelectorAll('#readMeta dt').length >= 3 && document.getElementById('metaBtn').classList.contains('open')" ), "the chevron shows them" );
    await shot( c, "04a-head-open" );
    await c.evaluate( "document.getElementById('readSubject').click(); true" );
    ok( await c.evaluate( "document.getElementById('readMeta').hidden && document.getElementById('metaBtn').getAttribute('aria-expanded') === 'false'" ), "the subject folds them again" );
    await sleep( 800 );
    let hits = await get( "/e2e/hits" );
    ok( ( hits || [] ).length === 0, "pictures hidden: nothing loads", hits );
    await c.evaluate( "document.getElementById('imagesBtn').click(); true" );
    await sleep( 1500 );
    hits = await get( "/e2e/hits" ) || [];
    ok( hits.every( h => ! h.cookie ), "shown: whatever loads carries NO session cookie", hits );
    ok( await c.evaluate( "fetch('/api/whoami').then( r => r.status )" ) === 200, "…and the reader is still signed in" );
    ok( await c.evaluate( "( b => !b.hidden && b.getAttribute('aria-pressed') === 'true' && b.textContent === 'Ocultar imágenes' )( document.getElementById('imagesBtn') )" ),
        "the picture button stays, now to hide them", await c.evaluate( "document.getElementById('imagesBtn').textContent" ) );
    await shot( c, "04-pictures" );
    await c.evaluate( "document.getElementById('imagesBtn').click(); true" );
    ok( await waitFor( c, "/img-src data:;/.test( document.querySelector('#readBody iframe').srcdoc ) && document.getElementById('imagesBtn').textContent === 'Mostrar imágenes'", 5000 ),
        "pressed again: hidden again" );
    // a link opens a new tab: the frame is another origin (its own target):
    // the link's box from inside it, the click on the page, where it is drawn
    // only tabs count: the service worker and Chromium's own targets (chrome://omnibox-popup…) come and go
    const pages = list => list.filter( t => t.type === "page" && ! /^chrome:/.test( t.url ) );
    const before = pages( await ( await fetch( `http://127.0.0.1:${c.port}/json` ) ).json() ).length;
    const srcdoc = ( await ( await fetch( `http://127.0.0.1:${c.port}/json` ) ).json() ).find( t => t.url === "about:srcdoc" );
    let link = null;
    if( srcdoc )
    {
        const fc = await attach( srcdoc.webSocketDebuggerUrl );
        link = await fc.evaluate( "( () => { const r = document.getElementById('out').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; } )()" );
    }
    else
    {
        // the same process: the page reaches it
        link = await c.evaluate( "( () => { const d = document.querySelector('#readBody iframe').contentDocument; if( ! d ) return null; const r = d.getElementById('out').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; } )()" );
    }
    if( link )
    {
        const off = await c.evaluate( "( () => { const r = document.querySelector('#readBody iframe').getBoundingClientRect(); return { x: r.left, y: r.top }; } )()" );
        const x = off.x + link.x, y = off.y + link.y;
        await c.send( "Input.dispatchMouseEvent", { type: "mouseMoved", x, y } );
        await c.send( "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 } );
        await c.send( "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 } );
        await sleep( 1200 );
    }
    const tabs = await ( await fetch( `http://127.0.0.1:${c.port}/json` ) ).json();
    ok( !! link && pages( tabs ).length > before && tabs.some( t => /example\.org/.test( t.url ) ), "a link opens in a new tab", { link, urls: tabs.map( t => t.url ) } );
    await c.evaluate( "document.getElementById('backBtn').click(); true" );

    // -----------------------------------------------------------------------
    // C7-01 / C7-02 (audit 2026-11-27): what the server's cleaner could let
    // through. The message's html is swapped in the page (NayiveMail.api), so
    // it never went through mail_mime.go: read.js's own cleaning is all there
    // is. Nothing of it reaches the frame, and an image map's <area> opens a
    // new tab, as a link does - the frame itself never leaves about:srcdoc.
    console.log( "READING: what the server's cleaner missed" );
    await c.send( "Page.bringToFront" );        // the link's new tab came in front of it: a page behind draws no frame
    const DOT = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    // (the map first: what follows the <math> is inside it, and goes with it)
    const EVIL = `<p>Evil</p><p><img id="mapimg" usemap="#m" width="200" height="60" src="data:image/png;base64,${DOT}"></p>` +
        `<map name="m"><area href="https://example.org/area" shape="rect" coords="0,0,200,60"></map>` +
        `<meta http-equiv="refresh" content="3;url=${BASE}/e2e/hit/refresh">` +
        `<style>p{color:red}<@import x;/style><img src=x onerror=1></style>` +
        `<svg><style><img src=x onerror="parent.postMessage('pwned','*')"></style></svg>` +
        `<noscript><p title="</noscript><img src=x onerror=1>"></noscript><template><img src=x onerror=1></template>` +
        `<math><mtext><table><mglyph><style><img src=x onerror=1></style></mglyph></table></mtext></math>`;
    await c.evaluate( `( () => { const api = NayiveMail.api; window.__mailApi = api;
        NayiveMail.api = async function ( method, p ) { const r = await api.apply( this, arguments );
            if( method === 'GET' && /\\/msg\\//.test( p ) && r && r.html ) r.html = ${ JSON.stringify( EVIL ) }; return r; }; return true; } )()` );
    await c.evaluate( OPEN( "Pictures" ) + "; true" );
    ok( await waitFor( c, "/mapimg/.test( ( document.querySelector('#readBody iframe') || {} ).srcdoc || '' )" ), "C7-01: the swapped message opens in its frame" );
    // read as a document, as the frame reads it (a "<" left in a sheet is CSS text, \3c)
    const leftIn = await c.evaluate( `( () => { const d = new DOMParser().parseFromString( document.querySelector('#readBody iframe').srcdoc, 'text/html' );
        const tags = [ ...d.querySelectorAll( 'svg, math, noscript, template, meta[http-equiv="refresh" i]' ) ].map( e => e.localName );
        const on = [ ...d.querySelectorAll( '*' ) ].filter( e => [ ...e.attributes ].some( a => /^on/i.test( a.name ) ) ).map( e => e.localName + '[on…]' );
        return tags.concat( on, d.querySelectorAll( 'script' ).length === 1 ? [] : [ d.querySelectorAll( 'script' ).length + ' scripts' ] ); } )()` );
    ok( leftIn.length === 0, "C7-01: no svg, math, noscript, template, handler, refresh or other script reaches the frame", leftIn );
    ok( await waitFor( c, "parseInt( document.querySelector('#readBody iframe').style.height ) > 60", 5000 ), "C7-01: the frame still sizes itself (its script runs)" );
    let mapAt = null;
    const evilFrame = ( await ( await fetch( `http://127.0.0.1:${c.port}/json` ) ).json() ).find( t => t.url === "about:srcdoc" );
    // near its top: the frame's img{height:auto} draws the 1×1 picture square, and the area is its top 60 px
    const MAP_AT = "( () => { const r = document.getElementById('mapimg').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + 20 }; } )()";
    if( evilFrame ) mapAt = await ( await attach( evilFrame.webSocketDebuggerUrl ) ).evaluate( MAP_AT );
    else mapAt = await c.evaluate( "( () => { const d = document.querySelector('#readBody iframe').contentDocument; return d ? " + MAP_AT.replace( "document.", "d." ) + " : null; } )()" );
    if( mapAt )
    {
        const off = await c.evaluate( "( () => { const r = document.querySelector('#readBody iframe').getBoundingClientRect(); return { x: r.left, y: r.top }; } )()" );
        const x = off.x + mapAt.x, y = off.y + mapAt.y;
        await c.send( "Input.dispatchMouseEvent", { type: "mouseMoved", x, y } );
        await c.send( "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 } );
        await c.send( "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 } );
        await sleep( 3500 );          // past the refresh's 3 s too
    }
    const after = await ( await fetch( `http://127.0.0.1:${c.port}/json` ) ).json();
    ok( !! mapAt && after.some( t => t.type === "page" && /example\.org\/area/.test( t.url ) ), "C7-02: the image map's <area> opens in a new tab", { mapAt, urls: after.map( t => t.type + " " + t.url ) } );
    ok( ! after.some( t => t.type !== "page" && /example\.org\/area|e2e\/hit\/refresh/.test( t.url ) ), "C7-02: …and the frame itself stays on the message",
        after.map( t => t.type + " " + t.url ) );
    ok( ! ( await get( "/e2e/hits" ) || [] ).some( h => /refresh/.test( h.path ) ), "C7-01: no refresh took the frame anywhere" );
    await c.evaluate( "NayiveMail.api = window.__mailApi; document.getElementById('backBtn').click(); true" );

    // -----------------------------------------------------------------------
    console.log( "READING: files" );
    await c.evaluate( OPEN( "With a file" ) + "; true" );
    ok( await waitFor( c, "document.querySelector('#readParts .mail-part')" ), "the file shows" );
    const size = await c.evaluate( "document.querySelector('#readParts small').textContent" );
    ok( /^\d+\s*B/.test( size ) && parseInt( size ) >= 25 && parseInt( size ) <= 45, "its size is the file's own (not the base64's)", size );
    await c.evaluate( "window.__toasts = []; document.querySelector('#readParts .mail-part').click(); true" );
    ok( await waitFor( c, "document.querySelector('dialog.panel[open] .fp-tree .ti')" ), "Save to Nayive asks for a folder" );
    await c.evaluate( "document.querySelector('dialog.panel[open] .fp-tree .ti').click(); true" );     // the root: Archivos
    await waitFor( c, "document.querySelector('dialog.panel[open] .btn.primary').ariaDisabled !== 'true'" );
    await c.evaluate( "document.querySelector('dialog.panel[open] .btn.primary').click(); true" );
    ok( await waitFor( c, "window.__toasts.some( t => /^Guardado en (?!Borradores)/.test( t ) )", 8000 ), "saved in Nayive", await lastToast( c ) );
    const saved = ( await c.evaluate( "window.__toasts.filter( t => /^Guardado en (?!Borradores)/.test( t ) ).pop()" ) ).replace( /^Guardado en /, "" );
    const folder = saved === "Inicio" ? "files" : "files/" + saved;
    const tree = await c.evaluate( `fetch('/api/files?dir=' + encodeURIComponent( ${JSON.stringify( folder )} ) ).then( r => r.json() ).then( j => ( j.nodes || [] ).map( n => n.path.split('/').pop() ) )` );
    ok( tree.includes( "informe.pdf" ), "the file is in the folder (" + folder + ")", tree );
    await c.evaluate( "document.getElementById('backBtn').click(); true" );

    // -----------------------------------------------------------------------
    console.log( "PICKING" );
    // the select button opens the pick dialog; its All picks every row, again none
    await c.evaluate( "document.getElementById('selectBtn').click(); true" );
    ok( await waitFor( c, "document.getElementById('pickSheet').open" ), "the select button opens the pick dialog" );
    await c.evaluate( "document.getElementById('pickAllBtn').click(); true" );
    ok( await c.evaluate( "document.querySelectorAll('#list .mail-row[aria-selected=true]').length === document.querySelectorAll('#list .mail-row').length" ), "All: every row picked" );
    await c.evaluate( "document.getElementById('selectBtn').click(); document.getElementById('pickAllBtn').click(); true" );
    ok( await c.evaluate( "document.querySelectorAll('#list .mail-row[aria-selected=true]').length === 0 && document.getElementById('selActions').hidden" ), "again: none" );

    // delete for good, with Undo (the header group of the pick)
    const TRAY = t => `document.querySelector('#tree [role=treeitem][data-id=${t}]').firstElementChild.click()`;
    const PICKACT = a => `document.querySelector('#selActions [data-pick-act=${a}]').click()`;
    await c.evaluate( `${row( "Hello 8" )}.click(); ${PICKACT( "del" )}; true` );
    await sleep( 800 );
    await c.evaluate( TRAY( "trash" ) + "; true" );
    await waitFor( c, row( "Hello 8" ) );
    await c.evaluate( `${row( "Hello 8" )}.click(); ${PICKACT( "forget" )}; true` );
    ok( await c.evaluate( "!" + row( "Hello 8" ) ), "delete for good: the row goes at once" );
    ok( await c.evaluate( "!!document.querySelector('#ayni-toasts .toast.undo .act')" ), "…with an Undo" );
    await c.evaluate( "document.querySelector('#ayni-toasts .toast.undo .act').click(); true" );
    ok( await waitFor( c, row( "Hello 8" ), 5000 ), "Undo: it is back" );
    await c.evaluate( `${row( "Hello 8" )}.click(); ${PICKACT( "forget" )}; true` );
    await sleep( 7500 );
    await c.evaluate( TRAY( "trash" ) + "; true" );
    await sleep( 1200 );
    ok( await c.evaluate( "!" + row( "Hello 8" ) ), "no Undo: deleted for good" );
    await c.evaluate( TRAY( "inbox" ) + "; true" );

    // -----------------------------------------------------------------------
    console.log( "SETTINGS" );
    await c.evaluate( "document.getElementById('setBtn').click(); true" );
    await waitFor( c, "document.getElementById('setSheet').open" );
    ok( await c.evaluate( "document.querySelectorAll('#acctList .card-row .btn').length === 2" ), "each account: a key and a bin" );
    await c.evaluate( "document.querySelector('#acctList .card-row .btn').click(); document.querySelector('.mail-newpass input').value = 'wrong'; document.querySelector('.mail-newpass .btn.text').click(); true" );
    ok( await waitFor( c, "!document.querySelector('.mail-newpass .form-error').hidden", 8000 ), "a wrong new password is refused",
        await c.evaluate( "document.querySelector('.mail-newpass .form-error').textContent" ) );
    await c.evaluate( "document.querySelector('.mail-newpass input').value = 'abcdefghijklmnop'; document.querySelector('.mail-newpass .btn.text').click(); true" );
    ok( await waitFor( c, "window.__toasts.some( t => /Contraseña cambiada/.test( t ) )", 8000 ), "the right one is kept", await lastToast( c ) );
    await shot( c, "05-settings" );
    // The "pictures by default" setting is gone (his order, 2026-10-01): only the button in a message.
    await c.evaluate( "document.querySelector('#setSheet [data-value=general]').click(); true" );
    ok( await c.evaluate( "!document.getElementById('imagesDefault')" ), "no pictures setting (the message's own button does it)" );
    await c.evaluate( "var x = document.getElementById('signature'); x.value = 'Ana  \\nTel 1\\n'; x.dispatchEvent( new Event('input') ); true" );
    await shot( c, "05a-general" );
    await sleep( 1400 );
    const st = await c.evaluate( "fetch('/api/mail/settings').then( r => r.json() )" );
    ok( st.signature === "Ana\nTel 1" && st.showImages === false, "the signature is saved (cleaned)", st );
    await c.evaluate( "document.getElementById( 'setSheet' ).close(); true" );

    // -----------------------------------------------------------------------
    console.log( "SIGNATURE" );
    await c.evaluate( "window.__toasts = []; document.getElementById('composeBtn').click(); true" );
    await waitFor( c, "!document.getElementById('composeView').hidden" );
    ok( await c.evaluate( TEXT ) === "\n\n-- \nAna\nTel 1", "a new message has it, under a '-- ' line", await c.evaluate( TEXT ) );
    await c.evaluate( "var t = document.getElementById('cTo'); t.value = 'x'; t.dispatchEvent( new Event('input') ); t.value = ''; t.dispatchEvent( new Event('input') ); document.getElementById('backBtn').click(); true" );
    ok( await waitFor( c, "document.getElementById('composeView').hidden", 5000 ), "only the signature: ← leaves" );
    await sleep( 800 );
    ok( ! ( await c.evaluate( "window.__toasts.join('|')" ) ).includes( "Borradores" ), "…and keeps no draft", await c.evaluate( "window.__toasts" ) );
    await waitFor( c, row( "Pictures" ) );
    await c.evaluate( OPEN( "Pictures" ) + "; true" );
    await waitFor( c, "document.querySelector('#readBody iframe')" );
    await c.evaluate( "document.getElementById('actReply').click(); true" );
    await waitFor( c, "!document.getElementById('composeView').hidden" );
    const rtext = await c.evaluate( TEXT );
    ok( /^\n\n-- \nAna\nTel 1\n\n.*\n> /.test( rtext ), "a reply: the signature above the quote", rtext.slice( 0, 120 ) );
    const AT = "( () => { const s = getSelection(); if( ! s.rangeCount ) return -1; const r = document.createRange(); r.setStart( document.getElementById('cText'), 0 ); r.setEnd( s.anchorNode, s.anchorOffset ); return r.toString().length; } )()";
    ok( await waitFor( c, "document.activeElement.id === 'cText' && " + AT + " === 0", 3000 ), "…the caret over it",
        await c.evaluate( "document.activeElement.id + ' ' + " + AT ) );
    await c.evaluate( "document.getElementById('cDiscard').click(); true" );
    await waitFor( c, "document.getElementById('composeView').hidden" );
    await c.evaluate( "Ayni.settleUndo(); true" );
    await c.evaluate( "fetch('/api/mail/settings',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({signature:''})}).then( r => r.status )" );

    // -----------------------------------------------------------------------
    console.log( "ADVANCED SEARCH (the funnel in the search box)" );
    await openMail( c );
    const SUBJS = "[...document.querySelectorAll('#list .mail-row .subj span')].map( s => s.textContent )";
    const ROWS = "document.querySelectorAll('#list .mail-row').length";
    const all = await c.evaluate( ROWS );
    const idle = () => waitFor( c, "!NayiveMail.S.loading", 8000 );
    await c.evaluate( "document.getElementById('searchBtn').click(); true" );
    ok( await c.evaluate( "document.getElementById('searchWrap').classList.contains('is-open') && !!document.querySelector('#searchWrap button.filter-btn') && !document.querySelector('#searchWrap [data-go]')" ),
        "the magnifier opens the box: a funnel inside, no dead magnifier" );
    await c.evaluate( "document.querySelector('#searchWrap .filter-btn').click(); true" );
    ok( await waitFor( c, "document.getElementById('advSheet').open", 3000 ), "the funnel opens the dialog" );
    await c.evaluate( "document.getElementById('advFrom').value = 'bob'; document.getElementById('advAttach').checked = true; document.getElementById('advGoBtn').click(); true" );
    await sleep( 300 ); await idle();
    ok( JSON.stringify( await c.evaluate( SUBJS ) ) === JSON.stringify( [ "With a file" ] ), "From bob + attachments: the one mail", await c.evaluate( SUBJS ) );
    ok( await c.evaluate( "!document.getElementById('advBar').hidden && /bob/.test( document.getElementById('advBarText').textContent ) && document.querySelector('#searchWrap .filter-btn').classList.contains('is-active')" ),
        "the bar says what is asked; the funnel is lit" );
    await c.evaluate( "NayiveMail.openAdvSearch(); document.getElementById('advClearBtn').click(); const d = document.getElementById('advSince'); d.value = '2026-09-02'; d.dispatchEvent( new Event('input') ); document.getElementById('advGoBtn').click(); true" );
    await sleep( 300 ); await idle();
    const since = await c.evaluate( SUBJS );
    ok( since.includes( "With a file" ) && since.includes( "Pictures" ) && ! since.some( s => /^Hello/.test( s ) ), "Since 2026-09-02: only the newer mails", since );
    ok( await c.evaluate( "document.getElementById('advSince').value === '2026-09-02' && document.getElementById('advSince').closest('.input-group').classList.contains('date-field')" ), "the date shows as yyyy-mm-dd, in Ayni's date field" );
    await c.evaluate( "NayiveMail.openAdvSearch(); document.getElementById('advClearBtn').click(); document.getElementById('advFrom').value = 'eve'; document.getElementById('advWords').value = 'file'; document.getElementById('advGoBtn').click(); true" );
    await sleep( 300 ); await idle();
    ok( await c.evaluate( ROWS ) === 0 && await c.evaluate( "!document.getElementById('listEmpty').hidden && document.getElementById('searchInput').value === 'file'" ),
        "From eve + the word file: nothing, and the word is in the box" );
    await c.evaluate( "document.getElementById('advOffBtn').click(); true" );
    await sleep( 300 ); await idle();
    ok( await c.evaluate( "document.getElementById('advBar').hidden && document.getElementById('searchInput').value === 'file' && !document.querySelector('#searchWrap .filter-btn').classList.contains('is-active')" ),
        "Remove filters: the fields go, the word stays" );
    await c.evaluate( "document.querySelector('#searchWrap [data-clear]').click(); true" );
    await sleep( 300 ); await idle();
    ok( await c.evaluate( ROWS ) === all && await c.evaluate( "!document.getElementById('searchWrap').classList.contains('is-open') && NayiveMail.S.query === '' && !NayiveMail.S.adv" ),
        "the × folds the box and the whole tray is back", await c.evaluate( ROWS ) );
    await shot( c, "20-adv-search" );

    // -----------------------------------------------------------------------
    // A desktop window (html.is-windowed: the frame carries data-ayni-window)
    // wide enough: the open message on the right of the list (read.js, SPLIT).
    console.log( "SPLIT (desktop window, wide)" );
    await c.send( "Page.bringToFront" );          // a tab in the back draws nothing: no resize events
    await c.send( "Emulation.setDeviceMetricsOverride", { width: 1400, height: 860, deviceScaleFactor: 1, mobile: false } );
    await nav( c, `${BASE}/nayive/manifest.json`, "/nayive/manifest.json" );
    await c.evaluate( `history.replaceState( null, '', '/nayive/desktop/split-host.html' );
        document.body.innerHTML = '<iframe id="f" data-ayni-window src="/nayive/email/index.html" style="border:0;width:1300px;height:800px"></iframe>'; true` );
    const W = "document.getElementById('f').contentWindow", D = W + ".document", $ = id => `${D}.getElementById('${id}')`;
    const FROWS = `${D}.querySelectorAll('#list .mail-row')`;
    await waitFor( c, `${W}.NayiveMail && ${FROWS}.length > 1` );
    ok( await c.evaluate( `${D}.documentElement.classList.contains('is-windowed') && ${D}.body.classList.contains('mail-split')` ), "a wide desktop window splits" );
    ok( await c.evaluate( `!${$( "readPane" )}.hidden && !${$( "readNone" )}.hidden && ${$( "readView" )}.parentNode.id === 'readPane'` ), "the right side waits, empty" );
    await c.evaluate( `${FROWS}[0].click(); true` );
    await waitFor( c, `!${$( "readView" )}.hidden && ${W}.NayiveMail.S.msg` );
    const sp = await c.evaluate( `( () => { const d = ${D}, g = id => d.getElementById( id );
        const L = g('listView').getBoundingClientRect(), R = g('readView').getBoundingClientRect();
        return { list: !g('listView').hidden, side: R.left >= L.right, cur: d.querySelectorAll('#list .mail-row.is-current').length,
                 first: d.querySelectorAll('#list .mail-row')[0].classList.contains('is-current'), back: g('backBtn').hidden,
                 tools: !g('composeBtn').hidden && getComputedStyle( g('listTools') ).display !== 'none',
                 acts: !g('selActions').hidden && !!d.querySelector('#selActions [data-pick-act=reply]') && g('actions').hidden,
                 pick: [ ...d.querySelectorAll('#list .mail-row[aria-selected=true]') ].length === 1 && d.querySelectorAll('#list .mail-row')[0].getAttribute('aria-selected') === 'true',
                 reading: d.body.classList.contains('reading'), hist: ${W}.history.state }; } )()` );
    ok( sp.list && sp.side, "the message shows on the right of the list", sp );
    ok( sp.cur === 1 && sp.first, "its row is marked", sp );
    ok( sp.back && sp.tools && sp.acts && ! sp.reading, "no ←; the list's tools and the pick's actions (for it) both there", sp );
    ok( sp.pick, "a click picks the row and shows it: one row picked", sp );
    ok( ! ( sp.hist && sp.hist.mailRead ), "no history entry", sp.hist );
    await shot( c, "21-split" );
    const subj1 = await c.evaluate( `${$( "readSubject" )}.textContent` );
    await c.evaluate( `${FROWS}[1].click(); true` );
    await waitFor( c, `${$( "readSubject" )}.textContent !== ${JSON.stringify( subj1 )} && ${W}.NayiveMail.S.msg` );
    ok( await c.evaluate( `${FROWS}[1].classList.contains('is-current') && ${D}.querySelectorAll('#list .mail-row.is-current').length === 1` ), "another row: the mark follows" );
    await c.evaluate( `${W}.document.dispatchEvent( new ( ${W}.KeyboardEvent )( 'keydown', { key: 'Escape', bubbles: true } ) ); true` );
    ok( await waitFor( c, `! ${W}.NayiveMail.S.open && !${$( "readNone" )}.hidden && ${D}.querySelectorAll('#list .mail-row[aria-selected=true]').length === 0`, 3000 ), "Esc clears the pick: the right side empties" );
    await c.evaluate( `${FROWS}[1].click(); true` );
    await waitFor( c, `!${$( "readView" )}.hidden && ${W}.NayiveMail.S.msg` );
    await c.evaluate( `document.getElementById('f').style.width = '900px'; true` );
    await waitFor( c, `!${D}.body.classList.contains('mail-split')`, 3000 );
    const nar = await c.evaluate( `( () => { const d = ${D}, g = id => d.getElementById( id );
        return { split: d.body.classList.contains('mail-split'), inMain: g('readView').parentNode.classList.contains('mail-main'),
                 list: g('listView').hidden, back: !g('backBtn').hidden, reading: d.body.classList.contains('reading'), pane: g('readPane').hidden }; } )()` );
    ok( ! nar.split && nar.inMain && nar.list && nar.back && nar.reading && nar.pane, "narrowed: the message over the list, with ←", nar );
    ok( await c.evaluate( `!${$( "actions" )}.hidden && ${$( "selActions" )}.hidden` ), "…with the reader's buttons, no pick group" );
    await c.evaluate( `document.getElementById('f').style.width = '1300px'; true` );
    await waitFor( c, `${D}.body.classList.contains('mail-split')`, 3000 );
    ok( await c.evaluate( `${D}.body.classList.contains('mail-split') && !${$( "listView" )}.hidden && ${$( "readView" )}.parentNode.id === 'readPane' && !${$( "readView" )}.hidden` ),
        "wide again: side by side, still open" );
    // opened side by side (no history entry), then narrowed: Reply and back
    // must not leave the page (the writer takes no entry it does not own)
    await c.evaluate( `document.getElementById('f').style.width = '900px'; true` );
    await waitFor( c, `!${D}.body.classList.contains('mail-split')`, 3000 );
    await c.evaluate( `${$( "actReply" )}.click(); true` );
    await waitFor( c, `!${$( "composeView" )}.hidden` );
    await c.evaluate( `${$( "backBtn" )}.click(); true` );
    await sleep( 800 );
    ok( await c.evaluate( `location.pathname === '/nayive/desktop/split-host.html' && ${W}.location.pathname === '/nayive/email/index.html' && ${$( "composeView" )}.hidden` ),
        "narrowed, Reply then ←: still in eMail" );
    await c.evaluate( `document.getElementById('f').style.width = '1300px'; true` );
    await waitFor( c, `${D}.body.classList.contains('mail-split')`, 3000 );
    await c.evaluate( `${$( "composeBtn" )}.click(); true` );
    await waitFor( c, `!${$( "composeView" )}.hidden` );
    ok( await c.evaluate( `getComputedStyle( ${$( "readPane" )} ).display === 'none' && ${$( "composeView" )}.getBoundingClientRect().width > 700` ), "writing takes the whole width" );
    await c.evaluate( `${$( "backBtn" )}.click(); true` );
    await waitFor( c, `${$( "composeView" )}.hidden` );
    ok( await c.evaluate( `!${$( "readNone" )}.hidden && ${D}.querySelectorAll('#list .mail-row.is-current').length === 0` ), "back from writing: the right side empty" );
    await c.send( "Emulation.setDeviceMetricsOverride", { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false } );

    // -----------------------------------------------------------------------
    console.log( "START WITHOUT THE SERVER" );
    await c.send( "Network.setBlockedURLs", { urls: [ "*/api/mail/accounts*" ] } );
    await nav( c, `${BASE}/nayive/email/index.html`, "/nayive/email/index.html" );
    await sleep( 1500 );
    ok( await c.evaluate( "document.getElementById('side').hidden && document.getElementById('listView').hidden" ), "no answer at start: nothing shown yet" );
    await c.send( "Network.setBlockedURLs", { urls: [] } );
    await c.evaluate( "document.getElementById('syncIndicator').click(); true" );
    ok( await waitFor( c, "!document.getElementById('side').hidden && document.querySelectorAll('#list .mail-row').length > 0", 8000 ), "the plug then opens the page for real" );

    // -----------------------------------------------------------------------
    console.log( "SIGN OUT (POST)" );
    ok( ( await fetch( BASE + "/api/logout", { redirect: "manual" } ) ).status === 303, "GET /api/logout no longer signs out (it goes to the launcher)" );
    // a phone: a big screen with a mouse opens the desktop instead
    await c.send( "Emulation.setDeviceMetricsOverride", { width: 400, height: 800, deviceScaleFactor: 1, mobile: true } );
    await nav( c, `${BASE}/nayive/index.html`, "/nayive/index.html" );
    await waitFor( c, "document.getElementById('logoutBtn')" );
    await c.evaluate( "document.getElementById('logoutBtn').click(); true" );
    ok( await waitFor( c, "location.pathname === '/nayive/login.html'", 8000 ), "the launcher's sign-out lands on the login page" );
    ok( await c.evaluate( "fetch('/api/whoami').then( r => r.status )" ) === 401, "…signed out" );

    const errs = c.logs.filter( l => /EXCEPTION/.test( l ) );
    ok( errs.length === 0, "no script errors", errs );
}
catch( e ) { fail++; console.log( "  FAIL (threw) " + ( e && e.stack || e ) ); }
finally
{
    c.kill();
    cleanup();
    console.log( `\n${pass} passed, ${fail} failed. Screenshots: ${SHOTS}` );
    setTimeout( () => process.exit( fail ? 1 : 0 ), 2000 );
}
