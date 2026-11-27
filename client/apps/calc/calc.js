// SEALED - a user-data write path (docs/sealed-crud.md): announce a change, keep it minimal, then `node tools/data-safety-test/run.mjs` must be ALL GREEN.
/*
 * calc.js - Calc: a spreadsheet editor (xlsx / csv) over the user's files.
 * Handsontable + HyperFormula. Loaded as a module by index.html, after the
 * shared classic scripts. This is the app itself: start-up, the open file,
 * the toolbar wiring, the formula bar, the function picker and the menus.
 * grid.js, format.js and codec.js hold the rest. The four import each other;
 * every use across files sits inside a function, so the order they load in
 * does not matter - and this one, the entry, always runs last.
 */

// Nothing is drawn from JS before the dictionary is in: without an
// in-source fallback, an early render would paint the bare keys.
await Ayni.i18n.ready;

import
{
    decodeRange, encodeCell
}
from './lib/xlsx-format_v2.4.5.js';
import
{
    table, doc, activeSheet, gridBooting, lastSelection, htThemeName, CM_ICONS,
    addSheet, renameActiveSheet, deleteActiveSheet, switchToSheet, sortByColumn, initGrid, wireFormulaPanel, pasteWithoutStyles, editText, styleOf,
    blankDoc, calcPrefs, setCalcPrefs, numberLocale, printSheet, isLocked, sheetHasLock, tellLocked, selectQuietly
}
from './grid.js';
import
{
    toggleStyleField, toggleLock, setStyleField, clearSelectionStyle, setOrClearStyleField, setColorBar, togglePainter,
    updateToolbarActiveState, mergeSelection, splitSelection, mergesInSelection, toggleFreezeColumns, toggleFreezeRows, openBorderPopup,
    closeBorderPopup, syncBorderPopupState, applyBorder, openNumFmtDialog,
    updateNumFmtPreview, confirmNumFmt, cancelNumFmt
}
from './format.js';
import
{
    decodeToDoc, encodeFromGrid
}
from './codec.js';

//------------------------------------------------------------------------//
// STATE

const O = AyniDoc;   // paths, the file label, the Open browser (../shared/ayni/ayni-doc.js)

// Folder for "Guardar como": Drive's ?dir=<folder>, else the files/ root.
const APP_DIR = O.appDirFromUrl();

// The browser never walks above the user's files/ root (the first path
// segment of APP_DIR — "files" when Calc is opened from the launcher).
const OPEN_ROOT = APP_DIR.split( '/' )[ 0 ] || 'files';

// Sample serial (2026-12-31 14:30) for the number-format dialog's live preview.
const NF_SAMPLE_DATE = Math.round( ( Date.UTC( 2026, 11, 31 ) - Date.UTC( 1899, 11, 30 ) ) / 86400000 ) + 14.5 / 24;

let borderWeight     = 'thin';   // sticky border-popup choices
let borderColorValue = '8B8E93';

// Offline-capable persistence (../shared/ayni/ayni-store.js), same as Write. Every
// save lands in a local IndexedDB cache and a write outbox BEFORE the PUT
// is attempted, so a caducated session or a dropped connection can no
// longer lose the sheet: it goes up on the next flush (reconnect, tab
// focus, or right after signing in again). binary:true - the bodies here
// are .xlsx/.csv bytes, not text.
// Interface strings: every one of them lives in shared/i18n/*.json.
const T = k => Ayni.t( k );

// conflicts: a save over a sheet changed on another device since it was
// opened is refused (shared/ayni/ayni-store.js, CONFLICTS).
const store = AyniStore.createStore( { apiBase: AyniNet.API_FILES, binary: true, conflicts: true } );

// The Open browser: a shared widget, this app only says what it lists.
// The open sheet - its path, whether it is someone else's, its name, the
// top-bar label, New / Open / Import / "Guardar como" / rename / Restore,
// start-up, the header plug and the autosave - is the one Write and Text
// use (shared/ayni/ayni-doc.js, THE OPEN DOCUMENT). Calc only says how a sheet
// becomes bytes and back, which files it can open, and keeps an
// extension on a rename.
const session = O.session( {
    app        : 'calc',
    store      : store,
    appDir     : APP_DIR,
    openRoot   : OPEN_ROOT,
    defaultName: T( 'calc.defaultFile' ),
    nameKey    : 'calc.defaultFile',
    formatKey  : 'calc.format',
    formats    : [ { value: 'xlsx', text: 'Excel (.xlsx)' }, { value: 'csv', text: 'CSV (.csv)' } ],
    pack       : false,                                         // "Guardar como" at the full sheet width
    openExts   : [ 'xlsx', 'csv' ],                             // what the Open dialog lists; any other format is turned away
    turnAwayEnd: '.',
    emptyKey   : 'calc.noSheets',
    // A draft is always .xlsx: a .csv would lose the formatting.
    encode     : function( path ) { return encodeFromGrid( path ? Ayni.extOf( path ) : 'xlsx' ); },
    load       : loadSheet,
    blank      : function() { initGrid( blankDoc() ); },     // in the font Settings picked
    renameName : keepExt,
    // THE LOSS GATE's hard stop, checked on every edit AND every write -
    // Ctrl+S and the pagehide flush never pass through an edit. Writing
    // somewhere NEW is let through (the "save a copy" way out of the
    // dialog) unless it is a .csv, which loses things wherever it goes.
    blocked    : function( path ) { return lossyBlocked( path ); },
    lossless   : function() { return keepsAll( session.path() ); },   // Restore's Undo, see keepsAll
    restoreBytes: restoreAsBytes,                                     // Restore swaps the FILES, see restoreAsBytes
    onSavedAs  : sheetSavedAs,
    // a cell half typed (maybe a formula picked with the mouse): the name can wait
    busy       : function() { const ed = table && table.getActiveEditor(); return !! ( ed && ed.isOpened() ); },
    // listen() alone leaves the keys on <body>: the grid needs DOM focus back
    focus      : function() { if( table ) { table.listen(); table.getFocusManager().focusOnHighlightedCell(); } }
} );

//--------------------------------------------------------------------//
// PHONE CHROME  (see the phone block in the CSS above)
//
// Two moves, both phone-only: the toolbar is ONE row of favourites with a
// "⋮" that opens the rest in place, and the whole strip folds away the
// moment a cell editor opens (the keyboard is about to take half the
// screen). The header's "Aa" brings it back.
//
// The file buttons are NOT one of those two moves any more: they are behind
// the header's "⋮" on every screen, PC included, because a toolbar with
// thirty-eight controls on it was no easier to read than a phone's.

const PHONE = window.matchMedia( '(max-width: 640px)' );

O.fileMenu( { btn: 'moreBtn', menu: 'topMenu',
              ids: [ 'newBtn', 'openBtn', 'recentBtn', 'saveBtn', 'importBtn', 'saveAsBtn', 'restoreBtn', 'lockBtn', 'printBtn', 'pdfBtn' ] } );

// Help on the "?" - the rows O.helpItems names (the menu bar's Help menu
// shows the same ones).
O.helpMenu( { stats: openStats, shortcuts: openShortcuts } );

// ---- the toolbar's group cards ----
// Four runs of near-identical buttons that cost fifteen slots on the bar and
// now cost four. Each card is an Ayni tool group (index.html: the trigger's
// popovertarget): the buttons are THE REAL ONES, sitting inside the cards, so
// their click handlers below are wired exactly as before and format.js still
// lights them up. Only `align` and `freeze` hold toggles, so only their
// triggers light up, by themselves (data-lit-by in index.html).

// Folding sets height:0 rather than display:none - Handsontable sizes
// itself to the space left over and re-renders on resize either way.
const fold = O.foldingToolbar( { toolbar: 'fmtToolbar', afterChange: function() { if( table ) table.refreshDimensions(); } } );

// Once at start-up and again whenever the phone is turned (shared/ayni/ayni-doc.js,
// phoneChrome): the "?" and the File button move between the header and the
// toolbar - the File button a .fmt-btn with the drop-down caret its neighbours
// carry on a PC - the menus close, the toolbar unfolds on a PC. (The coach
// marks skip a "?" they cannot see and try again later - shared/ui.js,
// coachTargets.)
function applyPhoneChrome()
{
    O.phoneChrome( PHONE.matches, {
        menus     : function() { return CHROME.on(); },
        tools     : 'fmtToolbar',
        helpBefore: 'moreToolsBtn',
        fileClass : function( btn, phone ) { btn.className = phone ? 'btn' : 'btn fmt-btn'; },
        fold      : function() { return fold; }
    } );
}

function wireStaticUI()
{
    registerUiLocale();
    wireSettings();

    // ---- phone chrome (see PHONE CHROME above) ----
    applyPhoneChrome();
    PHONE.addEventListener( 'change', applyPhoneChrome );

    // New, Open, Import, "Guardar como" and Restore are wired by the session
    // (shared/ayni/ayni-doc.js); the dialogs' × buttons and Escape once for every
    // app by shared/ui.js.

    // Border popup: position buttons are actions; weight/colour are sticky mode choices.
    document.getElementById( 'borderPopup' ).addEventListener( 'mousedown', function( e )
    {
        if( ! e.target.closest( '#borderColorLabel' ) ) e.preventDefault();   // keep the grid selection; let the colour picker open
    });
    document.getElementById( 'borderPopup' ).addEventListener( 'click', function( e )
    {
        const posBtn = e.target.closest( '[data-pos]' );
        if( posBtn ) { applyBorder( posBtn.dataset.pos ); return; }

        const wBtn = e.target.closest( '[data-weight]' );
        if( wBtn ) { borderWeight = wBtn.dataset.weight; syncBorderPopupState(); }
    });
    document.getElementById( 'borderColor' ).addEventListener( 'input', function( e )
    {
        borderColorValue = e.target.value.replace( '#', '' ).toUpperCase();
        syncBorderPopupState();
    });

    document.getElementById( 'numFmtCloseBtn'   ).addEventListener( 'click', cancelNumFmt );
    document.getElementById( 'numFmtConfirmBtn' ).addEventListener( 'click', confirmNumFmt );
    [ 'nfThousands', 'nfRedNeg', 'nfCurrency' ].forEach( function( id )
    {
        document.getElementById( id ).addEventListener( 'input', updateNumFmtPreview );
    });
    [ 'nfDecimals', 'nfCurrencyPos', 'nfDatePattern' ].forEach( function( id )     // Ayni list pickers
    {
        document.getElementById( id ).addEventListener( 'ayni:change', updateNumFmtPreview );
    });

    // Outside click / ESC dismiss the border popup and any open dialog.
    document.addEventListener( 'click', function( e )
    {
        const pop = document.getElementById( 'borderPopup' );
        if( pop.matches( ':popover-open' ) && ! pop.contains( e.target ) && ! e.target.closest( '#fmtBorderBtn' ) )
            closeBorderPopup();
    });

    // A press anywhere off the grid - the header (the window's title bar on
    // the desktop, dragged from there too), the toolbar, the sheet tabs -
    // took the keys away from the cells, so Ctrl+Z and the arrows did
    // nothing until a cell was clicked again. They go back to the grid after
    // the press and after the click it ends in (a drag eats that click),
    // unless that press moved them somewhere that wants them: a field, an
    // open menu, popup or dialog, or a cell being typed into.
    const backToGrid = function( e )
    {
        if( ! e.target || ! e.target.closest || e.target.closest( '#gridHost' ) ) return;
        setTimeout( function()
        {
            if( ! table || matchMedia( '(pointer: coarse)' ).matches ) return;
            const ed = table.getActiveEditor();
            if( ed && ed.isOpened() ) return;
            const a = document.activeElement;
            if( a && a.matches( 'input, [role="combobox"], textarea, [contenteditable=""], [contenteditable="true"]' ) && ! a.closest( '#gridHost' ) ) return;
            if( document.querySelector( '.popup.open, .panel.menu:popover-open, .panel.popup:popover-open, dialog.panel[open]' ) ) return;
            table.listen();
            table.getFocusManager().focusOnHighlightedCell();
        }, 0 );
    };
    document.addEventListener( 'pointerdown', backToGrid );
    document.addEventListener( 'click',       backToGrid );
    document.addEventListener( 'keydown', function( e )
    {
        // Ctrl/Cmd+S: save now (an untitled sheet goes to "Guardar como"), as in Text and Write:
        // that exact combo (Ctrl+Shift+S is not it), and over a dialog it just does nothing.
        if( e.code === 'KeyS' && ( e.ctrlKey || e.metaKey ) && ! e.altKey && ! e.shiftKey )
        {
            e.preventDefault();
            if( ! document.querySelector( 'dialog.panel[open]' ) ) saveNow();
            return;
        }
        // Ctrl/Cmd+P: the sheet, not the page (grid.js, PRINT) - the browser's
        // own would print one screenful of grid. Over a dialog it does nothing.
        if( e.code === 'KeyP' && ( e.ctrlKey || e.metaKey ) && ! e.altKey && ! e.shiftKey )
        {
            e.preventDefault();
            if( ! document.querySelector( 'dialog.panel[open]' ) ) printSheet( false );
            return;
        }
        // Ctrl/Cmd+B, I, U format the selection — unless something is being
        // typed into, where they belong to the text.
        //
        // "Is a text field focused?" is the wrong test here: Handsontable
        // keeps focus in a hidden <textarea class="input"> whenever the grid is active, so
        // a plain input/textarea check never lets these through at all. What
        // actually matters is whether the CELL EDITOR is open, plus every
        // field of ours outside the grid: the formula row's two boxes and a
        // dialog's (a rename, "Guardar como", the fx search), where Ctrl+B
        // bolded the cells behind the dialog.
        if( ( e.ctrlKey || e.metaKey ) && ! e.altKey && 'biu'.indexOf( e.key.toLowerCase() ) !== -1 )
        {
            if( typingOutsideGrid( e.target ) ) return;
            if( ! table || ! lastSelection ) return;

            const editor = table.getActiveEditor && table.getActiveEditor();
            if( editor && typeof editor.isOpened === 'function' && editor.isOpened() ) return;

            e.preventDefault();
            toggleStyleField( { b: 'bold', i: 'italic', u: 'underline' }[ e.key.toLowerCase() ] );
            return;
        }
        // Ctrl/Cmd+Shift+V: paste without the copied cells' formatting. Caught
        // here rather than left to Handsontable, whose own paste always lays
        // the styles back down (see CLIPBOARD STYLES in grid.js). Same guards
        // as the three above: the cell editor and the formula row own their
        // own keys.
        if( ( e.ctrlKey || e.metaKey ) && e.shiftKey && ! e.altKey && e.code === 'KeyV' )
        {
            if( typingOutsideGrid( e.target ) ) return;
            if( ! table || ! lastSelection ) return;

            const cellEditor = table.getActiveEditor && table.getActiveEditor();
            if( cellEditor && typeof cellEditor.isOpened === 'function' && cellEditor.isOpened() ) return;

            e.preventDefault();
            clipPastePlain();
            return;
        }
        // Escape on the border popup; the "⋮" menu and every dialog are closed by shared/ui.js.
        if( e.key === 'Escape' && document.getElementById( 'borderPopup' ).matches( ':popover-open' ) )
        {
            e.preventDefault();
            closeBorderPopup();
        }
    });

    // The plugin's own calls: Handsontable 18 has no table.undo() / redo().
    document.getElementById( 'undoBtn'  ).addEventListener( 'click', function() { table.getPlugin( 'undoRedo' ).undo(); } );
    document.getElementById( 'redoBtn'  ).addEventListener( 'click', function() { table.getPlugin( 'undoRedo' ).redo(); } );

    // The Edit drop-down and the File list's Recent / Save: the menus' own entries.
    document.getElementById( 'editBtn' ).addEventListener( 'click', function( e )
    {
        e.stopPropagation();
        menus.openItems( CLIP_ITEMS.concat( [ { sep: true }, ADD_COMMENT ] ), this );   // a second press closes it
    } );
    document.getElementById( 'saveBtn'   ).addEventListener( 'click', function() { saveNow(); } );
    document.getElementById( 'printBtn'  ).addEventListener( 'click', function() { printSheet( false ); } );
    document.getElementById( 'pdfBtn'    ).addEventListener( 'click', function() { printSheet( true );  } );
    document.getElementById( 'recentBtn' ).addEventListener( 'click', function()
    {
        const btn = document.getElementById( 'moreBtn' );
        setTimeout( function() { menus.openItems( session.recentItems, btn.getBoundingClientRect() ); }, 0 );
    } );

    document.getElementById( 'fxBtn'        ).addEventListener( 'click', openFxPicker );
    document.getElementById( 'fxSearch'     ).addEventListener( 'input', function( e ) { renderFxList( e.target.value ); } );
    wireFormulaPanel();

    // The loss gate's three ways out. The "x" (and Escape) are wired by
    // shared/ui.js and mean "do not write" — the edit stays in the grid,
    // the file on disk is untouched, and the dialog comes back on the next
    // save. So only the other two need a handler here.
    document.getElementById( 'lossyAnywayBtn' ).addEventListener( 'click', function()
    {
        // For this file, until it is closed - or for the .csv it was about.
        if( gateHeld === session.path() )               doc.lossyAck = true;
        if( gateHeld && Ayni.extOf( gateHeld ) === 'csv' ) doc.csvOk    = gateHeld;
        document.getElementById( 'lossyBackdrop' ).close();

        // Asked from "Guardar como" (office.js asks the gate before it
        // writes, the sheet still open under it): that save goes on.
        const saveAs = document.getElementById( 'saveAsBackdrop' );
        if( saveAs && saveAs.open ) document.getElementById( 'saveAsConfirmBtn' ).click();
        else                                                saveNow();
    } );
    document.getElementById( 'lossyCopyBtn' ).addEventListener( 'click', function()
    {
        document.getElementById( 'lossyBackdrop' ).close();
        session.openSaveAs();                // a copy Calc CAN write, original intact
    } );
    document.getElementById( 'fxList'       ).addEventListener( 'click', function( e )
    {
        const btn = e.target.closest( '.fx-item' );
        if( btn ) insertFunction( btn.dataset.fn );
    });

    document.getElementById( 'insRowBtn' ).addEventListener( 'click', function() { if( lastSelection ) table.alter( 'insert_row_below', lastSelection.r1 ); } );
    document.getElementById( 'delRowBtn' ).addEventListener( 'click', function() { if( lastSelection ) table.alter( 'remove_row', lastSelection.r1, lastSelection.r2 - lastSelection.r1 + 1 ); } );
    document.getElementById( 'insColBtn' ).addEventListener( 'click', function() { if( lastSelection ) table.alter( 'insert_col_end', lastSelection.c1 ); } );
    document.getElementById( 'delColBtn' ).addEventListener( 'click', function() { if( lastSelection ) table.alter( 'remove_col', lastSelection.c1, lastSelection.c2 - lastSelection.c1 + 1 ); } );
    document.getElementById( 'addSheetBtn' ).addEventListener( 'click', addSheet );
    document.getElementById( 'delSheetBtn' ).addEventListener( 'click', deleteActiveSheet );

    // Ayni list pickers in the toolbar; the size is a combo box: a typed size that is not one (or out of
    // Excel's 1-409) changes nothing, and the cell's own size comes back
    document.getElementById( 'fmtFontFamily' ).addEventListener( 'ayni:change', function( e ) { setOrClearStyleField( 'fontFamily', e.detail.value ); } );
    document.getElementById( 'fmtFontSize'   ).addEventListener( 'ayni:change', function( e )
    {
        const v = e.detail.value.replace( ',', '.' ), n = Number( v );
        if( v && ! ( n >= 1 && n <= 409 ) ) { updateToolbarActiveState(); return; }
        setOrClearStyleField( 'size', v ? n : null );
    } );

    document.getElementById( 'fmtBoldBtn'        ).addEventListener( 'click', function() { toggleStyleField( 'bold' ); } );
    document.getElementById( 'fmtItalicBtn'      ).addEventListener( 'click', function() { toggleStyleField( 'italic' ); } );
    document.getElementById( 'fmtUnderlineBtn'   ).addEventListener( 'click', function() { toggleStyleField( 'underline' ); } );
    document.getElementById( 'fmtBorderBtn'      ).addEventListener( 'click', function( e )
    {
        e.stopPropagation();
        const pop = document.getElementById( 'borderPopup' );
        if( pop.matches( ':popover-open' ) ) closeBorderPopup();
        else                                 openBorderPopup();
    });
    document.getElementById( 'fmtAlignLeftBtn'   ).addEventListener( 'click', function() { setStyleField( 'align', 'left'   ); } );
    document.getElementById( 'fmtAlignCenterBtn' ).addEventListener( 'click', function() { setStyleField( 'align', 'center' ); } );
    document.getElementById( 'fmtAlignRightBtn'  ).addEventListener( 'click', function() { setStyleField( 'align', 'right'  ); } );
    document.getElementById( 'fmtValignTopBtn'   ).addEventListener( 'click', function() { setStyleField( 'valign', 'top'    ); } );
    document.getElementById( 'fmtValignMiddleBtn').addEventListener( 'click', function() { setStyleField( 'valign', 'middle' ); } );
    document.getElementById( 'fmtValignBottomBtn').addEventListener( 'click', function() { setStyleField( 'valign', 'bottom' ); } );
    document.getElementById( 'fmtWrapBtn'        ).addEventListener( 'click', function() { toggleStyleField( 'wrap' ); } );
    document.getElementById( 'fmtLockBtn'        ).addEventListener( 'click', toggleLock );
    document.getElementById( 'fmtPainterBtn'     ).addEventListener( 'click', togglePainter );
    document.getElementById( 'fmtClearBtn'       ).addEventListener( 'click', clearSelectionStyle );
    document.getElementById( 'fmtFontColor'      ).addEventListener( 'input', function( e ) { setStyleField( 'color', e.target.value.replace( '#', '' ).toUpperCase() ); setColorBar( e.target ); } );
    document.getElementById( 'fmtFillColor'      ).addEventListener( 'input', function( e ) { setStyleField( 'bg',    e.target.value.replace( '#', '' ).toUpperCase() ); setColorBar( e.target ); } );
    document.getElementById( 'fmtFontColorClear' ).addEventListener( 'click', function() { setOrClearStyleField( 'color', '' ); } );
    document.getElementById( 'fmtFillColorClear' ).addEventListener( 'click', function() { setOrClearStyleField( 'bg',    '' ); } );
    document.getElementById( 'fmtNumFormat'      ).addEventListener( 'ayni:change', function( e )
    {
        const cat = e.detail.value;   // picking the cell's own category again reopens its dialog too

        if( cat === 'general' ) setOrClearStyleField( 'numFmt', '' );
        else                    openNumFmtDialog( cat );
    });

    document.getElementById( 'fmtMergeBtn' ).addEventListener( 'click', mergeSelection );
    document.getElementById( 'fmtSplitBtn' ).addEventListener( 'click', splitSelection );
    document.getElementById( 'nameBox' ).addEventListener( 'keydown', function( e )
    {
        if( e.key === 'Enter' )  { e.preventDefault(); gotoReference( e.target.value ); }
        if( e.key === 'Escape' ) { e.preventDefault(); refreshNameBox(); table.listen(); }
    } );
    document.getElementById( 'nameBox' ).addEventListener( 'blur', refreshNameBox );

    // The formula bar (see THE FORMULA BAR below). Enter writes it into the
    // cell and moves down, as every spreadsheet does; Escape gives up and
    // hands the keyboard back to the grid. Leaving the bar with something
    // typed in it writes it too — clicking a toolbar button must not throw
    // the edit away — and that is why a commit always goes to the cell the
    // bar was FILLED FROM, never to whatever is selected by then.
    const fBar = document.getElementById( 'formulaBar' );

    fBar.addEventListener( 'input', function() { barDirty = true; } );
    fBar.addEventListener( 'blur',  function() { commitFormulaBar( false ); refreshFormulaBar(); } );
    fBar.addEventListener( 'keydown', function( e )
    {
        if( e.key === 'Enter' )
        {
            e.preventDefault();
            commitFormulaBar( true );
        }
        if( e.key === 'Escape' )
        {
            e.preventDefault();
            barDirty = false;
            e.target.blur();          // the refresh only fills a box nobody is typing in
            refreshFormulaBar();
            table.listen();
        }
    } );

    document.getElementById( 'sortAscBtn'      ).addEventListener( 'click', function() { sortByColumn( false ); } );
    document.getElementById( 'sortDescBtn'     ).addEventListener( 'click', function() { sortByColumn( true  ); } );

    document.getElementById( 'fmtFreezeBtn'    ).addEventListener( 'click', toggleFreezeColumns );
    document.getElementById( 'fmtFreezeRowBtn' ).addEventListener( 'click', toggleFreezeRows );

    // Toolbar buttons must not steal focus from the grid — mousedown would blur the
    // active cell/clear its selection before the click handler ever runs.
    document.querySelectorAll( '.fmt-btn' ).forEach( function( btn ) { btn.addEventListener( 'mousedown', function( e ) { e.preventDefault(); } ); } );

    // ---- toolbar or pull-down menus (see PULL-DOWN MENUS below) ----
    // The bar itself was built and wired when `menus` was created; this
    // only hangs the two header buttons and paints the remembered choice.
    CHROME.wire();
    CHROME.apply();
}

// A text field that is not the grid's own (the cell editor and the grid's
// focus catcher both live inside #gridHost): its keys are its own.
function typingOutsideGrid( el )
{
    if( ! el || ! el.closest || el.closest( '#gridHost' ) ) return false;
    return el.isContentEditable || el.tagName === 'TEXTAREA' ||
           ( el.tagName === 'INPUT' && /^(text|search|email|url|tel|password|number)$/.test( el.type ) );
}

// Handsontable only ships an en-US dictionary here, so the one the app uses
// is built at runtime: start from en-US and translate the phrases this
// app's context menu can surface, from shared/i18n/*.json. Anything not
// listed stays as en-US. Registered under the fixed code HT_LOCALE
// whatever the language is, so `language:` below never has to change.
const HT_LOCALE = 'nayive';

function registerUiLocale()
{
    const en = Handsontable.languages.getLanguageDictionary( 'en-US' );

    const t =
    {
        'Insert row above'    : T( 'calc.ht.insRowAbove' ),
        'Insert row below'    : T( 'calc.ht.insRowBelow' ),
        'Insert column left'  : T( 'calc.ht.insColLeft' ),
        'Insert column right' : T( 'calc.ht.insColRight' ),
        'Remove row'          : T( 'calc.ht.rmRow' ),
        'Remove rows'         : T( 'calc.ht.rmRows' ),
        'Remove column'       : T( 'calc.ht.rmCol' ),
        'Remove columns'      : T( 'calc.ht.rmCols' ),
        'Undo'                : T( 'ui.undo' ),
        'Redo'                : T( 'ui.redo' ),
        'Copy'                : T( 'ui.copy' ),
        'Cut'                 : T( 'ui.cut' ),
        'Merge cells'         : T( 'calc.mergeCells' ),
        'Unmerge cells'       : T( 'calc.ht.unmerge' ),
        'Borders'             : T( 'calc.borders' ),
        'Top'                 : T( 'calc.ht.top' ),
        'Right'               : T( 'calc.ht.right' ),
        'Bottom'              : T( 'calc.ht.bottom' ),
        'Left'                : T( 'calc.ht.left' ),
        'Remove border(s)'    : T( 'calc.ht.rmBorders' ),
        'Add comment'         : T( 'calc.ht.addComment' ),
        'Edit comment'        : T( 'calc.ht.editComment' ),
        'Delete comment'      : T( 'calc.ht.delComment' ),
        'Read-only comment'   : T( 'calc.ht.roComment' ),
        'No available options': T( 'calc.ht.noOptions' ),
        'OK'                  : T( 'ui.accept' ),
        'Cancel'              : T( 'ui.cancel' )
    };

    const dict = {};

    Object.keys( en ).forEach( function( key )
    {
        const val = en[ key ];
        dict[ key ] = Array.isArray( val )
                    ? val.map( function( s ) { return t[ s ] || s; } )
                    : ( t[ val ] || val );
    });

    dict.languageCode = HT_LOCALE;

    Handsontable.languages.registerLanguageDictionary( dict );
}

//------------------------------------------------------------------------//
// THE SHEET AS A FILE  (what the session in shared/ayni/ayni-doc.js needs from Calc)

// A body on screen: opened, imported, the device draft (always .xlsx) or
// the .bak copy. A file Calc cannot read throws, and the session says so.
async function loadSheet( body, name, how )
{
    NayiveUI.refuseOfficeLocked( body );      // an Excel password: says so, throws
    initGrid( await decodeToDoc( body, how === 'draft' ? 'xlsx' : Ayni.extOf( name ) ) );

    // A sheet the codec could not read opens EMPTY (codec.js, sh.unread), and
    // a save would write it empty over the real one. That file is read-only:
    // the store refuses every write to it, and says why, and the loss gate
    // offers no "Guardar igualmente" (lossyBlocked). A copy under another
    // name can still be made. `name` is the file's path for these two.
    if( how === 'open' || how === 'restore' )
    {
        if( doc.sheets.some( function( sh ) { return sh.unread; } ) ) store.block( name );
        else if( store.isBlocked( name ) === 'bad' )                   store.unblock( name );
    }
}

// A rename keeps the file's own extension whatever was typed, so a stray
// or wrong one can't make the sheet look like another format.
function keepExt( typed, path )
{
    const ext  = Ayni.extOf( path );
    const base = typed.replace( /\.[a-z0-9]+$/i, '' );
    return ext ? base + '.' + ext : base;
}

// What "Guardar como" just wrote came out of Calc's own model, so it holds
// nothing the next save could destroy. The original keeps its charts.
//
// Only when it went to ANOTHER file, though. "Guardar como" under the same
// name is refused by the gate like any save there - and clearing the list
// then let the next autosave write over the pivots without asking.
// lossyBlocked() records which file was open when the save-as write was
// checked: by the time this runs, the save-as has made `path` the open one.
function sheetSavedAs( path )
{
    if( ! ( path in gateFrom ) || gateFrom[ path ] === path ) return;

    doc.lossy    = [];
    doc.lossyAck = false;
}

//------------------------------------------------------------------------//
// NAME BOX, FORMULA BAR AND SELECTION TOTALS
//
// All three hang off one thing: whatever is selected. afterSelectionEnd
// already fires for every way a selection can change, so all three are
// refreshed there — the formula bar from afterChange as well, since undo,
// paste and fx change the cell under the cursor without moving it.

function refreshNameBox()
{
    const box = document.getElementById( 'nameBox' );
    if( ! box || box === document.activeElement ) return;   // don't fight what is being typed

    if( ! lastSelection ) { box.value = ''; return; }

    const a = encodeCell( { r: lastSelection.r1, c: lastSelection.c1 } );
    const b = encodeCell( { r: lastSelection.r2, c: lastSelection.c2 } );

    box.value = ( a === b ) ? a : ( a + ':' + b );
}

// "B12", "b12", "B2:D5", or "Notas!A1" to land on another sheet.
function gotoReference( raw )
{
    const text = String( raw || '' ).trim();
    if( ! text ) return;

    let ref = text;
    const bang = text.lastIndexOf( '!' );

    if( bang !== -1 )
    {
        // Sheet names are case-blind, as in Excel; 'It''s'!A1 is "It's".
        // A hidden sheet cannot be gone to: no tab would show it.
        const quoted = /^'[\s\S]*'$/.test( text.slice( 0, bang ) );
        const wanted = ( quoted ? text.slice( 1, bang - 1 ).replace( /''/g, "'" ) : text.slice( 0, bang ) ).toLowerCase();
        const i      = doc.sheets.findIndex( function( sh ) { return ! sh.hidden && sh.name.toLowerCase() === wanted; } );

        if( i === -1 ) { Ayni.toast( 'warn', T( 'calc.gotoNoSheet' ) ); return; }

        ref = text.slice( bang + 1 );
        if( i !== doc.active ) switchToSheet( i );
    }

    // decodeRange happily returns nonsense for nonsense, so the result is
    // checked rather than trusted.
    let r;
    try { r = decodeRange( ref.toUpperCase().replace( /\$/g, '' ) ); }
    catch( _ ) { r = null; }

    if( ! r || ! isFinite( r.s.r ) || ! isFinite( r.s.c ) || r.s.r < 0 || r.s.c < 0 )
    {
        Ayni.toast( 'warn', T( 'calc.gotoBadRef' ) );
        return;
    }

    const lastRow = table.countRows() - 1;
    const lastCol = table.countCols() - 1;
    const r1 = Math.min( r.s.r, lastRow ), c1 = Math.min( r.s.c, lastCol );
    const r2 = Math.min( isFinite( r.e.r ) ? r.e.r : r.s.r, lastRow );
    const c2 = Math.min( isFinite( r.e.c ) ? r.e.c : r.s.c, lastCol );

    selectQuietly( r1, c1, r2, c2 );
    table.listen();
}

//---- THE FORMULA BAR ---------------------------------------------------
//
// The second way to edit a cell, the one LibreOffice Calc and Excel have:
// the bar shows what the cell HOLDS — the formula, not the number it shows
// — and typing there and pressing Enter writes it exactly as typing in the
// cell does (table.setDataAtCell, the very call the fx picker uses).
// Editing IN PLACE is untouched; while that is going on the bar MIRRORS
// the open editor, so the two never disagree.
//
// Pointing at cells with the mouse (POINTING below) belongs to the cell
// editor only: with the bar focused, a click on the grid just goes there.

let barDirty = false;   // something was typed in the bar since it was last filled
let barCell  = null;    // the cell it was filled from — the only cell a commit writes to

// What the cell HOLDS. getSourceDataAtCell reads the very store the file is
// saved from (see stashActiveSheet), so the bar and the file always agree;
// getDataAtCell would hand back HyperFormula's answer instead. It is written
// as it is edited (grid.js, editText): a number with the language's decimal
// mark, text that looks like a number with its apostrophe - so Enter in the
// bar stores each as what it was.
function cellSourceText( r, c )
{
    return table ? editText( table.getSourceDataAtCell( r, c ), r, c ) : '';
}

function refreshFormulaBar()
{
    const bar = document.getElementById( 'formulaBar' );
    if( ! bar || bar === document.activeElement ) return;   // don't fight what is being typed

    barDirty  = false;
    barCell   = lastSelection ? { r: lastSelection.r1, c: lastSelection.c1 } : null;
    bar.value = barCell ? cellSourceText( barCell.r, barCell.c ) : '';
}

// Write the bar into ITS cell — the one it was filled from. Enter then moves
// on to the row below and gives the grid the keyboard back; a plain blur
// (a toolbar button, another window) only writes and leaves the grid alone.
function commitFormulaBar( move )
{
    const bar = document.getElementById( 'formulaBar' );
    const at  = barCell;
    if( ! table || ! at ) return;

    if( barDirty )
    {
        barDirty = false;               // cleared FIRST: the write refreshes the bar
        table.setDataAtCell( at.r, at.c, bar.value );
    }

    if( ! move ) return;

    bar.blur();                         // so the refreshes below are not fought off
    selectQuietly( Math.min( at.r + 1, table.countRows() - 1 ), at.c );
    table.listen();
}

// While a cell is edited IN PLACE the bar shows the same text, live —
// including a reference just pointed at, which changes the formula as much
// as a keystroke does. A mirror only: what is typed goes on going into the
// cell editor, and the bar is filled from the cell again when it closes.
function mirrorEditorToBar()
{
    const bar = document.getElementById( 'formulaBar' );
    const ed  = table && table.getActiveEditor();

    if( ! bar || bar === document.activeElement ) return;
    if( ! ed || ! ed.isOpened() || ! ed.TEXTAREA ) return;

    barDirty  = false;                  // the cell's text, not something typed here
    bar.value = ed.TEXTAREA.value;
}

// Sum, average and count of the selection, off the COMPUTED values — a
// formula cell should count for what it shows, not for its source text.
function refreshSelStats()
{
    const el = document.getElementById( 'selStats' );
    if( ! el ) return;

    if( ! lastSelection || ! table ) { el.innerHTML = ''; return; }

    let sum = 0, numbers = 0, filled = 0;

    // One read for the whole block: a cell at a time stalled Ctrl+A on a big
    // sheet. Only real numbers add up, as in SUM: text that looks like one
    // ("3,5" from a file) counts as filled, not as a number.
    table.getData( Math.max( 0, lastSelection.r1 ), Math.max( 0, lastSelection.c1 ), lastSelection.r2, lastSelection.c2 ).forEach( function( row )
    {
        row.forEach( function( v )
        {
            if( v === null || v === undefined || v === '' ) return;

            filled++;
            if( typeof v === 'number' && isFinite( v ) ) { sum += v; numbers++; }
        });
    });

    if( ! filled ) { el.innerHTML = ''; return; }

    // The interface language's marks (Ayni.i18n.lang(), not whatever the
    // browser is set to) - or the one picked in Settings, as in the grid.
    const fmt  = function( n ) { return n.toLocaleString( numberLocale(), { maximumFractionDigits: 2 } ); };
    const cell = function( label, value ) { return '<span>' + label + ' <b>' + value + '</b></span>'; };

    const parts = [];

    if( numbers )
    {
        parts.push( cell( T( 'calc.statSum' ), fmt( sum ) ) );
        parts.push( cell( T( 'calc.statAvg' ), fmt( sum / numbers ) ) );
    }
    parts.push( cell( T( 'calc.statCount' ), String( filled ) ) );

    el.innerHTML = parts.join( '' );
}

//------------------------------------------------------------------------//
// FUNCTION PICKER (fx) — a curated list of the functions HyperFormula already
// executes; this only adds a way to browse/insert them without typing from memory.

const FUNCTIONS =
[
    { name: 'SUM',         desc: T( 'calc.fxSum' ) },
    { name: 'AVERAGE',     desc: T( 'calc.fxAverage' ) },
    { name: 'COUNT',       desc: T( 'calc.fxCount' ) },
    { name: 'COUNTA',      desc: T( 'calc.fxCounta' ) },
    { name: 'MAX',         desc: T( 'calc.fxMax' ) },
    { name: 'MIN',         desc: T( 'calc.fxMin' ) },
    { name: 'IF',          desc: T( 'calc.fxIf' ) },
    { name: 'IFERROR',     desc: T( 'calc.fxIfError' ) },
    { name: 'AND',         desc: T( 'calc.fxAnd' ) },
    { name: 'OR',          desc: T( 'calc.fxOr' ) },
    { name: 'NOT',         desc: T( 'calc.fxNot' ) },
    { name: 'SUMIF',       desc: T( 'calc.fxSumIf' ) },
    { name: 'COUNTIF',     desc: T( 'calc.fxCountIf' ) },
    { name: 'ROUND',       desc: T( 'calc.fxRound' ) },
    { name: 'ABS',         desc: T( 'calc.fxAbs' ) },
    { name: 'SQRT',        desc: T( 'calc.fxSqrt' ) },
    { name: 'POWER',       desc: T( 'calc.fxPower' ) },
    { name: 'CONCATENATE', desc: T( 'calc.fxConcat' ) },
    { name: 'LEN',         desc: T( 'calc.fxLen' ) },
    { name: 'TRIM',        desc: T( 'calc.fxTrim' ) },
    { name: 'UPPER',       desc: T( 'calc.fxUpper' ) },
    { name: 'LOWER',       desc: T( 'calc.fxLower' ) },
    { name: 'TODAY',       desc: T( 'calc.fxToday' ) },
    { name: 'NOW',         desc: T( 'calc.fxNow' ) },
    { name: 'VLOOKUP',     desc: T( 'calc.fxVlookup' ) },
    { name: 'INDEX',       desc: T( 'calc.fxIndex' ) },
    { name: 'MATCH',       desc: T( 'calc.fxMatch' ) }
];

function openFxPicker()
{
    if( ! lastSelection ) return;

    document.getElementById( 'fxSearch' ).value = '';
    renderFxList( '' );
    document.getElementById( 'fxBackdrop' ).showModal();
    document.getElementById( 'fxSearch' ).focus();
}

function renderFxList( filterText )
{
    const list = document.getElementById( 'fxList' );
    const q    = Ayni.matcher( filterText );       // the one search rule (Ayni)
    const rows = FUNCTIONS.filter( function( f ) { return ! q || q( f.name ); } );

    list.innerHTML = rows.length
        ? fxRowsHtml( rows )
        : '<div class="fx-empty" data-i18n="calc.noFxMatch"></div>';
}

// One row per function, name and what it does. The formula editor's list too.
function fxRowsHtml( rows )
{
    return rows.map( function( f ) { return '<button type="button" class="fx-item" data-fn="' + f.name + '"><b>' + f.name + '</b><span>' + f.desc + '</span></button>'; } ).join( '' );
}

// A selection of several cells becomes the function's argument, SUM(A1:A10),
// and the formula goes BELOW it: in the first empty cell of its first column
// under the range. Written into the range's own first cell, as it was, the
// formula was its own argument (a circular reference) and that cell's value
// was gone. On ONE cell nothing is written: the cell editor opens with
// "=SUM(" in it, for the cells to be typed or pointed at (POINTING in
// grid.js), and Escape leaves the cell as it was.
function insertFunction( name )
{
    if( ! lastSelection ) return;

    const s = lastSelection;

    document.getElementById( 'fxBackdrop' ).close();

    if( s.r1 === s.r2 && s.c1 === s.c2 )
    {
        selectQuietly( s.r1, s.c1 );
        table.listen();

        // beginEditing() below skips the grid's own lock check (it is made
        // only when Handsontable opens the editor itself).
        if( isLocked( activeSheet, s.r1, s.c1 ) ) { tellLocked(); return; }

        // Opened the way a keystroke opens it, then "typed" into: a text
        // handed to beginEditing() would open it in F2 mode, where the arrow
        // keys move the caret instead of pointing at cells.
        const ed = table.getActiveEditor();
        const ta = ed && ed.TEXTAREA;
        if( ! ta ) return;

        ed.beginEditing();
        ta.value = '=' + name + '(';
        ta.setSelectionRange( ta.value.length, ta.value.length );
        ta.dispatchEvent( new Event( 'input', { bubbles: true } ) );
        return;
    }

    const arg = encodeCell( { r: s.r1, c: s.c1 } ) + ':' + encodeCell( { r: s.r2, c: s.c2 } );

    let r = s.r2 + 1;
    while( r < table.countRows() && cellSourceText( r, s.c1 ) !== '' ) r++;

    // Refused before anything changes: no row added for a formula that cannot land.
    if( isLocked( activeSheet, r, s.c1 ) ) { tellLocked(); return; }

    if( r >= table.countRows() ) table.alter( 'insert_row_below', table.countRows() - 1 );

    table.setDataAtCell( r, s.c1, '=' + name + '(' + arg + ')' );
    selectQuietly( r, s.c1 );
    table.listen();
}

//------------------------------------------------------------------------//
// THE LOSS GATE
//
// Calc rewrites the whole file on every save, out of a model that does not
// hold everything an .xlsx can carry (see detectLossy). Until it does, the
// honest move is to say so BEFORE the first write instead of quietly
// dropping the user's charts. Raised once per open file, from the two
// places a write can start: the debounced autosave and Ctrl+S.

function lossyDialogIsOpen()
{
    const el = document.getElementById( 'lossyBackdrop' );
    return !! el && el.open;
}

// Restore's Undo (shared/ayni/ayni-doc.js) puts Calc's own copy of what was on screen
// back, and saves it over the file. Only when that copy loses nothing: nothing
// the file has that Calc cannot write (unless "Guardar igualmente" was said),
// nothing on screen a .csv cannot hold. Otherwise Restore asks, with no Undo.
function keepsAll( path )
{
    if( doc.lossy.length && ! doc.lossyAck ) return false;
    return Ayni.extOf( path || '' ) !== 'csv' || ! csvLosses().length;
}

// "Restaurar la copia anterior" (shared/ayni/ayni-doc.js, swapFiles): true = the two
// files swap as BYTES on the server instead of going through Calc's model.
// So when either side has what Calc cannot write - the sheet on screen (its
// file's loss list, "Guardar igualmente" said or not, or what a .csv cannot
// hold) or the copy coming back. Through the model, both copies lost it.
// A copy that cannot be read at all throws: nothing is written then.
async function restoreAsBytes( copy, path )
{
    if( doc.lossy.length || ! keepsAll( path ) ) return true;
    return ( await decodeToDoc( copy, Ayni.extOf( path ) ) ).lossy.length > 0;
}

// What a .csv cannot hold of what is on screen: it keeps the values of one
// sheet and nothing else. Each entry is an i18n key, like doc.lossy's.
function csvLosses()
{
    const out = [];
    if( ! table ) return out;

    if( doc.sheets.length > 1 ) out.push( 'calc.lossyCsvSheets' );

    const formula = function( v ) { return typeof v === 'string' && v.length > 1 && v.charAt( 0 ) === '='; };
    if( table.getSourceData().some( function( row ) { return row && row.some( formula ); } ) )
        out.push( 'calc.lossyCsvFormulas' );

    // Only a look that shows. Not the number format (a date or an amount is
    // written out through it, with "." as the decimal mark: codec.js,
    // csvNumber), nor the font a file puts on every cell, nor plain black text.
    // Whole rows and columns count too (see THE LOOK OF A CELL in grid.js).
    const shows = function( st )
    {
        st = st || {};
        return !! ( st.bold || st.italic || st.underline || st.bg || st.border || ( st.align && st.align !== 'general' ) ||
                    ( st.color && st.color !== '000000' ) );
    };
    const looks = Object.keys( activeSheet.cellStyles ).some( function( addr ) { return shows( activeSheet.cellStyles[ addr ] ); } ) ||
                  ( activeSheet.rowStyles || [] ).some( shows ) || ( activeSheet.colStyles || [] ).some( shows );
    const notes = ( table.getCellsMeta() || [] ).some( function( m ) { return m && m.comment && m.comment.value; } );

    // Locked cells too: a .csv has no lock.
    if( looks || notes || activeSheet.merges.length || Object.keys( activeSheet.links ).length || sheetHasLock( activeSheet ) )
        out.push( 'calc.lossyCsvFormat' );

    return out;
}

// For each path the gate was asked about, the file open at the time. The
// save-as write is checked BEFORE the save-as makes its path the open one,
// so sheetSavedAs can tell a copy from a save over the file itself.
const gateFrom = {};

let gateHeld = null;   // the path the loss dialog was opened for

// True = "do not write" `path`. Opens the dialog the first time it says so.
// What this file has that Calc cannot write counts only for the file itself;
// what a .csv cannot hold counts wherever the .csv goes.
function lossyBlocked( path )
{
    gateFrom[ path ] = session.path();

    // "Guardar igualmente" counts for what it was said about: the open file
    // (lossyAck), or one .csv (csvOk) - not for a .csv copy made later.
    const list = ( path === session.path() && ! doc.lossyAck ? doc.lossy : [] )
                 .concat( Ayni.extOf( path ) === 'csv' && doc.csvOk !== path ? csvLosses() : [] );

    if( ! list.length ) return false;

    if( ! lossyDialogIsOpen() )
    {
        gateHeld = path;

        // A sheet that could not be read would be saved EMPTY: no "anyway".
        document.getElementById( 'lossyAnywayBtn' ).hidden = list.indexOf( 'calc.lossyUnread' ) !== -1;

        const ul = document.getElementById( 'lossyList' );
        ul.innerHTML = list.map( function( k )
        {
            const li = document.createElement( 'li' );
            li.textContent = T( k );
            return li.outerHTML;
        } ).join( '' );

        document.getElementById( 'lossyBackdrop' ).showModal();
    }

    return true;
}

// Every edit lands here. Someone else's sheet, an untitled one (the
// device draft) and the loss gate are the session's business.
function scheduleAutosave()
{
    if( gridBooting ) return;     // drawing a file is not editing it — see initGrid
    session.edited();
}

// Ctrl-S: save now. A shared (read-only) or untitled sheet goes to "Guardar como".
function saveNow() { session.saveNow(); }

// Re-skin the grid live when the shared colour scheme is toggled (from Drive / the launcher).
window.addEventListener( 'ayni:theme', function()
{
    if( ! table ) return;
    const name = htThemeName();
    document.getElementById( 'gridHost' ).className = name;
    table.useTheme( name );
    table.render();
    updateToolbarActiveState();     // the colour pickers start from the theme's colours
} );

//------------------------------------------------------------------------//
// PULL-DOWN MENUS
//
// Calc has TWO chromes and the user picks one: the icon toolbar it always
// had, or the classic "Archivo · Edición · Ver · Insertar · Formato ·
// Datos · Ayuda" bar of the old spreadsheets. Two header buttons switch
// between them (.chrome-btn) and the choice is remembered - in this
// browser and in the account, so another device opens the same way.
//
// THE GOLDEN RULE: a menu entry never re-implements anything. It clicks
// the real (collapsed) toolbar button, or calls the very function that
// button is wired to. So there is still ONE set of handlers, exactly as
// the phone's "⋮" menu does it.
//
// The bar, the panels, the hover-to-slide behaviour and the switch itself
// all live in shared/ayni/ayni-menutable.js - Write uses the same code. What is here
// is only Calc's own table of menus.

// data/calc/config.json, read-modify-write (shared/ayni/ayni-doc.js, appConfig): a
// file that cannot be read is never written over with just the patch.
const calcCfg = O.appConfig( 'data/calc/config.json', 'ui.settingsNotRead' );

// The key combos shown on the right of an entry. Calc's shortcuts are the
// handful wired in wireStaticUI() plus the ones Handsontable itself
// handles (copy / cut / paste, undo / redo).
const IS_MAC = Ayni.isMac;
const MOD    = IS_MAC ? '⌘' : T( 'ui.keyCtrl' ) + '+';   // "Strg+" in German
const SC  =
{
    save: MOD + 'S', print: MOD + 'P', bold: MOD + 'B', italic: MOD + 'I', underline: MOD + 'U',
    undo: MOD + 'Z', redo: MOD + 'Y', cut: MOD + 'X', copy: MOD + 'C', paste: MOD + 'V',
    // A getter, not a string: the Shift key's NAME is translated, and this
    // table is built before the dictionaries are in.
    get pastePlain() { return IS_MAC ? '⌘⇧V' : MOD + T( 'ui.keyShift' ) + '+V'; }
};

// Help ▸ Keyboard shortcuts: the combos above, then the grid's own keys
// (Handsontable's). Only keys that really work in Calc go here.
function openShortcuts()
{
    O.showShortcuts( [
        [ 'write.sc.save',  SC.save      ],
        [ 'write.print',    SC.print     ],
        [ 'ui.undo',        SC.undo      ],
        [ 'ui.redo',        SC.redo      ],
        [ 'ui.cut',         SC.cut       ],
        [ 'ui.copy',        SC.copy      ],
        [ 'ui.paste',       SC.paste     ],
        [ 'ui.pastePlain',  SC.pastePlain ],
        [ 'calc.bold',      SC.bold      ],
        [ 'calc.italic',    SC.italic    ],
        [ 'calc.underline', SC.underline ],
        [ 'calc.selectAll', MOD + 'A'    ],
        [ 'calc.sc.edit',   'F2'                  ],
        [ 'calc.sc.down',   T( 'ui.keyEnter' )    ],
        [ 'calc.sc.right',  'Tab'                 ],
        [ 'calc.sc.cancel', T( 'ui.keyEsc' )      ],
        [ 'calc.sc.clear',  T( 'ui.keyDel' )      ]
    ].map( function( r ) { return { text: T( r[ 0 ] ), keys: r[ 1 ] }; } ) );
}

// Help > Estadísticas: what the sheet on screen actually holds. Read on open,
// not live - the status bar already carries the live figures for the selection.
// Off the SOURCE data, not HyperFormula's answers: "=SUM(A1:A9)" has to count
// as a formula, and a cell holding only a formula's result is not a filled one.
function openStats()
{
    if( ! table ) { Ayni.toast( 'warn', T( 'write.waitForDoc' ) ); return; }

    // ONE getSourceData() and then plain arrays, as codec.js does on save: a
    // getSourceDataAtCell() per cell runs Handsontable's hooks a million times
    // over on a real imported sheet and stalls the tab for seconds.
    const data = table.getSourceData();
    let lastRow = -1, lastCol = -1, filled = 0, formulas = 0;

    for( let r = 0; r < data.length; r++ )
    {
        const row = data[ r ];
        if( ! row ) continue;

        for( let c = 0; c < row.length; c++ )
        {
            const v = row[ c ];
            if( v === null || v === undefined || v === '' ) continue;

            filled++;
            if( r > lastRow ) lastRow = r;
            if( c > lastCol ) lastCol = c;
            if( String( v ).charAt( 0 ) === '=' ) formulas++;
        }
    }

    O.showStats( [
        { text: T( 'calc.statSheets'   ), value: doc && doc.sheets ? doc.sheets.length : 1 },
        { text: T( 'calc.statRows'     ), value: lastRow + 1 },
        { text: T( 'calc.statCols'     ), value: lastCol + 1 },
        { text: T( 'calc.statCells'    ), value: filled      },
        { text: T( 'calc.statFormulas' ), value: formulas    }
    ], T( 'calc.statNote' ) );
}

// The style of the cell the selection is anchored on - the same one the
// toolbar reads to light its buttons up, so a tick and a lit button can
// never disagree.
function selStyle()
{
    if( ! lastSelection ) return null;
    return styleOf( activeSheet, lastSelection.r1, lastSelection.c1 );
}

function styleOn( field, value )
{
    return function()
    {
        const st = selStyle();
        if( ! st ) return false;
        return value === undefined ? !! st[ field ] : st[ field ] === value;
    };
}

function haveSelection() { return !! lastSelection; }

// A list picker in the toolbar becomes a submenu: one row per item, the
// current one ticked. Picking a row picks it in the toolbar's picker
// (Ayni's choose: its ayni:change runs) - the same path a pick there takes.
function selectItems( id )
{
    return function()
    {
        const pk = Ayni.picker( document.getElementById( id ) );

        return pk.options.map( function( opt )
        {
            return {
                text    : opt.text,
                checked : function() { return pk.value === opt.value; },
                enabled : haveSelection,
                run     : function() { pk.choose( opt.value ); }
            };
        } );
    };
}

// The text colours are Excel's own first row (AyniMenus.COLORS, Write's
// too); the fills are Calc's. The names are keys because no interface
// string lives in the source (docs/i18n.md).
const MENU_FILLS  = [ [ '#FFF2CC', 'yellow' ], [ '#E2EFDA', 'green'  ], [ '#DDF3F5', 'cyan'   ],
                      [ '#FADCEB', 'pink'   ], [ '#FCE4D6', 'orange' ], [ '#E7E6E6', 'gray'   ],
                      [ '#FFFFFF', 'white'  ] ];   // soft, Excel's light tints: text stays readable

// Same idea for the two <input type="color"> pickers: the swatch sets the
// input and fires its 'input' handler, so the colour travels the one path
// that also paints the little bar under the toolbar glyph. Then the
// browser's own picker for any other colour, and the toolbar's small ×
// beside the picker: back to no colour.
function colorItems( id, list, clearKey )
{
    return list.map( function( c )
    {
        return {
            key     : 'ui.color.' + c[1],
            swatch  : c[0],
            enabled : haveSelection,
            run     : function()
            {
                const inp = document.getElementById( id );
                inp.value = c[0];
                inp.dispatchEvent( new Event( 'input', { bubbles: true } ) );
            }
        };
    } ).concat( [ { sep: true },
                  { key: 'ui.color.more', enabled: haveSelection, run: function()
                      {
                          const inp = document.getElementById( id );
                          try { inp.showPicker(); } catch( _ ) { inp.click(); }
                      } },
                  { key: clearKey, el: id + 'Clear', enabled: haveSelection } ] );
}

//---- the clipboard -------------------------------------------------//
//
// These three ARE Ctrl+X / Ctrl+C / Ctrl+V: the same Handsontable
// handlers, reached the same way, so a menu paste moves exactly what a
// Ctrl+V moves - values, formulas AND the cell's look. The mechanism is
// shared/ayni/ayni-doc.js's THE CLIPBOARD (a synthetic ClipboardEvent over the
// engine's own DOM listeners); what is Calc's alone is the two things
// Handsontable demands before it will listen:
//
//   - `table.listen()`. Clicking a menu takes the grid out of "listening",
//     and the plugin drops every clipboard event while it is out.
//   - document.body as the target. The plugin ignores an event whose
//     target is neither the body nor inside its own root - and a menu
//     button is neither.
//
// The styles are not Handsontable's to carry (they live in
// `activeSheet.cellStyles`); grid.js rides them along on the plugin's own
// hooks - see CLIPBOARD STYLES there.

function clipReady()
{
    if( ! table ) return null;

    table.listen();
    return document.body;
}

async function clipCopy( andCut )
{
    const node = clipReady();
    if( ! node ) return;

    if( await O.clip.out( node, andCut === true ? 'cut' : 'copy' ) === 'blocked' )
        Ayni.toast( 'warn', T( 'ui.clipboardBlocked' ) );
}

function clipCut() { clipCopy( true ); }

async function clipPaste()
{
    const node = clipReady();
    if( ! node ) return;

    if( await O.clip.into( node ) === 'blocked' )
        Ayni.toast( 'warn', T( 'ui.clipboardBlocked' ) );
}

// Ctrl+Shift+V: the values, naked. Only the plain text reaches Handsontable
// (so nothing of the source's own HTML survives) and grid.js is told to let
// this one paste through without laying the copied styles down.
async function clipPastePlain()
{
    const node = clipReady();
    if( ! node ) return;

    pasteWithoutStyles( true );

    try
    {
        if( await O.clip.into( node, true ) === 'blocked' )
            Ayni.toast( 'warn', T( 'ui.clipboardBlocked' ) );
    }
    finally { pasteWithoutStyles( false ); }
}

// Insertar > Comentario. The same plugin call Handsontable's own
// "Añadir comentario" context-menu entry makes.
function addComment()
{
    if( ! table || ! lastSelection ) return;

    const plugin = table.getPlugin( 'comments' );

    plugin.setRange( { from: { row: lastSelection.r1, col: lastSelection.c1 },
                       to:   { row: lastSelection.r1, col: lastSelection.c1 } } );
    plugin.show();
    plugin.focusEditor();
}

//---- the table -----------------------------------------------------//
//
// The grouping is the one every spreadsheet has used since Excel 5:
// Archivo · Edición · Ver · Insertar · Formato · Datos · Ayuda.
// (No "Ventana": Calc is one window. No "Herramientas": everything that
// would live there - language, theme, account - belongs to the launcher.)

// Edición's middle, and the toolbar's Edit drop-down (with Add comment).
const CLIP_ITEMS =
[
    { key: 'ui.cut',   run: clipCut,   sc: 'cut',   enabled: haveSelection, icon: 'cut'   },
    { key: 'ui.copy',  run: clipCopy,  sc: 'copy',  enabled: haveSelection, icon: 'copy'  },
    { key: 'ui.paste', run: clipPaste, sc: 'paste', enabled: haveSelection, icon: 'paste' },
    { key: 'ui.pastePlain', run: clipPastePlain, sc: 'pastePlain', enabled: haveSelection, icon: 'paste' },
    { sep: true },
    { key: 'calc.selectAll', run: function() { table.selectAll(); } }
];
const ADD_COMMENT = { key: 'calc.ht.addComment', run: addComment, enabled: haveSelection, icon: CM_ICONS.commentsAddEdit };

const MENUS =
[
{
    key: 'ui.menu.file',
    items:
    [
        { key: 'write.newDoc',    el: 'newBtn'     },
        { key: 'ui.openDoc',      el: 'openBtn'    },
        { key: 'ui.recent',       sub: session.recentItems },   // shared/ayni/ayni-doc.js
        { sep: true },
        { key: 'ui.save',   run: function() { saveNow(); }, sc: 'save', icon: 'check' },
        { key: 'ui.saveAs', el:  'saveAsBtn' },
        { key: 'ui.importDevice', el: 'importBtn'  },
        { key: 'write.restore',   el: 'restoreBtn' },
        { key: 'lock.title',      el: 'lockBtn', checked: function() { return session.locked(); } },
        { sep: true },
        { key: 'write.print',     el: 'printBtn', sc: 'print' },
        { key: 'write.savePdf',   el: 'pdfBtn'   }
    ]
},
{
    key: 'ui.menu.edit',
    items:
    [
        { key: 'ui.undo', el: 'undoBtn', sc: 'undo' },
        { key: 'ui.redo', el: 'redoBtn', sc: 'redo' },
        { sep: true }
    ].concat( CLIP_ITEMS, [
        { sep: true },
        { key: 'ui.settings',    el: 'settingsBtn' }   // last of Edición, as in every app
    ] )
},
{
    key: 'ui.menu.view',
    items:
    [
        { key: 'calc.freezeRows', el: 'fmtFreezeRowBtn',
          checked: function() { return !! table && table.getSettings().fixedRowsTop      > 0; } },
        { key: 'calc.freezeCols', el: 'fmtFreezeBtn',
          checked: function() { return !! table && table.getSettings().fixedColumnsStart > 0; } }
    ]
},
{
    key: 'ui.menu.insert',
    items:
    [
        { key: 'calc.insRow', el: 'insRowBtn' },
        { key: 'calc.insCol', el: 'insColBtn' },
        { sep: true },
        { key: 'calc.delRow', el: 'delRowBtn' },
        { key: 'calc.delCol', el: 'delColBtn' },
        { sep: true },
        { key: 'calc.addSheet', el: 'addSheetBtn' },
        { key: 'calc.renameSheet', run: renameActiveSheet },
        { key: 'calc.deleteSheet', el: 'delSheetBtn' },
        { sep: true },
        { key: 'calc.insertFx', el: 'fxBtn' },
        ADD_COMMENT
    ]
},
{
    key: 'ui.menu.format',
    items:
    [
        { key: 'calc.bold',      el: 'fmtBoldBtn',      sc: 'bold',      checked: styleOn( 'bold'      ) },
        { key: 'calc.italic',    el: 'fmtItalicBtn',    sc: 'italic',    checked: styleOn( 'italic'    ) },
        { key: 'calc.underline', el: 'fmtUnderlineBtn', sc: 'underline', checked: styleOn( 'underline' ) },
        { sep: true },
        { key: 'calc.fontFamily', sub: selectItems( 'fmtFontFamily' ) },
        { key: 'calc.fontSize',   sub: selectItems( 'fmtFontSize'   ) },
        { sep: true },
        { key: 'calc.fontColor', sub: colorItems( 'fmtFontColor', AyniMenus.COLORS, 'calc.noFontColor' ), iconOf: '.fmt-color-btn:has(#fmtFontColor) svg' },
        { key: 'calc.fillColor', sub: colorItems( 'fmtFillColor', MENU_FILLS, 'calc.noFillColor' ), iconOf: '.fmt-color-btn:has(#fmtFillColor) svg' },
        { sep: true },
        { key: 'calc.alignment', iconOf: '#fmtAlignLeftBtn', sub:
            [ { key: 'calc.alignLeft',    el: 'fmtAlignLeftBtn',    checked: styleOn( 'align',  'left'   ) },
              { key: 'calc.alignCenter',  el: 'fmtAlignCenterBtn',  checked: styleOn( 'align',  'center' ) },
              { key: 'calc.alignRight',   el: 'fmtAlignRightBtn',   checked: styleOn( 'align',  'right'  ) },
              { sep: true },
              { key: 'calc.valignTop',    el: 'fmtValignTopBtn',    checked: styleOn( 'valign', 'top'    ) },
              { key: 'calc.valignMiddle', el: 'fmtValignMiddleBtn', checked: styleOn( 'valign', 'middle' ) },
              { key: 'calc.valignBottom', el: 'fmtValignBottomBtn', checked: styleOn( 'valign', 'bottom' ) } ] },
        { key: 'calc.wrapText', el: 'fmtWrapBtn', checked: styleOn( 'wrap' ) },
        { sep: true },
        { key: 'calc.borders',   el:  'fmtBorderBtn', checked: styleOn( 'border' ) },
        { key: 'calc.lockCells', el:  'fmtLockBtn', icon: 'cell-lock', checked: styleOn( 'locked' ) },
        { key: 'calc.cellFormat', sub: selectItems( 'fmtNumFormat' ) },
        { sep: true },
        { key: 'calc.mergeCells', el: 'fmtMergeBtn' },
        { key: 'calc.splitCells', el: 'fmtSplitBtn', enabled: function() { return mergesInSelection().length > 0; } },
        { sep: true },
        { key: 'write.tb.copyFormat', el: 'fmtPainterBtn' },
        { key: 'calc.clearFormat', el: 'fmtClearBtn' }
    ]
},
{
    key: 'ui.menu.data',
    items:
    [
        { key: 'calc.sortAsc',  el: 'sortAscBtn'  },
        { key: 'calc.sortDesc', el: 'sortDescBtn' }
    ]
},
{
    key: 'ui.menu.help',
    items: O.helpItems
}
];

const menus = AyniMenus.create(
{
    menus : MENUS,
    ready : function() { return !! table; },
    hint  : function( k ) { return SC[ k ] || ''; }
} );

const CHROME = AyniMenus.chrome(
{
    key   : 'nayive-calc-chrome',
    menus : menus,
    // One read for both: the toolbar-or-menus choice and Settings (see SETTINGS).
    load  : async function() { const c = await calcCfg.read(); if( 'prefs' in c ) setCalcPrefs( c.prefs ); return c.chrome; },
    save  : function( mode ) { return calcCfg.write( { chrome: mode } ); },

    // What CSS cannot do: the toolbar's height changed, so the grid has to
    // re-measure, and the "?" has to move somewhere still visible. The name
    // box needs nothing here any more — it rides in the formula row, which
    // neither chrome touches.
    apply : function( on )
    {
        // A fold left over from the phone must not decide anything once
        // the strip is back: an editor opened in menu mode folds a
        // toolbar nobody could see, and it would come back blank.
        if( ! on ) fold.setOpen( true );

        applyPhoneChrome();
        if( table ) table.refreshDimensions();
    }
} );

//------------------------------------------------------------------------//
// SETTINGS  (the gear before "?"; Edit > Settings)
//
// A close-only dialog (shared/ui.js, CLOSE-ONLY DIALOGS): each select is
// kept the moment it changes. What the values do is grid.js, SETTINGS.
// They are the account's (data/calc/config.json, `prefs`), so every
// device follows them.

const SET_FIELDS = { setDec: 'dec', setDate: 'date', setFont: 'font', setSize: 'size' };
const setCtls    = {};

function openSettings()
{
    for( const id in SET_FIELDS )
    {
        const v = String( calcPrefs[ SET_FIELDS[ id ] ] || '' );
        Ayni.picker( document.getElementById( id ) ).set( v );
        if( setCtls[ id ] ) setCtls[ id ].saved( v );
    }
    document.getElementById( 'settingsBackdrop' ).showModal();
}

function wireSettings()
{
    document.getElementById( 'settingsBtn' ).addEventListener( 'click', openSettings );

    // The toolbar's own fonts and sizes: one list each, in index.html.
    Ayni.picker( document.getElementById( 'setFont' ), { options: Ayni.picker( document.getElementById( 'fmtFontFamily' ) ).options } );
    Ayni.picker( document.getElementById( 'setSize' ), { options: Ayni.picker( document.getElementById( 'fmtFontSize' ) ).options } );

    for( const id in SET_FIELDS )
    {
        setCtls[ id ] = Ayni.autoSave( document.getElementById( id ), async function( v )
        {
            const was  = calcPrefs;
            const next = Object.assign( {}, was );
            next[ SET_FIELDS[ id ] ] = v;
            setCalcPrefs( next );          // '' drops it: back to the language / Calibri 11
            if( ! await calcCfg.write( { prefs: calcPrefs } ) ) { setCalcPrefs( was ); throw new Error( 'prefs not saved' ); }
        } );     // a failed write says so itself (calcCfg's toast) and the select goes back
    }
}

//------------------------------------------------------------------------//
// INITIALIZATION
//
// LAST in the module, on purpose: wireStaticUI() reads module-level `const`s
// declared further down (HT_LOCALE, PHONE, fileMenu, fold). A `const` is in
// its temporal dead zone until execution reaches it, so starting the app any
// earlier threw "Cannot access 'X' before initialization" and the page stayed
// blank. Function declarations hoist; consts do not.

wireStaticUI();

AyniBoot.boot( store, async function()
{
    // The ACCOUNT's copy of "toolbar or menus" wins, so a browser that has
    // never been told about the choice still opens the way the user left
    // Calc somewhere else. Offline this reads nothing and the local copy
    // stands. Before the grid, so the switch - if any - is invisible.
    await CHROME.sync();

    // ?file= / ?import= / the untitled sheet kept on this device - or a blank one.
    await session.boot();
} );

export
{
    NF_SAMPLE_DATE, borderWeight, borderColorValue, T, PHONE, fold, HT_LOCALE,
    refreshNameBox, gotoReference, refreshFormulaBar, mirrorEditorToBar, refreshSelStats,
    FUNCTIONS, fxRowsHtml, scheduleAutosave, menus, CHROME
};
