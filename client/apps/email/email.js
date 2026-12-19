/*
 * email.js - start(): wire the bar, read the accounts, open the last tray.
 * Runs last (deferred scripts run in order).
 */
( function ()
{
    "use strict";

    var E = window.NayiveMail, S = E.S;

    // Accounts or none: the page's two faces. Opens S.acct / S.tray.
    E.showAccounts = function ()
    {
        var any = S.accounts.length > 0;
        E.$( "noAcct" ).hidden = any;
        E.$( "side" ).hidden = ! any;
        E.$( "listView" ).hidden = ! any || ( !! S.open && ! E.split );
        E.showPane();
        E.$( "searchWrap" ).hidden = ! any;
        E.$( "searchBtn" ).hidden = ! any;
        if( ! any ) { E.plug( "synced" ); return; }
        E.openAccount( S.acct );
    };

    // The account and tray to open: the last ones on this device, or those a
    // notification's link names.
    function applyLast( last )
    {
        if( last.acct && E.account( last.acct ) ) S.acct = last.acct;
        if( last.tray && [ "inbox", "drafts", "sent", "spam", "trash" ].indexOf( last.tray ) >= 0 ) S.tray = last.tray;
    }

    // The plug, coming back to the page, and every few minutes on screen:
    // the counts again, and the list when it is at its top (never under the
    // reader's thumb). After a start that could not reach the server (the
    // phone just woken by a push), the first answer opens the page for real.
    E.refresh = async function ( force )
    {
        if( ! S.accounts.length && ! force && ! S.bootFailed ) return;
        if( E.picking() || E.isComposing() ) return;    // never under the user's picks or pen
        E.hush = ! force;                               // in the background: no busy line (core.js)
        try
        {
            var before = S.acct;
            await Promise.all( [ E.loadAccounts(), E.loadLabels() ] );
            if( S.bootFailed )
            {
                S.bootFailed = false;
                await E.loadSettings();
                applyLast( S.last || {} );
                E.showAccounts();
                E.restoreLocal();       // compose.js: a mail not saved last time
                return;
            }
            if( ! S.accounts.length ) { E.showAccounts(); return; }
            // the account on screen was removed elsewhere (or the first one was
            // added elsewhere): the page drawn again for the one there is
            if( S.acct !== before ) { E.showAccounts(); return; }
            await E.loadTrays();
            var main = E.$( "listView" ).parentNode;
            var tray = S.trays.filter( function ( t ) { return t.role === S.tray; } )[ 0 ];
            if( E.listShown() && ! S.label && ( force || main.scrollTop < 40 ) ) await E.loadList( false, ! force && tray && tray.stamp && tray.stamp + "/" + ( S.labelsVer || "" ) );
            else E.plug( "synced" );
        }
        catch( err ) { E.plug( "offline" ); }
        finally { E.hush = false; }
    };

    function intro()
    {
        var T = E.T;
        var NO_MAIL = "#list [aria-selected], #listEmpty, #noAcct, #list";
        Ayni.help( {
            title: "eMail",
            lead:  T( "mail.introLead" ),
            // tour: ("Ver el tour" in the card) what each row lights - a message's
            // own buttons with the first one picked, a ghost on the list while
            // there is none (no account yet, an empty tray).
            rows: [
                { svg: E.icon( "inbox" ), name: T( "mail.tray.inbox" ) + " · " + T( "mail.tray.trash" ), text: T( "mail.introTree" ), tour: { sel: "#tree, #treeBtn", ghost: NO_MAIL, icon: "folder" } },
                { icon: "forward", name: T( "mail.introReadName" ), text: T( "mail.introOpen" ), tour: { sel: "#list [aria-selected]", ghost: NO_MAIL } },
                { icon: "search", name: T( "mail.search" ), text: T( "mail.introSearch" ), tour: { sel: "#searchBtn", ghost: NO_MAIL } },
                { sel: "#composeBtn", text: T( "mail.introCompose" ) },
                { icon: "back", name: T( "mail.reply" ) + " \u00b7 " + T( "mail.forward" ), text: T( "mail.introReply" ), tour: { sel: "#actReply", picked: true, ghost: NO_MAIL } },
                { sel: "#fBold", name: T( "mail.format" ), text: T( "mail.introFormat" ), tour: { ghost: "#composeBtn" } },
                { sel: "#selectBtn", text: T( "mail.introPick" ) },
                { sel: "#actDelete", text: T( "mail.introDelete" ), tour: { picked: true, ghost: NO_MAIL } },
                { sel: "#actLabel", text: T( "mail.introLabels" ), tour: { picked: true, ghost: NO_MAIL } },
                { svg: E.icon( "tag" ), name: T( "mail.labels" ), text: T( "mail.introLabelMenu" ), tour: { sel: "#tree, #treeBtn", ghost: NO_MAIL, icon: "folder" } },
                { sel: "#setBtn", text: T( "mail.introSettings" ) }
            ],
            tour: [ "rows" ]
        } );
    }

    E.start = async function ()
    {
        E.fillIcons();
        intro();
        NayiveUI.assistantButton( "email", document.querySelector( ".topbar [data-help-open]" ) );   // shows only for an account with the Assistant

        E.$( "backBtn" ).addEventListener( "click", function ()
        {
            if( E.isComposing() ) E.closeCompose( true );
            else if( S.open ) E.closeMessage( true );
        } );
        E.$( "selectBtn" ).addEventListener( "click", function () { E.openPick(); } );
        E.$( "setBtn" ).addEventListener( "click", function () { E.openSettings( "accounts" ); } );
        E.$( "emptyTrashBtn" ).addEventListener( "click", function () { E.act.emptyTray(); } );
        E.wireBrowse();                 // browse.js: the list's picking, the tree, the one action list
        E.$( "noAcctAdd" ).addEventListener( "click", function () { E.openSettings( "accounts" ); } );
        E.$( "addBtn" ).addEventListener( "click", E.addAccount );
        E.$( "imagesBtn" ).addEventListener( "click", E.showImages );
        E.$( "metaBtn" ).addEventListener( "click", E.toggleMeta );
        E.$( "readSubject" ).addEventListener( "click", function ()
        {
            if( ! String( getSelection() ) ) E.toggleMeta();     // not while its words are being selected
        } );
        E.$( "acctSel" ).addEventListener( "ayni:change", function ( e ) { E.openAccount( e.detail.value ); } );
        E.$( "syncIndicator" ).addEventListener( "click", function () { E.refresh( true ); } );

        // The magnifier opens the field; its × and Escape clear the search and fold it.
        var input = E.$( "searchInput" );
        input.addEventListener( "keydown", function ( e )
        {
            if( e.key === "Enter" ) { e.preventDefault(); E.search( input.value ); }
        } );
        input.addEventListener( "input", function () { if( ! input.value ) E.search( "" ); } );
        // The funnel inside opens the advanced search (search.js).
        E.searchFold = Ayni.searchField( E.$( "searchWrap" ), { tip: false, filter: E.openAdvSearch, filterTip: E.T( "mail.advTitle" ),
                                                               onClose: E.clearSearch } );
        E.searchFold.filtered( 0 );        // the funnel's tooltip from the start

        // the phone's Back closes a message instead of leaving the app
        window.addEventListener( "popstate", function () { if( S.open ) E.closeMessage( false ); } );

        document.addEventListener( "visibilitychange", function () { if( ! document.hidden ) E.refresh( false ); } );
        // new mail pushed to this device (sw.js): the counts at once
        if( navigator.serviceWorker )
            navigator.serviceWorker.addEventListener( "message", function ( e ) { if( e.data && e.data.mail === "new" ) E.refresh( false ); } );
        setInterval( function () { if( ! document.hidden ) E.refresh( false ); }, 3 * 60 * 1000 );

        var last = E.recall();
        // a notification's link: that account's Inbox (sw.js opens email/?a=<id>).
        // The launcher's search adds the tray (t), its words (q) and the
        // message found (m = its ref, mid = its Message-ID, s = its subject).
        // an Assistant draft (?proposal=<id>): asked now, before the address is cleaned below
        var draftAsk = window.NayiveUI ? NayiveUI.proposal( [ "mail.draft" ] ) : Promise.resolve( null );
        var ask = new URLSearchParams( location.search ), want = ask.get( "a" );
        var deep = want ? { q: ask.get( "q" ) || "", m: ask.get( "m" ), mid: ask.get( "mid" ) || "", s: ask.get( "s" ) || "" } : null;
        if( want ) { last = { acct: want, tray: ask.get( "t" ) || "inbox" }; try { history.replaceState( null, "", location.pathname ); } catch( e ) {} }
        E.plug( "loading" );
        try { await Promise.all( [ E.loadAccounts(), E.loadLabels(), E.loadSettings() ] ); }
        catch( err )
        {
            // no answer: the plug, coming back, or the next minutes try again
            // (E.refresh), and then open what was asked
            S.bootFailed = true;
            S.last = last;
            E.plug( "offline" );
            Ayni.toast( "err", E.errText( err ) );
            return;
        }
        applyLast( last );
        E.showAccounts();
        var restored = E.restoreLocal();    // compose.js: a mail not saved last time
        if( deep && S.acct === want ) openAsked( deep );
        openDraft( draftAsk, restored );
    };

    // An Assistant draft (server/go/assistant_secretary.go, "mail.draft"):
    // opened in the editor as a new mail, which saves it to Drafts its own
    // way; the user sends it. A mail already being written (one brought back
    // just now) is never replaced: the proposal then stays open.
    var DRAFT_ADDR = /^[^\s@<>",;]+@[^\s@<>",;]+$/;
    async function openDraft( draftAsk, restored )
    {
        var p = await draftAsk;
        if( ! p ) return;
        try { await restored; } catch( e ) {}
        var d = p.data;
        var str = function ( v, max ) { return typeof v === "string" ? v.slice( 0, max ) : ""; };
        var addrs = function ( v ) { return ( Array.isArray( v ) ? v : [] ).filter( function ( a ) { return typeof a === "string" && DRAFT_ADDR.test( a ); } ).slice( 0, 20 ); };
        var fill = { acct: str( d.account, 200 ), to: addrs( d.to ), cc: addrs( d.cc ), subject: str( d.subject, 300 ).replace( /[\r\n]+/g, " " ),
                     text: str( d.text, 20000 ) };
        if( ! fill.text.trim() ) { Ayni.toast( "err", E.T( "proposal.bad" ) ); return; }
        if( ! S.accounts.length ) { Ayni.toast( "err", E.T( "mail.propNoAccount" ) ); return; }
        if( E.writing() ) { Ayni.toast( "err", E.T( "mail.propBusy" ) ); return; }
        E.compose( { mode: "new", fill: fill } );
        p.done( "applied" );
    }

    // The launcher's search result: its words in the box, the message open.
    function openAsked( d )
    {
        if( d.q )
        {
            E.$( "searchInput" ).value = d.q;
            E.searchFold.open( true );
            E.search( d.q );
        }
        if( d.m ) E.openMessage( { ref: d.m, mid: d.mid, subject: d.s, acct: S.acct } );
    }

    // The account signed in here (its copies on this device are its own,
    // compose.js): from the boot's probe, or asked now when that had none.
    E.whoami = async function ()
    {
        if( ! S.user )
        {
            try { var w = await AyniNet.probeAccess(); S.user = ( w && w.user ) || ""; } catch( e ) {}
        }
        return S.user;
    };

    document.addEventListener( "DOMContentLoaded", function ()
    {
        Ayni.i18n.ready.then( function ()
        {
            AyniBoot.boot( null, function ( who ) { S.user = ( who && who.user ) || ""; return E.start(); } );
        } );
    } );
} )();
