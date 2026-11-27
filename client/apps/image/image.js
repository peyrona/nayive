// SEALED - a user-data write path (docs/sealed-crud.md): announce a change, keep it minimal, then `node tools/data-safety-test/run.mjs` must be ALL GREEN.
/*
 * image.js - Image: the photo editor on ONE picture, ?file=<path>. A module
 * for its top-level await of the dictionary.
 *
 * ✓ writes the edit back to the file (and the photo note), and the editor
 * stays open on it - the first ✓ of a session sends the original to the bin
 * first, with an Undo (saveTo). "Save a copy" writes a new file beside it
 * and goes on editing the copy. Leaving with something unsaved asks first:
 * the ← (not in a desktop window), Escape, and the desktop window's own
 * close, which asks through window.ayniBeforeClose (desktop/index.html,
 * close).
 *
 * Nothing here tells Drive or Photos what changed: every write goes through
 * AyniNet, whose file news (onFilesChanged) they already listen to.
 */

// Nothing is drawn from JS before the dictionary is in: without an
// in-source fallback, an early render would paint the bare keys.
await Ayni.i18n.ready;

const T  = function( k )    { return Ayni.t( k ); };
const TF = function( k, o ) { return Ayni.tf( k, o ); };
const $  = function( id )   { return document.getElementById( id ); };

// The formats the editor can load AND re-encode (canvas.toDataURL); Drive
// opens these here (shared/ayni/ayni-photo.js).
const EDIT_EXT = AyniPhoto.EDIT_EXT;

let imageEditor = null;    // the live editor (shared/ayni/ayni-image-editor.js), or null
let editorPath  = '';      // the file being edited - the copy, after "Save a copy"
let editorDirty = false;   // an image edit not yet on disk
let savedOnce   = false;   // after a save the undo stack still holds what was saved
let commentBase = '';      // the photo note as last loaded / saved
let noteUnread  = '';      // the picture whose note is not read (not yet, or it failed): the box never showed it
let saving      = false;   // a write in flight: no second one, no leaving
let closing     = false;   // leaving was already asked about
const keptOnce  = new Set();   // paths whose original is safe this session: binned by a first ✓, or written here
// The version (ETag) of editorPath this edit started from: the one loaded,
// then the one each save made. ✓ writes only over THAT version (C4) - a
// picture saved meanwhile in another window, on another device or by Photos
// is never written over, nor sent to the bin unseen.
let heldTag     = null;
let fromCopy    = false;   // loaded from the offline copy (X-Nayive-Copy): never saved over

const extOf = Ayni.extOf, nameOf = Ayni.baseName, dirOf = Ayni.dirOf;   // shared/media.js

function showName( path )
{
    const name = nameOf( path );
    const bdi = document.createElement( 'bdi' );   // see .file-label in app.css
    bdi.textContent = name;
    $( 'fileLabel' ).replaceChildren( bdi );
    document.title = name;                  // the desktop's bar button names the window by it
}

function setMsg( text ) { $( 'editorMsg' ).textContent = text; }

//------------------------------------------------------------------------//
// PHOTO NOTE - one hidden sidecar map keyed by the image's path, the same
// file Photos reads and writes (shared/media.js keeps it in step when Drive
// renames, moves or copies a picture).

function commentValue() { return $( 'editorComment' ).value.trim(); }
function isDirty() { return editorDirty || commentValue() !== commentBase; }

// The box is read-only until the note is in: nothing typed is lost under it.
// Until then (and for good if the read fails) a ✓ leaves the note alone.
async function loadNote( path )
{
    const box = $( 'editorComment' );
    box.readOnly = true;
    noteUnread = path;
    let map;
    try { map = await NayiveMedia.readComments(); }
    catch( _ ) { box.readOnly = false; return; }
    box.value = map[ path ] || '';
    commentBase = commentValue();
    if( noteUnread === path ) noteUnread = '';
    box.readOnly = false;
}

// `copy`: `path` holds a NEW file ("Save a copy"). A note found there is not
// this picture's: it is the note of the file the copy replaced (in the bin
// now) or of a photo binned earlier under that name - parked (media.js), not
// written over, so a restore or the Undo can bring it back. True when a note
// was parked and saved so, false when saved with none parked, null when the
// note could NOT be saved. Version-checked (updateComments): a note saved
// elsewhere meanwhile is kept, this change made again over it.
//
// A picture whose note could not be read on opening (noteUnread): that note
// was never shown, so an empty box leaves it as it is, and a text goes over
// it only once the user said so (saveTo asks first). A copy parks it instead
// (above), so the Undo brings it back.
async function saveNote( path, copy )
{
    const text = commentValue();
    if( path === noteUnread && ! copy && ! text ) return false;
    let parked = false;
    try
    {
        await NayiveMedia.updateComments( function( map )
        {
            parked = !! copy && NayiveMedia.parkNotes( map, path );
            if( text ) map[ path ] = text; else delete map[ path ];
        } );
        commentBase = text;
        if( path === noteUnread ) noteUnread = '';   // the note there now is the box's
    }
    catch( _ ) { return null; }
    return parked;
}

// The note `path` has now: '' for none, null when the notes could not be read
// (the Undo then leaves them alone).
async function noteOf( path )
{
    try { return ( await NayiveMedia.readComments() )[ path ] || ''; }
    catch( _ ) { return null; }
}

//------------------------------------------------------------------------//
// OPEN

async function start()
{
    const file = new URLSearchParams( location.search ).get( 'file' ) || '';
    showName( file || T( 'ui.untitled' ) );
    setBusy( true );

    try { await AyniNet.probeAccess(); }
    catch( err ) { if( err && err.status === 401 ) { AyniNet.loginRedirect(); return; } }

    if( ! file || EDIT_EXT.indexOf( extOf( file ) ) < 0 ) { setMsg( T( 'photos.cantEdit' ) ); return; }

    setMsg( T( 'drive.loadingEditor' ) );
    try { await AyniPhoto.loadEditor(); }
    catch( _ ) { setMsg( T( 'drive.editorFailed' ) ); return; }

    // The picture's bytes AND their version, in one read: the editor shows
    // exactly the version ✓ will check against (C4).
    let src;
    try
    {
        const v = await AyniNet.readVersion( file, { bytes: true } );
        heldTag  = v.tag;
        fromCopy = v.offline;
        src = URL.createObjectURL( new Blob( [ v.body ], { type: mimeOf( file ) } ) );
    }
    catch( err )
    {
        if( err && err.status === 401 ) { AyniNet.loginRedirect(); return; }
        setMsg( T( 'ui.loadFailed' ) );
        return;
    }

    editorPath = file;
    loadNote( file );

    const host = $( 'editorHost' );
    host.innerHTML = '';
    imageEditor = AyniPhoto.newEditor( host, src, nameOf( file ), { tools: $( 'editorTools' ), head: $( 'editorHead' ) } );
    imageEditor.on( 'undoStackChanged', function( len ) { editorDirty = savedOnce || len > 0; } );
    rankHeader();
    setBusy( false );
}

// The header keeps to one row (a phone): what does not fit goes into the ⋮
// (Ayni.fitBar) - the tools first, Save last. The editor makes its tool
// buttons (data-ie), so they are ranked once they are there.
const HEAD_RANKS = { editorSaveBtn: 1, undo: 2, redo: 3, crop: 4, rotate: 5, editorSaveAsBtn: 6, adjust: 7, resize: 8, reset: 9 };

function rankHeader()
{
    document.querySelectorAll( '.topbar-actions button' ).forEach( function( b )
    {
        const r = HEAD_RANKS[ b.id ] || HEAD_RANKS[ b.dataset.ie ];
        if( r ) b.dataset.rank = r;
    } );
    Ayni.fitBar( document.querySelector( '.topbar' ) );
}

function setBusy( on )
{
    $( 'editorSaveBtn'   ).ariaDisabled = on;
    $( 'editorSaveAsBtn' ).ariaDisabled = on;
}

//------------------------------------------------------------------------//
// SAVE

// png stays png; jpg/jpeg → jpeg; webp → webp. Anything else defaults to png.
function formatFor( name )
{
    const e = extOf( name );
    if( e === 'jpg' || e === 'jpeg' ) return 'jpeg';
    if( e === 'webp' )                return 'webp';
    return 'png';
}

function mimeOf( name ) { return 'image/' + formatFor( name ); }

// ✓ over a picture saved meanwhile somewhere else: nothing was written - not
// over it, and it did not go to the bin. The edit stays here, unsaved, and
// can go to a NEW file beside it ("Save a copy").
async function changedMeanwhile( path )
{
    if( await Ayni.confirm( {
        title:   T( 'ui.conflictTitle' ),
        body:    TF( 'ui.conflictBody', { name: nameOf( path ) } ),
        confirm: T( 'ui.conflictCopy' ) } ) ) openSaveCopy();
}

// `replaced`: set when "Save a copy" sent a file of the same name to the
// bin first (confirmSaveCopy) - the "Saved" toast then carries its Undo.
// True when the picture was written (a note-only save counts).
//
// The FIRST ✓ over a picture in a session keeps its original: it goes to the
// bin first (Drive's bin brings it back for days) and the toast's Undo puts
// it back now. Re-encoding in place left the camera original nowhere once
// the window closed. Later ✓s of the same session write over the edited
// version only - the original is already safe.
//
// Every ✓ is version-checked (C4): the first one sends the original to the
// bin only while it is still the version this edit started from (heldTag),
// and writes create-only into the name it cleared; a later one writes only
// over the version the last save made (If-Match). A picture changed since,
// anywhere, is left as it is: changedMeanwhile() offers "Save a copy". A
// picture opened from the offline copy is never saved over.
async function saveTo( dest, replaced )
{
    if( ! imageEditor || saving ) return false;

    // The picture's own note was never read (saveNote): the text in the box
    // goes over it only if the user says so. No: the picture is still saved,
    // the note left as it is, and the text stays here, unsaved.
    const noteToo = dest !== noteUnread || dest !== editorPath || ! commentValue() || await Ayni.confirm( {
        title:   T( 'photos.commentsFailed' ),
        body:    T( 'image.noteUnread' ),
        confirm: T( 'drive.replace' ), danger: true } );

    // Only the note changed: the picture on disk is already right, and
    // encoding it again would only lose quality.
    if( ! editorDirty && dest === editorPath )
    {
        if( ! noteToo ) return false;          // nothing else to save
        // The note IS the save here: one that failed must not say "Saved".
        if( await saveNote( dest ) === null ) { Ayni.toast( 'err', T( 'photos.commentSaveFailed' ) ); return false; }
        Ayni.toast( 'ok', T( 'drive.imageSaved' ) );
        return true;
    }

    const copy = dest !== editorPath;      // "Save a copy" to another name: a new file there

    // An old copy of the picture: what is on the server may be newer. Only a
    // copy beside it can be saved.
    if( fromCopy && ! copy ) { Ayni.toast( 'warn', T( 'image.offlineCopy' ) ); return false; }

    const fmt  = formatFor( dest );
    const opts = { format: fmt };
    if( fmt !== 'png' ) opts.quality = 0.92;

    let bytes;
    try { bytes = AyniPhoto.dataUrlBytes( imageEditor.toDataURL( opts ) ); }
    catch( _ ) { Ayni.toast( 'err', T( 'drive.renderFailed' ) ); return false; }
    const size = imageEditor.getCanvasSize();

    saving = true;
    setBusy( true );
    let kept     = null;    // the original, binned by this ✓: put back if the write fails
    let cleared  = false;   // this ✓ sent the original to the bin: the name is free now
    let saved    = false;
    let conflict = false;   // changed since: nothing written, the edit stays
    try
    {
        // Both read the file at its path: before it goes to the bin.
        bytes = await AyniPhoto.keepExif( editorPath, bytes, size.width, size.height );
        const oldThumb = await AyniPhoto.thumbOf( dest );   // a file being rewritten

        if( ! replaced && dest === editorPath && ! keptOnce.has( dest ) )
        {
            // Still the version this edit started from? Else it would go to
            // the bin unseen, and this edit take its place.
            let now = null;
            try { now = await AyniNet.versionOf( dest ); }
            catch( _ ) { Ayni.toast( 'err', T( 'drive.imageSaveFailed' ) ); return false; }
            if( ! now.tag || now.tag !== heldTag ) throw { status: 412 };   // as the server would answer

            const note = await noteOf( dest );
            let ids = null;
            try { ids = await AyniNet.binPaths( [ dest ] ); }
            catch( _ ) { Ayni.toast( 'err', T( 'drive.imageSaveFailed' ) ); return false; }   // the original stays as it is
            if( ids ) kept = { ids: ids, note: note, from: dest, tag: heldTag };
            keptOnce.add( dest );
            cleared = true;
        }

        // A new file (a copy, or the name this ✓ just cleared) only where
        // there is none; else only over the version held.
        const w = await AyniNet.writeFileBytes( dest, bytes, copy || cleared ? { createOnly: true } : { ifMatch: heldTag } );
        heldTag  = w.tag;
        fromCopy = false;                      // what is held now is this write, not the offline copy
        AyniPhoto.dropThumb( oldThumb );
        editorDirty = false;
        savedOnce   = true;
        keptOnce.add( dest );                  // written here: nothing of the past to keep at that name

        // "Save a copy" → keep editing the copy from now on.
        editorPath = dest;
        showName( dest );

        // A note that failed here is not fatal: the picture itself was saved.
        if( noteToo && await saveNote( dest, copy ) && replaced ) replaced.parked = true;   // its Undo takes it back

        const back = replaced || kept;
        if( back ) Ayni.toast( 'ok', T( 'drive.imageSaved' ), { undo: function() { undoSaveCopy( dest, back ); } } );
        else       Ayni.toast( 'ok', T( 'drive.imageSaved' ) );
        saved = true;
    }
    catch( err )
    {
        // 412: a copy's name taken meanwhile (create-only), or the picture
        // changed since the version held. After the original went to the bin
        // the name is put back (putBack says what happened).
        const changed = !! err && err.status === 412;
        if( kept )                       { keptOnce.delete( dest ); await putBack( dest, kept ); }
        else if( changed && copy )       Ayni.toast( 'warn', T( 'drive.nameExistsTitle' ) );
        else if( changed && ! cleared )  conflict = true;
        else                             Ayni.toast( 'err', T( 'drive.imageSaveFailed' ) );
    }
    finally { saving = false; setBusy( false ); }

    if( conflict ) await changedMeanwhile( dest );
    return saved;
}

// A write that did not happen after its name was cleared for it (the
// original of a first ✓, the file "Save a copy" replaces): the binned file
// goes back to its name, and the toast says what is there now.
async function putBack( dest, r )
{
    let res = null;
    try { res = await AyniNet.trashRestore( r.ids ); }
    catch( _ ) { Ayni.toast( 'err', TF( 'drive.imageNotSavedBin', { name: nameOf( dest ) } ) ); return; }
    AyniNet.announce( [ dest ], false );             // a restore says nothing by itself

    const renamed = res && res.renamed && res.renamed.length ? res.renamed[ 0 ] : '';
    Ayni.toast( 'err', TF( 'drive.imageNotSavedBack', { name: nameOf( renamed || dest ) } ) );
}

function save() { if( editorPath ) saveTo( editorPath ); }

//------------------------------------------------------------------------//
// SAVE A COPY - beside the picture, under a name the user picks.

function openSaveCopy()
{
    if( ! imageEditor || saving ) return;

    const cur  = nameOf( editorPath );
    const dot  = cur.lastIndexOf( '.' );
    const tag  = '-' + T( 'ui.editedSuffix' );
    const seed = dot > 0 ? cur.slice( 0, dot ) + tag + cur.slice( dot ) : cur + tag;

    const inp = $( 'saveCopyName' );
    inp.value = seed;
    document.getElementById( 'saveCopyBackdrop' ).showModal();
    inp.focus();
    // preselect the base name, leaving the extension out of the selection
    try { inp.setSelectionRange( 0, dot > 0 ? seed.length - ( cur.length - dot ) : seed.length ); }
    catch( _ ) {}
}

// Is `name` already in the folder `dir`? A listing that fails answers no,
// as Drive's own check does.
async function nameTaken( dir, name )
{
    try { return ( await AyniNet.namesIn( dir ) ).has( name ); }
    catch( _ ) { return false; }
}

async function confirmSaveCopy()
{
    if( ! imageEditor || saving ) return;
    const name = $( 'saveCopyName' ).value.trim();
    if( ! name ) return;

    const dir  = dirOf( editorPath );
    const dest = dir ? dir + '/' + name : name;

    document.getElementById( 'saveCopyBackdrop' ).close();

    // A PUT replaces the file outright, with no trip through the bin, so
    // the copy asks first what renaming and uploading in Drive ask.
    let replaced = null;      // what the Undo needs to put the replaced file back

    if( dest !== editorPath && await nameTaken( dir, name ) )
    {
        if( ! await Ayni.confirm( {
            title: T( 'drive.nameExistsTitle' ),
            body: TF( 'drive.nameExistsCopyBody', { name: name } ),
            confirm: T( 'drive.replace' ), danger: true } ) ) return;

        const note = await noteOf( dest );          // the copy's note will take its place
        let ids;
        try { ids = await AyniNet.binPaths( [ dest ] ); }
        catch( _ ) { Ayni.toast( 'err', T( 'drive.moveExistingFailed' ) ); return; }
        await NayiveMedia.purgePaths( [ dest ] );   // its thumbnail + scan entry, as Drive's own delete does

        // An old server does not say the bin ids: no Undo then.
        if( ids ) replaced = { ids: ids, note: note, from: editorPath, tag: heldTag, offline: fromCopy };
    }

    // Not written - it failed, or a ✓ pressed meanwhile was still saving:
    // the file it was to replace comes back out of the bin, and is said so.
    if( ! await saveTo( dest, replaced ) && replaced ) await putBack( dest, replaced );
}

// Undo of "Save a copy" over an existing name - and of a first ✓, whose
// "copy" is the picture itself (r.from === dest): the copy goes to the bin,
// THEN the file it replaced comes back to its name (the other order would
// land it as "name (2)"), with its note. An editor still on the copy goes
// back to the picture it was editing, unsaved - otherwise its ✓ would
// overwrite the file that just came back.
async function undoSaveCopy( dest, r )
{
    try { await AyniNet.deletePaths( [ dest ] ); }
    catch( _ ) { Ayni.toast( 'err', T( 'drive.restoreFailed' ) ); return; }
    await NayiveMedia.purgePaths( [ dest ] );

    if( editorPath === dest )
    {
        editorPath  = r.from;
        editorDirty = true;
        heldTag     = r.tag || null;   // the version it held there (the original's, back from the bin as it was)
        fromCopy    = !! r.offline;    // ...and whether that was the offline copy
        showName( r.from );
    }

    let res = null;
    try { res = await AyniNet.trashRestore( r.ids ); }
    catch( _ ) { Ayni.toast( 'err', T( 'drive.restoreFailed' ) ); return; }
    AyniNet.announce( [ dest ], false );             // a restore says nothing by itself
    if( r.from === dest ) keptOnce.delete( dest );  // the original is back: the next ✓ keeps it again

    // Its note, unless it had to land under another name: the one the copy's
    // save parked (saveNote), else the one read before it went to the bin.
    const renamed = res && res.renamed && res.renamed.length ? res.renamed[ 0 ] : '';
    if( ! renamed )
    {
        try
        {
            await NayiveMedia.updateComments( function( map )
            {
                const back = !! r.parked && NayiveMedia.unparkNotes( map, dest );
                if( ! back && r.note !== null ) { if( r.note ) map[ dest ] = r.note; else delete map[ dest ]; }
                return back || r.note !== null;
            } );
        }
        catch( _ ) { /* non-fatal: the file itself is back */ }
    }

    Ayni.toast( 'ok', renamed ? TF( 'drive.restoredAs', { name: renamed } ) : T( 'drive.restored' ) );
}

//------------------------------------------------------------------------//
// LEAVE

// True when the page may go: nothing unsaved, or the user said to drop it.
// The desktop asks the same before it closes this window.
async function canLeave()
{
    if( closing ) return true;
    if( saving ) return false;
    if( ! isDirty() ) return true;
    return Ayni.confirm( {
        title: T( 'drive.unsavedTitle' ),
        body: T( 'drive.unsavedBody' ),
        confirm: T( 'drive.closeWithout' ), danger: true } );
}
window.ayniBeforeClose = canLeave;

// ← / Escape. A desktop window: the desktop closes it (its window.close).
// A phone opened this page in place of Drive / Photos: back to them. A tab
// of its own: closed - or, if the browser will not, Drive.
async function leave()
{
    if( ! await canLeave() ) return;
    closing = true;
    if( ! Ayni.frame.windowed && history.length > 1 ) { history.back(); return; }
    window.close();
    if( ! Ayni.frame.windowed ) setTimeout( function() { location.href = '../drive/index.html'; }, 400 );
}

window.addEventListener( 'beforeunload', function( e )
{
    if( closing || ! isDirty() ) return;
    e.preventDefault();
    e.returnValue = '';
} );

//------------------------------------------------------------------------//
// WIRING

$( 'backBtn'         ).innerHTML = Ayni.icon( 'back'   );
$( 'editorSaveBtn'   ).innerHTML = Ayni.icon( 'check'  );
$( 'editorSaveAsBtn' ).innerHTML = Ayni.icon( 'save-as' );

$( 'editorSaveBtn'   ).addEventListener( 'click', save );
$( 'editorSaveAsBtn' ).addEventListener( 'click', openSaveCopy );
$( 'backBtn'         ).addEventListener( 'click', leave );

$( 'saveCopyCancelBtn'  ).addEventListener( 'click', function() { document.getElementById( 'saveCopyBackdrop' ).close(); } );
$( 'saveCopyConfirmBtn' ).addEventListener( 'click', confirmSaveCopy );
$( 'saveCopyName'       ).addEventListener( 'keydown', function( e ) { if( e.key === 'Enter' ) { e.preventDefault(); confirmSaveCopy(); } } );

document.addEventListener( 'keydown', function( e )
{
    if( $( 'saveCopyBackdrop' ).open )
    {
        if( e.key === 'Escape' ) document.getElementById( 'saveCopyBackdrop' ).close();
        return;
    }
    if( document.querySelector( 'dialog.panel[open]' ) ) return;     // a question is up: its keys
    if( e.key === 'Escape' ) { leave(); return; }
    if( ( e.ctrlKey || e.metaKey ) && e.key === 'Enter' ) { e.preventDefault(); save(); }
} );

start();
