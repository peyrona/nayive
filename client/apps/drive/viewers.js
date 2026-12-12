/*
 * viewers.js - Drive: the image viewer and the audio / video player. Pictures
 * are edited in Image (apps/image), a window of its own.
 */
"use strict";

//------------------------------------------------------------------------//
// BUILT-IN IMAGE VIEWER (lightbox; view only, never handed to an editor)

let viewerSeq = 0;      // the picture on show; a HEIC decoded too late for it is dropped
let viewerUrl = '';     // the JPEG copy of the HEIC on show, freed when it goes

function openImageViewer( path )
{
    const name = path.split( '/' ).pop();
    const img  = document.getElementById( 'viewerImg' );
    const seq  = ++viewerSeq;
    dropViewerUrl();

    img.alt = name;
    document.getElementById( 'viewerName' ).textContent = name;
    if( AyniPhoto.isHeif( name ) )
    {
        // Itself where the browser draws a HEIC (Safari), else a JPEG copy
        // made here (AyniPhoto.viewable).
        img.removeAttribute( 'src' );
        AyniNet.readFileBytes( path ).then( function( b ) { return AyniPhoto.viewable( new Blob( [ b ] ) ); } ).then( function( v )
        {
            if( seq !== viewerSeq ) return;
            viewerUrl = URL.createObjectURL( v );
            img.src = viewerUrl;
        } ).catch( function() { if( seq === viewerSeq ) Ayni.toast( 'warn', Ayni.t( 'photos.cantShow' ) + ': ' + name ); } );
    }
    else img.src = AyniNet.fileUrl( path );

    setBackdrop( 'viewerBackdrop', true );
}

function dropViewerUrl()
{
    if( viewerUrl ) URL.revokeObjectURL( viewerUrl );
    viewerUrl = '';
}

function closeImageViewer()
{
    viewerSeq++;
    setBackdrop( 'viewerBackdrop', false );
    document.getElementById( 'viewerImg' ).removeAttribute( 'src' );   // free the decoded bitmap
    dropViewerUrl();
}

//------------------------------------------------------------------------//
// BUILT-IN AUDIO / VIDEO PLAYER (view only, never handed to an editor)

function openMediaViewer( path, kind )
{
    const name  = path.split( '/' ).pop();
    const url   = AyniNet.fileUrl( path );
    const video = document.getElementById( 'mediaVideo' );
    const audio = document.getElementById( 'mediaAudio' );

    video.hidden = (kind !== 'video');
    document.getElementById( 'mediaAudioBox' ).hidden = (kind !== 'audio');

    const el = (kind === 'video') ? video : audio;
    el.src = url;
    el.load();

    document.getElementById( 'mediaName' ).textContent = name;
    setBackdrop( 'mediaBackdrop', true );
    el.play().catch( function() {} );   // autoplay may be blocked — controls still work
}

function closeMediaViewer()
{
    const video = document.getElementById( 'mediaVideo' );
    const audio = document.getElementById( 'mediaAudio' );

    video.pause(); audio.pause();
    video.removeAttribute( 'src' ); audio.removeAttribute( 'src' );
    video.load(); audio.load();   // drop the buffered stream

    setBackdrop( 'mediaBackdrop', false );
}
