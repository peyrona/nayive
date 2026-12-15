// SEALED - a user-data write path (docs/sealed-crud.md): announce a change, keep it minimal, then `node tools/data-safety-test/run.mjs` must be ALL GREEN.
/*
 * thumbs.js - Drive: a picture's own preview in the icons view.
 *
 * The thumbnails are Photos' (photos/index.html, "THUMBNAILS"): one small
 * JPEG per picture, data/photos/thumbs/<size>_<mtime>.jpg (AyniPhoto.
 * thumbPath), made by the browser - never by the server. Drive shows the
 * one there is and makes the one there is not, the same way Photos does:
 *
 *   1. <img src=thumb>. There -> done (no request but the picture's own).
 *   2. 404 -> the same <img> loads the picture itself...
 *   3. ...and, loaded, it is shrunk on a canvas and PUT as the thumbnail
 *      (create-only: never over one that is there), then the <img> takes
 *      the thumbnail so the big picture is let go.
 *
 * Both apps use the same files, so one made here serves Photos and back.
 * Photos' daily sweep keeps every thumbnail a picture in Home still has.
 * A PDF's is its first page, drawn by PDF.js (shared/lib/pdfjs_*, fetched
 * only when one is to be made) from its bytes; Photos only keeps it.
 * Nothing is made for what others share with us (it would outlive the
 * share in OUR data/), nor for a picture too big to fetch for an icon:
 * those show a thumbnail only if one is there, else the plain icon.
 */
"use strict";

const THUMB_EXT  = [ 'jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif' ];   // Photos' IMG_EXT
const THUMB_W    = 500;                    // Photos' size, so either app's thumbnail fits both
const THUMB_Q    = 0.82;
const THUMB_MAX  = 25 * 1024 * 1024;       // bigger: not fetched just to draw an icon

const PDF_LIB    = new URL( '../shared/lib/pdfjs_v6.5.438/', location.href ).href;
const PDF_WAIT   = 60 * 1000;              // a PDF that takes longer to draw keeps its icon

const thumbState = new Map();              // thumb path -> 'missing' | 'pending' | 'ok' | 'failed'
const thumbQueue = [];                     // [ { img, path } ] waiting for a worker
let   thumbWorkers = 0;

function thumbable( node )
{
    return !! node && ! isDir( node ) && ! isLink( node ) && !! node.size && !! node.mtime &&
           ( THUMB_EXT.indexOf( typeExt( node ) ) !== -1 || bytesNode( node ) );
}

// A HEIC / HEIF: most browsers cannot draw one in an <img>, so its
// thumbnail is made from its bytes, decoded by Ayni (AyniPhoto), and
// nothing shows until it is there.
function heicNode( node ) { return AyniPhoto.heifOk() && AyniPhoto.isHeif( node.path ); }

function isPdf( path ) { return /\.pdf$/i.test( path ); }

// Made from its bytes, not from an <img>: a HEIC, a PDF.
function bytesNode( node ) { return isPdf( node.path ) || heicNode( node ); }

function queueBytes( img, path, node )
{
    img.dataset.stage = 'heic';
    img.removeAttribute( 'src' );
    const st = thumbState.get( path );
    if( st === 'pending' || st === 'ok' ) return;      // already being made: its job shows it here too
    thumbState.set( path, 'pending' );
    thumbQueue.push( { img: img, path: path, src: node.path } );
    runThumbQueue();
}

function canMakeThumb( node ) { return ! NayiveUI.isShared( node.path ) && node.size <= THUMB_MAX; }

function thumbUrl( path ) { return AyniNet.fileUrl( path ) + '&immutable=1'; }   // the name IS the content

// Puts the preview into an icon-view tile (renderListing). The file-type
// glyph stays underneath, shown again if no preview can be had.
function addThumb( row, node )
{
    if( ! drivePrefs.thumbs || ! thumbable( node ) ) return;    // Settings: previews off

    const path = AyniPhoto.thumbPath( node.size, node.mtime );
    const st   = thumbState.get( path );
    const make = canMakeThumb( node );
    if( st === 'failed' || ( ! make && ( st === 'missing' || st === 'pending' ) ) ) return;

    const ic  = row.querySelector( '.row-ic' );
    const img = document.createElement( 'img' );
    img.className = 'row-thumb';
    img.alt       = '';
    img.loading   = 'lazy';
    img.decoding  = 'async';
    img.draggable = false;

    // Known to be missing: straight to the picture (it makes the thumbnail).
    const full = st === 'missing' || st === 'pending';
    const raw  = bytesNode( node );
    if( isPdf( node.path ) ) img.classList.add( 'is-page' );
    img.dataset.thumb = path;
    if( full && raw ) queueBytes( img, path, node );
    else
    {
        img.dataset.stage = full ? 'full' : 'thumb';
        img.src = full ? AyniNet.fileUrl( node.path ) + '&v=' + node.mtime : thumbUrl( path );
    }

    const giveUp = function()
    {
        img.remove();
        ic.classList.remove( 'has-thumb' );
    };

    img.addEventListener( 'error', function()
    {
        if( img.dataset.stage === 'thumb' )
        {
            if( ! thumbState.has( path ) || thumbState.get( path ) === 'ok' ) thumbState.set( path, 'missing' );
            if( ! make ) { giveUp(); return; }
            if( raw ) { queueBytes( img, path, node ); return; }
            img.dataset.stage = 'full';
            img.src = AyniNet.fileUrl( node.path ) + '&v=' + node.mtime;
            return;
        }
        // The thumbnail just made does not load: keep showing the picture.
        if( img.dataset.stage === 'made' ) { img.dataset.stage = 'done'; img.src = AyniNet.fileUrl( node.path ) + '&v=' + node.mtime; return; }
        if( img.dataset.stage === 'full' ) thumbState.set( path, 'failed' );   // the picture itself will not show
        giveUp();
    } );

    img.addEventListener( 'load', function()
    {
        if( img.dataset.stage === 'thumb' ) { thumbState.set( path, 'ok' ); return; }
        if( img.dataset.stage === 'full' && thumbState.get( path ) !== 'pending' && thumbState.get( path ) !== 'ok' )
        {
            thumbState.set( path, 'pending' );
            thumbQueue.push( { img: img, path: path } );
            runThumbQueue();
        }
    } );

    ic.classList.add( 'has-thumb' );
    ic.insertBefore( img, ic.firstChild );
}

// Two at a time, as Photos: a folder of new pictures is not a burst of PUTs.
function runThumbQueue()
{
    while( thumbWorkers < 2 && thumbQueue.length )
    {
        const job = thumbQueue.shift();
        thumbWorkers++;
        makeThumb( job.img, job.path, job.src ).then( function() { thumbWorkers--; runThumbQueue(); } );
    }
}

// The first page of a PDF (its bytes) as a JPEG. Throws when it has a
// password, is broken or takes too long.
async function pdfToJpeg( bytes )
{
    const lib = await import( PDF_LIB + 'pdf.min.mjs' );
    lib.GlobalWorkerOptions.workerSrc = PDF_LIB + 'pdf.worker.min.mjs';

    const task = lib.getDocument( { data: new Uint8Array( bytes ), wasmUrl: PDF_LIB, verbosity: 0 } );
    let timer;
    const late = new Promise( function( _, no ) { timer = setTimeout( function() { no( new Error( 'PDF: too slow' ) ); }, PDF_WAIT ); } );
    const draw = async function()
    {
        const page = await ( await task.promise ).getPage( 1 );
        const one  = page.getViewport( { scale: 1 } );
        const view = page.getViewport( { scale: Math.min( THUMB_W / one.width, 4 * THUMB_W / one.height ) } );   // a till receipt: not endless
        const cv   = document.createElement( 'canvas' );
        cv.width   = Math.max( 1, Math.round( view.width ) );
        cv.height  = Math.max( 1, Math.round( view.height ) );
        await page.render( { canvas: cv, viewport: view, intent: 'print' } ).promise;    // 'print': also draws in a hidden tab
        return await new Promise( function( yes, no )
        {
            cv.toBlob( function( b ) { if( b ) yes( b ); else no( new Error( 'PDF: no JPEG' ) ); }, 'image/jpeg', THUMB_Q );
        } );
    };
    try { return await Promise.race( [ draw(), late ] ); }
    finally { clearTimeout( timer ); task.destroy().catch( function() {} ); }
}

// `src`: a HEIC's or a PDF's path - the thumbnail is made from its bytes, not from `img`.
async function makeThumb( img, path, src )
{
    try
    {
        const bytes = src ? await AyniNet.readFileBytes( src ) : null;
        const blob  = src && isPdf( src ) ? await pdfToJpeg( bytes )
                    : await AyniPhoto.shrinkToJpeg( src ? new Blob( [ bytes ] ) : img, { maxW: THUMB_W, quality: THUMB_Q } );
        try { await AyniNet.writeFileBytes( path, blob, { createOnly: true } ); }
        catch( err )
        {
            // Another page (Photos, a second Drive) made it meanwhile: as good.
            if( ! err || ( err.status !== 412 && err.status !== 409 ) ) throw err;
        }
        thumbState.set( path, 'ok' );
        if( img.isConnected ) { img.dataset.stage = 'made'; img.src = thumbUrl( path ); }    // let the big picture go
        // A HEIC's, a PDF's: every tile of it drawn while it was being made.
        if( src ) document.querySelectorAll( 'img.row-thumb[data-stage="heic"]' ).forEach( function( el )
        {
            if( el.dataset.thumb === path ) { el.dataset.stage = 'made'; el.src = thumbUrl( path ); }
        } );
    }
    catch( _ )
    {
        // Quota full, offline...: not again until the next visit. The tile
        // keeps the picture it already has - a HEIC's or a PDF's, its file-type glyph.
        thumbState.set( path, 'failed' );
        if( src ) document.querySelectorAll( 'img.row-thumb[data-stage="heic"]' ).forEach( function( el )
        {
            if( el.dataset.thumb !== path ) return;
            if( el.parentNode ) el.parentNode.classList.remove( 'has-thumb' );
            el.remove();
        } );
    }
}
