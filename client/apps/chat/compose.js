// SEALED - a user-data write path (docs/sealed-crud.md): announce a change, keep it minimal, then `node tools/data-safety-test/run.mjs` must be ALL GREEN.
/*
 * compose.js - writing (the bar at the bottom, emoji, the clip's panel, the
 * Send button held down: without sound, or scheduled), holding a message down
 * (react, reply, forward, copy, edit, info, delete), and searching inside a
 * conversation. See core.js.
 */
( function ()
{
    "use strict";

    var C = window.NayiveChat;
    var S = C.S, h = C.h, T = C.T;
    var HERE = document.currentScript ? document.currentScript.src : location.href;   // the Language app's modules sit beside chat/

    var ta, cbox, quoteSlot, sendBtn, laterBtn, composer, fmtBar, fmtBtn, panel = null;
    var laterSheet = null;     // the open list of scheduled texts: { render, close }
    var lastTyping = 0;

    var QUICK = [ "👍", "❤️", "😂", "😮", "😢", "🙏" ];

    // ---------------------------------------------------------------------
    // the bar at the bottom
    // ---------------------------------------------------------------------

    C.buildComposer = function ()
    {
        ta = h( "textarea", { attrs: { rows: "1", placeholder: T( "chat.message" ), "aria-label": T( "chat.message" ),
                                       enterkeyhint: "send" } } );
        quoteSlot = h( "div" );
        // The clock shows only while this chat has texts of mine scheduled
        // (Telegram's place for it); a tap lists them.
        laterBtn = C.btn( "clock", "chat.scheduledList", openLaterList, "later-btn" );
        laterBtn.hidden = true;
        // (the ids: the chat's "?" help finds them)
        // The clip sits outside the box, before it.
        var attachBtn = C.btn( "clip", "chat.attach", function () { togglePanel( "attach" ); }, "attach-btn" );
        attachBtn.id = "attachBtn";
        var row1 = h( "div", { class: "row1" }, ta, laterBtn );
        cbox = h( "div", { class: "cbox" }, quoteSlot, row1 );
        // An Ayni button with a second action (data-alt): a press sends, a
        // double-click, hold or Shift+Enter opens the send menu.
        sendBtn = h( "button", { class: "btn primary send", attrs: { type: "button", "data-tip": T( "chat.sendMsg" ), "aria-label": T( "chat.sendMsg" ),
                                                                    "data-alt": T( "chat.sendSilent" ) + " / " + T( "chat.schedule" ) } } );
        sendBtn.appendChild( C.ic( "send" ) );
        fmtBar = buildFmtBar();
        // The format bar waits behind a faint "T" on the box's left edge; a
        // tap brings it up (and the focus to the box).
        fmtBtn = C.btn( "textfmt", "chat.fmtName", function () { fmtBar.classList.add( "on" ); ta.focus(); }, "fmt-open" );
        fmtBtn.id = "fmtBtn";
        // The emoji: a faint circle beside the "T", in a desktop window only
        // (a phone's or a tablet's keyboard has its own).
        var emojiBtn = Ayni.frame.windowed ? C.btn( "smile", "chat.emoji", function () { togglePanel( "emoji" ); }, "fmt-open emoji-open" ) : null;
        if( emojiBtn ) emojiBtn.id = "emojiBtn";
        composer = h( "div", { class: "composer", attrs: { id: "composer", "data-toasts-above": "" } }, fmtBtn, emojiBtn, fmtBar, attachBtn, cbox, sendBtn );
        wireSendHold();
        grow();                                // an empty box: Send starts disabled

        ta.addEventListener( "input", function ( e ) { if( ! marking ) smiley( e ); grow(); typing(); C.keepDraft(); } );
        // Once up, the format bar stays while the focus is in the bar at the
        // bottom (emoji, clip, Send give it back to the box).
        composer.addEventListener( "focusout", function ( e )
        {
            if( ! composer.contains( e.relatedTarget ) ) fmtBar.classList.remove( "on" );
        } );
        // A new line after a "- " item starts the next item; after an empty
        // one it ends the list (Shift+Enter with a mouse, Enter on a phone).
        ta.addEventListener( "beforeinput", function ( e )
        {
            if( ( e.inputType === "insertLineBreak" || e.inputType === "insertParagraph" ) && ! e.isComposing && listEnter() )
                e.preventDefault();
        } );
        ta.addEventListener( "keydown", function ( e )
        {
            if( e.key === "Backspace" && unSmiley() ) { e.preventDefault(); grow(); return; }
            if( e.key === "Enter" && ! e.shiftKey && ! e.isComposing && matchMedia( "(pointer: fine)" ).matches )
            {
                e.preventDefault();
                send();
            }
            else if( e.key === "Escape" && ( S.replyTo || S.editing ) ) { e.preventDefault(); C.resetComposer(); }
        } );
        document.addEventListener( "click", function ( e )
        {
            if( panel && e.target.isConnected && ! panel.contains( e.target ) && ! e.target.closest( ".cbox .btn, #emojiBtn, #attachBtn" ) ) closePanel();
        } );
        return composer;
    };

    // ---------------------------------------------------------------------
    // the format bar: *bold*, _italic_, ~strike~ and "- " lists (marks.js)
    // ---------------------------------------------------------------------

    var ITEM_RE = window.Ayni.marks.ITEM_RE;     // a "- " list line
    var marking = false;       // a bar change is going in: no emoticon swap

    function buildFmtBar()
    {
        var bar = h( "div", { class: "fmt-bar", attrs: { role: "toolbar", "aria-label": T( "chat.fmtName" ) } },
            C.btn( "back",   "chat.back",      function () { bar.classList.remove( "on" ); }, "fmt-close" ),
            C.btn( "bold",   "chat.fmtBold",   function () { wrap( "*" ); } ),
            C.btn( "italic", "chat.fmtItalic", function () { wrap( "_" ); } ),
            C.btn( "strike", "chat.fmtStrike", function () { wrap( "~" ); } ),
            C.btn( "list",   "chat.fmtList",   listLines ) );
        // A press must not take the focus (and the selection) from the box,
        // or the bar would hide under the finger.
        [ "pointerdown", "mousedown" ].forEach( function ( t )
        {
            bar.addEventListener( t, function ( e ) { e.preventDefault(); } );
        } );
        return bar;
    }

    // Replace ta[a, b) with `text` as typing would: Ctrl+Z undoes it, and
    // the box's input work (size, "typing…", the kept draft) runs.
    function edit( a, b, text )
    {
        ta.setSelectionRange( a, b );
        marking = true;
        var ok = false;
        try { ok = document.execCommand( "insertText", false, text ); } catch( _ ) {}
        if( ! ok )
        {
            ta.setRangeText( text, a, b, "end" );
            ta.dispatchEvent( new Event( "input" ) );
        }
        marking = false;
    }

    // B / I / S: put the marks round each selected line (spaces left out),
    // or take them away when all of them have them already. With nothing
    // selected: the pair, the cursor inside (pressed again: the pair goes).
    function wrap( mk )
    {
        ta.focus();
        var v = ta.value, a = ta.selectionStart, b = ta.selectionEnd;
        if( a === b )
        {
            if( v.charAt( a - 1 ) === mk && v.charAt( a ) === mk ) { edit( a - 1, a + 1, "" ); return; }
            edit( a, a, mk + mk );
            ta.setSelectionRange( a + 1, a + 1 );
            return;
        }
        var sel = v.slice( a, b );
        if( sel.indexOf( "\n" ) < 0 && v.charAt( a - 1 ) === mk && v.charAt( b ) === mk )
        {
            edit( a - 1, b + 1, sel );
            ta.setSelectionRange( a - 1, b - 1 );
            return;
        }
        var parts = sel.split( "\n" ).map( function ( l ) { return /^(\s*)(.*?)(\s*)$/.exec( l ); } );
        var on = parts.some( function ( p ) { return p[ 2 ]; } ) && parts.every( function ( p )
        {
            return ! p[ 2 ] || ( p[ 2 ].length >= 2 && p[ 2 ].charAt( 0 ) === mk && p[ 2 ].slice( -1 ) === mk );
        } );
        var out = parts.map( function ( p )
        {
            return p[ 2 ] ? p[ 1 ] + ( on ? p[ 2 ].slice( 1, -1 ) : mk + p[ 2 ] + mk ) + p[ 3 ] : p[ 0 ];
        } ).join( "\n" );
        edit( a, b, out );
        ta.setSelectionRange( a, a + out.length );
    }

    // List: "- " at the start of the cursor's line, or of every selected
    // line (empty ones aside); taken away when all of them have it.
    function listLines()
    {
        ta.focus();
        var v = ta.value, a = ta.selectionStart, b = ta.selectionEnd;
        var from = v.lastIndexOf( "\n", a - 1 ) + 1;
        var to = v.indexOf( "\n", b > a && v.charAt( b - 1 ) === "\n" ? b - 1 : b );
        if( to < 0 ) to = v.length;
        var lines = v.slice( from, to ).split( "\n" );
        var on = lines.some( function ( l ) { return ITEM_RE.test( l ); } ) &&
                 lines.every( function ( l ) { return ITEM_RE.test( l ) || ! l.trim(); } );
        var out = lines.map( function ( l )
        {
            if( on ) return l.replace( /^([ \t]*)- /, "$1" );
            return ITEM_RE.test( l ) || ( lines.length > 1 && ! l.trim() ) ? l : "- " + l;
        } ).join( "\n" );
        edit( from, to, out );
        if( a !== b ) { ta.setSelectionRange( from, from + out.length ); return; }
        var c = Math.max( from, a + out.length - ( to - from ) );
        ta.setSelectionRange( c, c );
    }

    // A new line typed in a "- " item: the next item, or the list's end.
    function listEnter()
    {
        var v = ta.value, a = ta.selectionStart;
        if( a !== ta.selectionEnd ) return false;
        var from = v.lastIndexOf( "\n", a - 1 ) + 1, m = ITEM_RE.exec( v.slice( from, a ) );
        if( ! m ) return false;
        var end = v.indexOf( "\n", a );
        if( end < 0 ) end = v.length;
        if( v.slice( from + m[ 0 ].length, end ).trim() ) edit( a, a, "\n" + m[ 0 ] );
        else { edit( from, end, "" ); ta.setSelectionRange( from, from ); }
        return true;
    }

    function grow()
    {
        // Every change of the box's words comes through here: Send is
        // disabled while there is nothing to send (an edit of a picture's
        // caption may empty it).
        if( sendBtn ) sendBtn.setAttribute( "aria-disabled", ! ta.value.trim() && ! ( S.editing && S.editing.kind !== "text" ) ? "true" : "false" );
        // Hidden (the chat is not on screen yet) there is nothing to measure:
        // leave it to its one-row CSS size.
        if( ! ta.offsetParent ) { ta.style.height = ""; return; }
        ta.style.height = "auto";
        ta.style.height = Math.min( ta.scrollHeight, 140 ) + "px";
    }

    function typing()
    {
        if( ! S.open || ! ta.value.trim() || S.editing ) return;
        if( Date.now() - lastTyping < 4000 ) return;
        lastTyping = Date.now();
        C.api( "POST", "conv/" + S.open + "/typing" ).catch( function () {} );
    }

    // Emoticons become emoji as you write (Ayni.smileys).
    var swaps = Ayni.smileys( function () { return ta; } ), smiley = swaps.input, unSmiley = swaps.undo, smileyTail = swaps.tail;

    C.focusComposer = function () { try { ta.focus(); } catch( _ ) {} };

    // A shared link, ready to send (chat.js ?text=). After the words already
    // written in that chat, never over them (J3).
    C.fillComposer = function ( text )
    {
        ta.value = ta.value.trim() ? ta.value.replace( /\s+$/, "" ) + " " + text : text;
        grow();
        C.keepDraft();
    };

    // keep: the box only (another chat opening) - that chat's kept words
    // stay. Otherwise they go too: sent, scheduled, the edit or the reply
    // given up.
    C.resetComposer = function ( keep )
    {
        S.replyTo = null;
        S.editing = null;
        if( quoteSlot ) quoteSlot.textContent = "";
        if( ta ) { ta.value = ""; grow(); }
        closePanel();
        if( ! keep ) C.keepDraft();
    };

    // The reply quote alone, taken by a photo, a file, a place, a contact or
    // a poll (media.js): the box's words and an edit stay (J3). Its id, or 0.
    C.takeReply = function ()
    {
        var id = S.replyTo ? S.replyTo.id : 0;
        if( S.replyTo ) { S.replyTo = null; if( quoteSlot ) quoteSlot.textContent = ""; }
        return id;
    };

    // ---------------------------------------------------------------------
    // WHAT IS BEING WRITTEN, per chat (data-safety J3, mail-chat #26)
    //
    // The box's words - and the message they edit, while it is an edit -
    // are kept per chat as they are typed: in memory, and in localStorage
    // ("nayive-chat-draft:<whose>|<world>|<chat>", one item per chat, so two
    // windows never write over each other's). Opening another chat - a click
    // in the list, a notification tapped while writing, a shared link -
    // leaves them there; they come back when that chat opens again, also
    // after a reload. Sent, scheduled, or the box emptied: they go.
    // ---------------------------------------------------------------------

    var drafts = {};          // key -> { text, edit }: this page's own copy (localStorage may refuse)

    function draftKey( conv ) { return "nayive-chat-draft:" + ( C.scope() || "?" ) + "|" + C.W( conv ).api + "|" + conv; }

    C.keepDraft = function ()
    {
        if( ! S.open || ! ta ) return;
        var k = draftKey( S.open );
        var d = ta.value.trim() || S.editing ? { text: ta.value, edit: S.editing ? S.editing.id : 0 } : null;
        if( d ) drafts[ k ] = d;
        else delete drafts[ k ];
        if( ! C.scope() ) return;          // whose is not known yet: this page only
        try { if( d ) localStorage.setItem( k, JSON.stringify( d ) ); else localStorage.removeItem( k ); } catch( _ ) {}
    };

    function draftOf( conv )
    {
        var k = draftKey( conv );
        if( drafts[ k ] ) return drafts[ k ];
        try { return JSON.parse( localStorage.getItem( k ) || "null" ); } catch( _ ) { return null; }
    }

    // A chat's kept words, back in the box (conv.js openConv). Its edit, if
    // it was one, once the messages are in: C.restoreEdit.
    C.restoreDraft = function ( conv )
    {
        var d = draftOf( conv );
        if( ! d || ! ta ) return null;
        ta.value = d.text || "";
        grow();
        return d;
    };

    C.restoreEdit = function ( conv, d )
    {
        if( ! d || ! d.edit || S.open !== conv || S.editing ) return;
        var m = S.msgs.get( d.edit );
        if( ! m || m.deleted || m.from !== C.me() ) return;     // gone (or not loaded): the words stay, as a new message
        var text = ta.value;
        C.editMsg( m );
        ta.value = text;
        grow();
        C.keepDraft();
    };

    // A text scheduled from a chat no longer on screen: its kept copy goes
    // (or it would come back, ready to go a second time).
    function dropDraftIf( conv, text )
    {
        var d = draftOf( conv );
        if( ! d || String( d.text || "" ).trim() !== text ) return;
        var k = draftKey( conv );
        delete drafts[ k ];
        try { localStorage.removeItem( k ); } catch( _ ) {}
    }

    function quoteBar( title, text, color )
    {
        quoteSlot.textContent = "";
        var x = C.btn( "x", "ui.cancel", function () { C.resetComposer(); }, "x" );
        quoteSlot.appendChild( h( "span", { class: "quote", data: { c: String( color ) } },
                                  h( "b", { text: title } ), h( "span", { text: text } ), x ) );
    }

    C.replyTo = function ( m )
    {
        S.editing = null;
        S.replyTo = m;
        quoteBar( C.nameOf( m.from ), C.preview( m )[ 1 ], C.colorOf( m.from ) );
        C.focusComposer();
    };

    C.editMsg = function ( m )
    {
        S.replyTo = null;
        S.editing = m;
        quoteBar( T( "chat.editing" ), C.preview( m )[ 1 ], 0 );
        ta.value = C.cutOrig( m.text );        // a translation: its original stays as it is (send)
        grow();
        C.keepDraft();
        C.focusComposer();
    };

    // opts.silent: "Send without sound" (the Send button held down).
    // opts.text: send this instead of the box's text ("Translate and send").
    async function send( opts )
    {
        var text = opts && opts.text ? opts.text : smileyTail( ta.value.trim() );
        if( ! S.open ) return;
        // The server's limit (chat.go chatMaxText, in runes): over it, a send
        // is refused and its retry fails for ever. The text stays in the box.
        if( Array.from( text ).length > 4000 ) { C.toast( "warn", "chat.tooLong" ); return; }
        if( S.editing )
        {
            var m = S.editing, conv = S.open;
            if( ! text && m.kind === "text" ) return;
            var full = text ? text + C.origPart( m.text ) : "";     // a translation keeps its original
            if( Array.from( full ).length > 4000 ) { C.toast( "warn", "chat.tooLong" ); return; }
            C.resetComposer();
            fmtBar.classList.remove( "on" );   // sent: the format bar folds
            try
            {
                var out = await C.api( "PATCH", "conv/" + conv + "/messages/" + m.id, { text: full } );
                if( S.open === conv ) { S.msgs.set( out.id, out ); C.redraw( out.id ); }   // ids are per chat
            }
            catch( e )
            {
                C.fail( e );
                // The edit is not lost: it goes back in the box, still an
                // edit - unless the box was used for something else meanwhile.
                if( S.open === conv && ! S.editing && ! S.replyTo && ! ta.value )
                {
                    C.editMsg( m );
                    ta.value = text;
                    grow();
                    C.keepDraft();
                }
            }
            return;
        }
        if( ! text ) { C.focusComposer(); return; }
        if( ! opts )
        {
            var conv0 = S.open;
            C.nightGate( conv0, function ( silent ) { if( S.open === conv0 ) send( { silent: silent } ); } );
            return;
        }
        var reply = S.replyTo ? S.replyTo.id : 0;
        C.resetComposer();
        fmtBar.classList.remove( "on" );       // sent: the format bar folds
        C.focusComposer();
        var body = { kind: "text", text: text, replyTo: reply };
        if( opts && opts.silent ) body.silent = true;
        C.sendMsg( body );
    }

    // ---------------------------------------------------------------------
    // the Send button held down (or right-clicked): send without sound, or
    // schedule it - Telegram's two, with something written and not while
    // editing a message
    // ---------------------------------------------------------------------

    function wireSendHold()
    {
        Ayni.init( sendBtn );
        // Chat's own tip: in the box Shift+Enter is a new line, a right-click
        // opens the menu too, and the menu has more than two choices.
        sendBtn.setTip = function () { sendBtn.dataset.tip = T( Ayni.isTouch() ? "chat.sendTipHold" : "chat.sendTipMouse" ); };
        sendBtn.setTip();
        sendBtn.addEventListener( "ayni:press", function ( e ) { if( e.detail.second ) openSendMenu(); else send(); } );
        // A right-click opens the menu too (the help says so). A finger's own
        // long press is Ayni's hold above: it must not open the menu twice.
        sendBtn.addEventListener( "contextmenu", function ( e ) { if( e.pointerType !== "touch" ) openSendMenu(); } );
    }

    // A small menu over the button (an Ayni menu, Ayni.menuAt: it shows when
    // the finger lifts, and a press elsewhere closes it).
    function openSendMenu()
    {
        if( sendBtn.getAttribute( "aria-expanded" ) === "true" || ! S.open || S.editing || ! ta.value.trim() ) return;
        closePanel();
        var items = [
            { id: "silent",   label: T( "chat.sendSilent" ), icon: C.icon( "bell-off" ), run: function () { send( { silent: true } ); } },
            { id: "schedule", label: T( "chat.schedule" ),   icon: C.icon( "clock" ),    run: schedule }
        ];
        // The translator needs a signed-in account (/api/translate/config).
        if( S.mode === "owner" ) items.push( { id: "translate", label: T( "chat.translateSend" ), icon: Ayni.icon( "translate" ), run: translateSend } );
        Ayni.menuAt( items, { anchor: sendBtn } );   // a hold has buzzed already (Ayni)
    }

    // ---------------------------------------------------------------------
    // night: a plain send - text, photo, file, place, contact, poll - while it
    // is 22:00-10:00 for someone in the chat who is not on it now asks "without
    // sound?" (his call, 2026-10-10). The answer holds for that chat for an
    // hour - the question says until when - then it asks again.
    // ---------------------------------------------------------------------

    var nightPick = {};   // conv -> { silent, until }

    // The others in `conv` it is night for now: [ { name, time } ]. Their
    // zones come from their own pages (the server's zonesFor).
    function nightFor( conv )
    {
        var w = C.W( conv ), out = [];
        C.membersOf( conv ).forEach( function ( p )
        {
            var z = w.zones && w.zones[ p ];
            if( p === w.me || ! z || w.online.has( p ) ) return;
            var hh, mm;
            try
            {
                new Intl.DateTimeFormat( "en-GB", { timeZone: z, hour: "2-digit", minute: "2-digit", hourCycle: "h23" } )
                    .formatToParts( new Date() ).forEach( function ( x )
                    {
                        if( x.type === "hour" ) hh = x.value;
                        if( x.type === "minute" ) mm = x.value;
                    } );
            }
            catch( _ ) { return; }   // a zone this browser does not know
            var hour = parseInt( hh, 10 );
            if( hour >= 22 || hour < 10 ) out.push( { name: C.nameOf( p, conv ), time: hh + ":" + mm } );
        } );
        return out;
    }

    // go( silent ) sends. It runs at once by day, or with this chat's recent
    // answer; else after the question.
    C.nightGate = function ( conv, go )
    {
        var who = nightFor( conv ), pick = nightPick[ conv ];
        if( ! who.length ) go( false );
        else if( pick && pick.until > Date.now() ) go( pick.silent );
        else setTimeout( function () { nightAsk( who, conv, go ); } );   // after this click's own "close the panel"
    };

    // The question, a modal dialog with no way out but its two answers: by
    // now the photo step or the sheet is closed, the reply taken, so closing
    // it lost the message (a press outside a menu did). A press outside does
    // nothing, nor Esc; a phone's Back that closes it anyway asks again.
    // Another chat opening under it (a notification tapped) drops it.
    function nightAsk( who, conv, go )
    {
        if( S.open !== conv ) return;
        closePanel();
        var names = who.slice( 0, 2 ).map( function ( x ) { return x.name; } ).join( ", " ) + ( who.length > 2 ? " +" + ( who.length - 2 ) : "" );
        var d = Ayni.dialog( { title: who.length === 1 ? C.TF( "chat.nightAt", { time: who[ 0 ].time, who: names } ) : C.TF( "chat.nightFor", { who: names } ) } );
        var done = false, untrack = null;
        function choice( icon, key, silent )
        {
            var b = h( "button", { class: "btn text bordered", attrs: { type: "button" } }, C.ic( icon ), T( key ) );
            b.addEventListener( "click", function ()
            {
                if( done ) return;
                done = true;
                untrack();
                d.close();
                if( S.open !== conv ) return;
                nightPick[ conv ] = { silent: silent, until: Date.now() + 60 * 60 * 1000 };
                go( silent );
            } );
            d.body.appendChild( h( "div", { class: "pick-opt" }, b ) );
            return b;
        }
        choice( "bell-off", "chat.sendSilent", true ).autofocus = true;
        choice( "bell", "chat.sendLoud", false );
        // Say the answer holds, so a later quiet send is not taken for a loud one.
        d.body.appendChild( h( "p", { class: "hint", text: C.TF( "chat.nightHold", { time: C.time( Date.now() + 60 * 60 * 1000 ) } ) } ) );
        d.dialog.addEventListener( "keydown", function ( e ) { if( e.key === "Escape" ) e.preventDefault(); } );   // before Ayni's Esc
        d.dialog.addEventListener( "cancel", function ( e ) { e.preventDefault(); } );
        d.dialog.addEventListener( "close", function ()
        {
            if( done ) return;
            done = true;
            untrack();
            setTimeout( function () { nightAsk( who, conv, go ); } );
        } );
        untrack = C.trackSheet( function () { done = true; untrack(); d.close(); } );
        d.show();
        NayiveUI.applySheetButtons( d.dialog );
    }

    function whenLabel( ms ) { return C.dayLabel( ms ) + " " + C.time( ms ); }

    // ---------------------------------------------------------------------
    // "Translate and send": the Language app's translator turns the text
    // into the picked language; the message is the translation with the
    // original after C.ORIG (drawn small under it, conv.js textNodes). The
    // same engines, Local mode and download questions as the Language app.
    // ---------------------------------------------------------------------

    var trLoad = null;     // Promise of { tr, M (translator.js), L (languages.js) }
    var TR_KEY = "chat.translate";   // { from, to: { conv: lang } }: this device's picks

    function loadTranslator()
    {
        if( trLoad ) return trLoad;
        trLoad = ( async function ()
        {
            var files = [ "translator.js", "languages.js", "engine-chrome.js", "engine-bergamot.js",
                          "engine-mymemory.js", "engine-libretranslate.js", "engine-lingva.js" ];
            var mods = await Promise.all( files.map( function ( f ) { return import( new URL( "../language/" + f, HERE ).href ); } ) );
            var shared = await fetch( "/api/translate/config", { credentials: "same-origin", signal: AbortSignal.timeout( 5000 ) } )
                .then( function ( r ) { return r.ok ? r.json() : null; } ).catch( function () { return null; } );
            var tr = new mods[ 0 ].Translator( { adapters: mods.slice( 2 ).map( function ( m ) { return m.default; } ), shared: shared } );
            await tr.init();
            return { tr: tr, M: mods[ 0 ], L: mods[ 1 ] };
        } )();
        trLoad.catch( function () { trLoad = null; } );   // a failed load is tried again next time
        return trLoad;
    }

    function trPicks()
    {
        try { var p = JSON.parse( localStorage.getItem( TR_KEY ) || "{}" ); if( p && typeof p === "object" ) return p; } catch( _ ) {}
        return {};
    }

    function trKeep( p ) { try { localStorage.setItem( TR_KEY, JSON.stringify( p ) ); } catch( _ ) {} }

    async function translateSend()
    {
        var original = smileyTail( ta.value.trim() ), conv = S.open;
        if( ! original || ! conv ) return;
        var fromEl = h( "div", { class: "picker", attrs: { "aria-label": T( "language.from" ) } } );
        var toEl   = h( "div", { class: "picker", attrs: { "aria-label": T( "language.to" ) } } );
        var out    = h( "div", { class: "tr-out", attrs: { "aria-live": "polite" } } );
        var status = h( "p", { class: "tr-status", text: T( "language.working" ) } );
        var ok = Ayni.dialogButton( "primary", T( "chat.send" ) );
        ok.disabled = true;
        var busy = null, result = null, lib = null;
        var sh = C.sheet( T( "chat.translateSend" ), h( "div", {},
            h( "div", { class: "tr-langs" }, fromEl, toEl ), out, status ), ok,
            function () { if( busy ) busy.abort(); busy = null; }, "tr-sheet" );

        try { lib = await loadTranslator(); }
        catch( e ) { status.textContent = T( "chat.translateNoLoad" ); status.classList.add( "err" ); return; }

        var ui = Ayni.i18n.lang(), L = lib.L, picks = trPicks();
        var name = function ( c ) { return L.languageName( c, ui ); };
        var langs = L.LANGS.map( function ( c ) { return { value: c, text: name( c ) }; } );
        var from = Ayni.picker( fromEl, { options: [ { value: "auto", text: T( "language.detect" ) } ].concat( langs ),
                                          value: picks.from || ( L.LANGS.indexOf( ui ) >= 0 ? ui : "auto" ) } );
        var to = Ayni.picker( toEl, { options: langs,
                                      value: ( picks.to && picks.to[ conv ] ) || L.LANGS.filter( function ( c ) { return c !== ui; } )[ 0 ] } );
        fromEl.addEventListener( "ayni:change", function () { var p = trPicks(); p.from = from.value; trKeep( p ); run( false ); } );
        toEl.addEventListener( "ayni:change", function ()
        {
            var p = trPicks(); p.to = p.to || {}; p.to[ conv ] = to.value; trKeep( p ); run( false );
        } );

        ok.addEventListener( "click", function ()
        {
            if( ! result ) return;
            var text = result + C.ORIG + original;
            sh.close();
            C.nightGate( conv, function ( silent ) { if( S.open === conv ) send( { silent: silent, text: text } ); } );
        } );

        function say( key, vars, err )
        {
            status.textContent = vars ? C.TF( key, vars ) : T( key );
            status.classList.toggle( "err", !! err );
        }

        async function run( allowRemote )
        {
            if( busy ) busy.abort();
            var ctl = busy = new AbortController();
            result = null; ok.disabled = true; out.textContent = "";
            if( from.value === to.value ) { say( "language.sameLangs", null, true ); return; }
            say( "language.working" );
            try
            {
                var r = await lib.tr.translate( { text: original, source: from.value, target: to.value, allowRemote: !! allowRemote },
                                                { signal: ctl.signal, confirmDownload: confirmDownload,
                                                  beforeRemote: allowRemote ? undefined : remoteNotice } );
                if( busy !== ctl ) return;
                result = r.text.trim();
                out.textContent = result;
                status.textContent = ""; status.classList.remove( "err" );
                ok.disabled = ! result;
            }
            catch( err )
            {
                if( busy !== ctl ) return;
                await trouble( err, allowRemote );
            }
            finally { if( busy === ctl ) busy = null; }
        }

        // The Language app's own answers (page.js showError, confirmDownload,
        // remoteNotice): the text never leaves the device unasked.
        async function trouble( err, allowRemote )
        {
            var c = err && err.category, d = ( err && err.details ) || {};
            if( c === "aborted" ) return;
            if( err instanceof lib.M.LocalModeError )
            {
                say( "language.noLocal", { from: name( err.source ), to: name( err.target ) }, true );
                if( ! err.remoteEngineIds.length || allowRemote ) return;
                var names = err.remoteEngineIds.map( engineName ).join( ", " );
                if( await Ayni.confirm( { title: T( "language.noLocalTitle" ), confirm: T( "language.useOnline" ),
                                          body: C.TF( "language.noLocalAsk", { from: name( err.source ), to: name( err.target ), engines: names } ) } ) ) run( true );
                return;
            }
            if( err instanceof lib.M.AllEnginesFailedError )
            {
                var tried = err.attempts.filter( function ( a ) { return ! a.declined; } );
                say( tried.length ? "language.allFailed" : err.attempts.length ? "language.declined" : "language.noEngine", null, true );
                return;
            }
            if( d.reason === "no-detector" ) return say( "language.noDetector", null, true );
            if( d.reason === "low-confidence" ) return say( "language.unclear", null, true );
            if( d.detected ) return say( "language.detectedSame", { lang: name( d.detected ) }, true );
            say( "language.err." + ( c || "internal" ), null, true );
        }

        function engineName( id )
        {
            var e = lib.tr.getEngines().filter( function ( x ) { return x.id === id; } )[ 0 ];
            return e ? e.name : id;
        }

        function confirmDownload( d )
        {
            return Ayni.confirm( { title: T( "language.dlTitle" ), confirm: T( "language.dlYes" ),
                                   body: C.TF( d.bytes ? "language.dlBody" : "language.dlBodyNoSize",
                                               { from: name( d.source ), to: name( d.target ), engine: d.engineName, size: d.bytes ? Ayni.fmtBytes( d.bytes ) : "" } ) } );
        }

        async function remoteNotice()
        {
            var p = lib.tr.getPreferences();
            var remote = lib.tr.getEngines().filter( function ( e ) { return e.enabled && e.location === "remote" && p.remoteNoticeShown.indexOf( e.id ) < 0; } );
            if( ! remote.length ) return;
            lib.tr.setPreferences( { remoteNoticeShown: p.remoteNoticeShown.concat( remote.map( function ( e ) { return e.id; } ) ) } );
            await Ayni.alert( { title: T( "language.remoteTitle" ),
                                body: C.TF( "language.remoteBody", { engines: remote.map( function ( e ) { return e.name; } ).join( ", " ) } ) } );
        }

        run( false );
    }

    // "Schedule message": the day and time, then the server keeps it and
    // sends it then - this page may be closed by that time.
    function schedule()
    {
        var raw = ta.value.trim(), text = smileyTail( raw );     // as a normal Send (send)
        var conv = S.open;
        if( ! text || ! conv ) return;
        if( Array.from( text ).length > 4000 ) { C.toast( "warn", "chat.tooLong" ); return; }
        var reply = S.replyTo ? S.replyTo.id : 0;
        var cid = C.rid();                         // one scheduled text, however many taps
        var start = new Date( Date.now() + 60 * 60 * 1000 );
        // Ayni's date-and-time field: YYYY-MM-DD HH:MM (local time), typed or picked
        var input = h( "input", { class: "input", attrs: { id: "laterAt" } } );
        var ok = Ayni.dialogButton( "primary", T( "chat.schedule" ) );
        var sh = C.sheet( T( "chat.schedule" ), h( "div", {},
            h( "div", { class: "field" }, h( "label", { attrs: { for: "laterAt" }, text: T( "chat.scheduleWhen" ) }, C.info( T( "chat.scheduleHint" ) ) ),
               h( "div", { class: "input-group" }, input ) ) ), ok, null, "later-sheet" );
        var when = Ayni.dateTimeField( input, { value: start } );
        ok.addEventListener( "click", async function ()
        {
            if( Ayni.focusFirstError( input.closest( "dialog" ) || document ) ) return;   // a typed time that is not one
            var at = input.value.trim() ? when.get().getTime() : NaN;
            if( ! ( at > Date.now() ) ) { C.toast( "warn", "chat.whenPast" ); input.focus(); return; }
            Ayni.setBusy( ok, T( "ui.wait" ) );
            try
            {
                var l = await C.api( "POST", "conv/" + conv + "/later", { text: text, at: at, replyTo: reply, cid: cid } );
                sh.close();
                if( S.open === conv && ta.value.trim() === raw ) { C.resetComposer(); fmtBar.classList.remove( "on" ); }
                else dropDraftIf( conv, raw );
                Ayni.toast( "ok", C.TF( "chat.scheduledFor", { when: whenLabel( l.at ) } ) );
                var c = C.convOf( conv );
                if( c && ! ( c.later || [] ).some( function ( x ) { return x.id === l.id; } ) )
                {
                    c.later = ( c.later || [] ).concat( [ l ] ).sort( function ( a, b ) { return a.at - b.at; } );
                    C.renderLater();
                }
            }
            catch( e ) { Ayni.setBusy( ok, false ); C.fail( e ); }
        } );
        input.addEventListener( "keydown", function ( e ) { if( e.key === "Enter" ) { e.preventDefault(); ok.click(); } } );
    }

    // The clock in the bar: shown while the open chat has texts of mine
    // waiting (the summary's "later"), with how many.
    C.renderLater = function ()
    {
        if( ! laterBtn ) return;
        var c = S.open ? C.convOf( S.open ) : null;
        var n = c && c.later ? c.later.length : 0;
        laterBtn.hidden = ! n;
        var b = laterBtn.querySelector( ".badge" );
        if( ! b ) { b = h( "span", { class: "badge" } ); laterBtn.appendChild( b ); }
        b.textContent = String( n );
        if( laterSheet ) laterSheet.render();
    };

    // The list: when each goes, its text, [send now] [delete]. Delete acts at
    // once - the list itself is the question - and "Undo" schedules it again.
    function openLaterList()
    {
        var conv = S.open;
        var body = h( "div", { class: "later-list" } );
        var sh = null;
        function render()
        {
            var c = C.convOf( conv );
            var list = ( c && S.open === conv && c.later ) || [];
            if( ! list.length ) { if( sh ) sh.close(); return; }
            body.textContent = "";
            list.forEach( function ( l )
            {
                body.appendChild( h( "div", { class: "later-row" },
                    h( "div", { class: "t" }, h( "small", { text: whenLabel( l.at ) } ), h( "span", { text: l.text } ) ),
                    C.btn( "send", "chat.sendNow", function () { act( l, true ); } ),
                    C.btn( "trash", "chat.delete", function () { act( l, false ); }, "danger" ) ) );
            } );
        }
        async function act( l, now )
        {
            var went = false;
            try
            {
                if( now ) await C.api( "POST", "conv/" + conv + "/later/" + l.id + "/send" );
                else await C.api( "DELETE", "conv/" + conv + "/later/" + l.id );
            }
            catch( e ) { if( ! e || e.status !== 404 ) { C.fail( e ); return; } went = true; }   // 404: it already went
            var c = C.convOf( conv );
            if( c && c.later ) c.later = c.later.filter( function ( x ) { return x.id !== l.id; } );
            C.renderLater();
            if( now && S.open === conv ) C.loadSince();
            if( ! now && ! went ) Ayni.toast( "ok", T( "ui.toast.deleted" ), { undo: function () { reschedule( conv, l ); } } );
        }
        render();
        sh = C.sheet( T( "chat.scheduledList" ), body, null, function () { laterSheet = null; } );
        laterSheet = { render: render, close: sh.close };
    }

    // Undo of a deleted scheduled text: the same text, time and reply again
    // (texts only - a scheduled message has no attachments).
    async function reschedule( conv, l )
    {
        try
        {
            var out = await C.api( "POST", "conv/" + conv + "/later", { text: l.text, at: l.at, replyTo: l.replyTo || 0, cid: l.cid || C.rid() } );
            var c = C.convOf( conv );
            if( c && ! ( c.later || [] ).some( function ( x ) { return x.id === out.id; } ) )
            {
                c.later = ( c.later || [] ).concat( [ out ] ).sort( function ( a, b ) { return a.at - b.at; } );
                C.renderLater();
            }
        }
        catch( e ) { C.fail( e ); }
    }

    // Send any JSON message (text, place, contact, poll, a forward) to `conv`
    // (the open one by default), shown at once as "on its way".
    // extra: what only the waiting bubble shows (a photo's local preview).
    // It goes through THE OUTBOX (below) - but a forward (nothing typed in
    // it, its original stays), or a page that cannot keep it (no IndexedDB,
    // whose not known yet), sends it straight, as before.
    C.sendMsg = async function ( body, conv, extra )
    {
        conv = conv || S.open;
        body.cid = body.cid || C.rid();
        if( body.fwdConv || ! C.scope() || ! window.indexedDB ) return sendNow( body, conv, extra );
        var r = { app: "chat:" + body.cid, cid: body.cid, who: C.scope(), api: C.W( conv ).api, conv: conv, body: body,
                  extra: extra && extra.file ? { file: extra.file } : null, at: Date.now(), dead: false };
        outbox.set( r.cid, r );
        outPut( r );
        if( conv === S.open ) unsentTemp( r, extra );
        C.renderList();
        await flow( r.api + "|" + conv, true );
        return null;
    };

    async function sendNow( body, conv, extra )
    {
        var temp = null;
        if( conv === S.open && ! body.fwdConv )
            temp = C.addTemp( Object.assign( {}, body, extra || {}, { cid: body.cid } ) );
        try
        {
            var m = await C.api( "POST", "conv/" + conv + "/messages", body );
            if( temp && S.open === conv ) C.settleTemp( temp, m );
            else if( conv === S.open ) C.loadSince();
            return m;
        }
        catch( e )
        {
            if( temp )
            {
                temp._body = body;
                if( extra ) temp._retry = function () { sendNow( body, conv, extra ); };
                C.failTemp( temp );
            }
            C.fail( e );
            return null;
        }
    }

    C.retry = function ( m )
    {
        if( m._retry ) { C.dropTemp( m ); m._retry(); return; }
        var r = outbox.get( m.cid );
        if( r )
        {
            if( r.dead ) { r.dead = false; outPut( r ); }
            flow( r.api + "|" + r.conv, true );
            return;
        }
        if( ! m._body ) return;
        C.dropTemp( m );
        C.sendMsg( m._body );
    };

    // ---------------------------------------------------------------------
    // THE OUTBOX (data-safety J2, mail-chat #18)
    //
    // A message is kept on this device from the moment Send is pressed until
    // the server has it: IndexedDB "nayive-drafts" (shared/ayni/ayni-doc.js's
    // database of device drafts - sign-out counts what still waits there,
    // asks, and empties it), one record per message, "chat:<cid>". With no
    // network (a lift, a tunnel) or a failing server it waits there, shown
    // in its chat (the clock; the red mark once a try failed - a tap tries
    // again) and in the list, and goes again by itself: when the network is
    // back ("online"), when its chat opens, when the page is seen again, and
    // on the next load. Leaving the chat or reloading never loses it, and it
    // never arrives twice: the server answers a cid it already has with
    // that same message (api_chat.go chatSend). In each chat they go one
    // after the other, in the order written. One the server refuses for good
    // (a 4xx: the chat is gone, I am no longer in it) is "dead": it stops
    // going by itself and no longer holds the others back; its menu (hold
    // it, or right-click) copies or deletes it. Records are this account's
    // (or this link's) only: { app, cid, who, api, conv, body, extra, at,
    // dead }. Not here: a photo or file from this device (media.js upload,
    // its bytes).
    // ---------------------------------------------------------------------

    var outbox = new Map();     // cid -> record: mine, not on the server yet
    var flows  = {};            // "<world api>|<chat>" -> the run sending that chat's, while one is on

    var odb = null;
    function outDb()
    {
        if( odb ) return odb;
        odb = new Promise( function ( resolve )
        {
            var rq;
            try { rq = indexedDB.open( "nayive-drafts", 1 ); }
            catch( _ ) { resolve( null ); return; }
            // the same upgrade as AyniNet.draftsDb (shared/ayni/ayni-net.js): whoever opens it first
            // makes it. Its own copy: the guest page loads no gum-api.js.
            rq.onupgradeneeded = function () { rq.result.createObjectStore( "drafts", { keyPath: "app" } ); };
            rq.onsuccess = function () { resolve( rq.result ); };
            rq.onerror = rq.onblocked = function () { resolve( null ); };
        } );
        return odb;
    }

    // fn( objectStore ) -> request: its result once the transaction is done (null on any failure).
    function outTx( mode, fn )
    {
        return outDb().then( function ( db )
        {
            if( ! db ) return null;
            return new Promise( function ( resolve )
            {
                try
                {
                    var tx = db.transaction( "drafts", mode );
                    var rq = fn( tx.objectStore( "drafts" ) );
                    tx.oncomplete = function () { resolve( rq && rq.result !== undefined ? rq.result : null ); };
                    tx.onerror = tx.onabort = function () { resolve( null ); };
                }
                catch( _ ) { resolve( null ); }
            } );
        } );
    }

    function outPut( r )
    {
        var rec = { app: r.app, cid: r.cid, who: r.who, api: r.api, conv: r.conv, body: r.body, extra: r.extra, at: r.at, dead: r.dead };
        return outTx( "readwrite", function ( os ) { return os.put( rec ); } );
    }
    function outDel( cid ) { return outTx( "readwrite", function ( os ) { return os.delete( "chat:" + cid ); } ); }

    // What an earlier page left waiting (chat.js, once the list is in).
    C.loadOutbox = async function ()
    {
        if( ! window.indexedDB ) return;
        await C.whoami();
        var who = C.scope();
        if( ! who ) return;
        var all = await outTx( "readonly", function ( os ) { return os.getAll( IDBKeyRange.bound( "chat:", "chat:\uffff" ) ); } ) || [];
        var was = C.oldScopes();        // kept before the admin renamed this account: its own now
        all.forEach( function ( r )
        {
            if( ! r.cid || outbox.has( r.cid ) ) return;
            if( was.indexOf( r.who ) !== -1 ) { r.who = who; outPut( r ); }
            if( r.who === who ) outbox.set( r.cid, r );
        } );
        if( S.v >= 0 ) C.checkOutbox();    // the list is in: some waiting for a chat that is gone?
        if( ! outbox.size ) return;
        C.renderList();
        if( S.open ) C.showUnsent( S.open );
        C.flushOutbox();
    };

    // Waiting messages of a chat that is gone - deleted, or I am no longer
    // in it (a world that has loaded - v >= 0 - no longer lists it): they
    // can never go, but they are never thrown away for that - they stay
    // here (sign-out counts them) and a toast says so, once per page. A
    // world that has not loaded (a first try that failed) says nothing.
    // Run once a list has come in (list.js afterLoad).
    var toldGone = false;
    C.checkOutbox = function ()
    {
        if( toldGone ) return;
        var worlds = {};
        [ S ].concat( Object.keys( S.vias ).map( function ( u ) { return S.vias[ u ]; } ) ).forEach( function ( w )
        {
            if( w.v >= 0 && w.api ) worlds[ w.api ] = w.list || [];
        } );
        var n = 0;
        outbox.forEach( function ( r )
        {
            var list = worlds[ r.api ];
            if( list && ! list.some( function ( c ) { return c.id === r.conv; } ) ) n++;
        } );
        if( ! n ) return;
        toldGone = true;
        Ayni.toast( "warn", C.TF( "chat.waitingGone", { n: n } ) );
    };

    // Every chat's waiting messages on their way again (conv: that chat's only).
    C.flushOutbox = function ( conv )
    {
        var keys = {};
        outbox.forEach( function ( r ) { if( ! r.dead && ( ! conv || r.conv === conv ) ) keys[ r.api + "|" + r.conv ] = true; } );
        return Promise.all( Object.keys( keys ).map( function ( k ) { return flow( k, false ); } ) );
    };

    // One chat's, in the order written. loud: a send just made (or a tap on
    // "try again") - its failure is told; the quiet ones (a reconnect, a
    // load) only change the marks.
    function flow( key, loud )
    {
        var f = flows[ key ];
        if( f ) { f.again = true; f.loud = f.loud || !! loud; return f.done; }
        f = flows[ key ] = { again: true, loud: !! loud };
        f.done = ( async function ()
        {
            try
            {
                while( f.again )
                {
                    f.again = false;
                    var list = waitingIn( key );
                    for( var i = 0; i < list.length; i++ )
                    {
                        if( ! outbox.has( list[ i ].cid ) ) continue;            // deleted meanwhile
                        if( await sendOne( list[ i ], f ) ) continue;
                        list.slice( i + 1 ).forEach( function ( r ) { mark( r, "failed" ); } );   // behind it: they wait too
                        break;
                    }
                }
                if( waitingIn( key ).length ) retryLater();
                else if( ! Array.from( outbox.values() ).some( function ( r ) { return ! r.dead; } ) ) retryMs = 0;   // all sent: soon again next time
            }
            finally { delete flows[ key ]; }
        } )();
        return f.done;
    }

    // A try that failed while the network is up (the server restarting, a
    // dropped connection right after "online") left them waiting: "online"
    // will not come again, so they go again by themselves - soon, then less
    // and less often - until sent. The other triggers stay as they were.
    var retryTimer = null;
    var retryMs    = 0;
    var RETRY_MIN  = 5000, RETRY_MAX = 5 * 60 * 1000;

    function retryLater()
    {
        if( retryTimer || ! navigator.onLine ) return;      // offline: "online" sends them
        retryMs = retryMs ? Math.min( retryMs * 2, RETRY_MAX ) : RETRY_MIN;
        retryTimer = setTimeout( function ()
        {
            retryTimer = null;
            if( navigator.onLine ) C.flushOutbox();
        }, retryMs );
    }

    function waitingIn( key )
    {
        return Array.from( outbox.values() ).filter( function ( r ) { return ! r.dead && r.api + "|" + r.conv === key; } )
                    .sort( function ( a, b ) { return a.at - b.at; } );
    }

    // True: sent - or refused for good (the next may go).
    async function sendOne( r, f )
    {
        mark( r, "pending" );
        try
        {
            var m = await C.api( "POST", "conv/" + r.conv + "/messages", r.body, { base: r.api } );
            outbox.delete( r.cid );
            outDel( r.cid );
            var t = tempOf( r );
            if( t ) C.settleTemp( t, m );
            else if( openHere( r ) ) C.loadSince();
            C.renderList();
            return true;
        }
        catch( e )
        {
            var st = e && e.status;
            if( st >= 400 && st < 500 && st !== 401 && st !== 408 && st !== 429 ) { r.dead = true; outPut( r ); }
            mark( r, "failed" );
            if( f.loud ) { f.loud = false; C.fail( e ); }
            return r.dead;
        }
    }

    function openHere( r ) { return S.open === r.conv && C.W( S.open ).api === r.api; }

    // Its bubble in the open chat, if it is that one's.
    function tempOf( r )
    {
        if( ! openHere( r ) ) return null;
        var found = null;
        S.msgs.forEach( function ( m, id ) { if( id < 0 && m.cid === r.cid ) found = m; } );
        return found;
    }

    function mark( r, state )
    {
        var was = r.state;
        r.state = state;
        var t = tempOf( r );
        if( t && ( t.pending !== ( state === "pending" ) || t.failed !== ( state === "failed" ) ) )
        {
            t.pending = state === "pending";
            t.failed  = state === "failed";
            C.redraw( t.id );
        }
        if( was !== state ) C.renderList();
    }

    function unsentTemp( r, extra )
    {
        var look = extra || r.extra || {};
        // a photo from the owner's files ("ref"): its picture, from there
        if( r.body.ref && ! look.localUrl ) look = Object.assign( {}, look, { localUrl: "/api/files?file=" + encodeURIComponent( r.body.ref ) } );
        var t = C.addTemp( Object.assign( {}, r.body, look, { cid: r.cid, at: r.at } ) );
        if( r.state === "failed" || r.dead ) { t.pending = false; t.failed = true; C.redraw( t.id ); }
        return t;
    }

    // The open chat's waiting messages, as bubbles (conv.js openConv).
    C.showUnsent = function ( conv )
    {
        Array.from( outbox.values() ).filter( function ( r ) { return openHere( r ) && r.conv === conv && ! tempOf( r ); } )
             .sort( function ( a, b ) { return a.at - b.at; } )
             .forEach( function ( r ) { unsentTemp( r, null ); } );
    };

    // A chat's newest waiting message, for its row in the list (list.js),
    // and whether one of them failed.
    C.unsentOf = function ( c )
    {
        var api = C.W( c ).api, last = null, failed = false;
        outbox.forEach( function ( r )
        {
            if( r.conv !== c.id || r.api !== api ) return;
            if( ! last || r.at > last.at ) last = r;
            if( r.dead || r.state === "failed" ) failed = true;
        } );
        return last ? { r: last, failed: failed } : null;
    };

    C.isUnsent = function ( m ) { return !! m && m.id < 0 && outbox.has( m.cid ); };

    // Delete one still here (its menu), with "Undo".
    C.dropUnsent = function ( m )
    {
        var r = outbox.get( m.cid );
        C.dropTemp( m );
        if( ! r ) return;               // a failed upload's bubble (media.js): just that
        outbox.delete( r.cid );
        C.renderList();
        Ayni.toast( "ok", T( "chat.deletedToast" ), { undo: function ()
        {
            outbox.set( r.cid, r );
            if( S.open === r.conv ) C.showUnsent( r.conv );
            C.renderList();
        }, final: function () { outDel( r.cid ); } } );
    };

    // A page that started offline knows its owner only from the cookie, or
    // not at all (core.js C.whoami): asked again now, and what other pages
    // left waiting for that account is loaded. What this page kept under
    // another name than the server's stays on the device, for that account's
    // own page: it never goes up as this one.
    window.addEventListener( "online", async function ()
    {
        if( S.mode === "owner" && ( ! C.scope() || C.whoGuessed() ) )
        {
            var was = C.scope();
            await C.whoami();
            if( was && C.scope() !== was )
            {
                outbox.forEach( function ( r, cid ) { if( r.who === was ) outbox.delete( cid ); } );
                C.renderList();
            }
            await C.loadOutbox();
        }
        C.flushOutbox();
    } );

    // ---------------------------------------------------------------------
    // the emoji and clip panels
    // ---------------------------------------------------------------------

    function closePanel()
    {
        if( panel ) panel.remove();
        panel = null;
    }

    function togglePanel( which )
    {
        var was = panel && panel.dataset.which;
        closePanel();
        if( was === which ) return;
        showPanel( which === "emoji" ? emojiPanel( function ( e ) { insert( e ); } ) : attachPanel(), which );
    }

    function showPanel( el, which )
    {
        panel = el;
        panel.dataset.which = which;
        composer.appendChild( panel );
    }

    function insert( text )
    {
        var a = ta.selectionStart, b = ta.selectionEnd;
        ta.value = ta.value.slice( 0, a ) + text + ta.value.slice( b );
        ta.selectionStart = ta.selectionEnd = a + text.length;
        grow();
        C.keepDraft();
        ta.focus();
    }

    var emojiPanel = Ayni.emojiPanel;

    // The clip's panel, grouped by what is sent: Photo and Document open a
    // second panel with its two ways (camera or gallery, record or file,
    // this device or Nayive). Recording is not built yet: it says so.
    function tiles( list )
    {
        return Ayni.attachPanel( list.filter( Boolean ).map( function ( a )
        {
            return { icon: C.ic( a[ 0 ] ), label: T( a[ 1 ] ), color: a[ 2 ], act: a[ 3 ] };
        } ), closePanel );
    }

    function subPanel( list ) { showPanel( tiles( list ), "attach" ); }
    function notYet() { C.toast( "info", "chat.notYet" ); }

    function attachPanel()
    {
        return tiles( [
            [ "image", "chat.photo", 6, function ()
            {
                subPanel( [
                    [ "camera", "chat.camera", 3, function () { C.pickFiles( "camera" ); } ],
                    [ "image", "chat.gallery", 6, function () { C.pickFiles( "gallery" ); } ]
                ] );
            } ],
            [ "video", "chat.video", 7, function ()
            {
                subPanel( [
                    [ "video", "chat.record", 3, notYet ],
                    [ "image", "chat.choose", 7, function () { C.pickFiles( "video" ); } ]
                ] );
            } ],
            [ "music", "chat.audio", 4, function ()
            {
                subPanel( [
                    [ "mic", "chat.record", 3, notYet ],
                    [ "music", "chat.choose", 4, function () { C.pickFiles( "audio" ); } ]
                ] );
            } ],
            [ "file", "chat.document", 1, function ()
            {
                if( ! C.canUseNayive() ) { C.pickFiles( "file" ); return; }
                subPanel( [
                    [ "file", "chat.localDoc", 1, function () { C.pickFiles( "file" ); } ],
                    [ "nayive", "chat.nayiveDoc", 0, function () { C.pickFromNayive(); } ]
                ] );
            } ],
            [ "pin-map", "chat.location", 5, function () { C.openLocationPicker(); } ],
            [ "user", "chat.contact", 8, function () { C.openCardSheet(); } ],
            [ "poll", "chat.poll", 2, function () { C.openPollSheet(); } ]
        ] );
    }

    // ---------------------------------------------------------------------
    // a bubble's gestures: hold (or right-click, or its caret) = the menu,
    // swipe right = reply
    // ---------------------------------------------------------------------

    C.wireBubble = function ( el, m )
    {
        var caret = h( "button", { class: "caret", attrs: { type: "button", "data-tip": T( "chat.menu" ), "aria-label": T( "chat.menu" ) },
                                   on: { click: function ( e ) { e.stopPropagation(); C.openCtx( m ); } } } );
        caret.appendChild( C.ic( "chev-down" ) );
        el.appendChild( caret );

        var timer = null, x0 = 0, y0 = 0, dx = 0, held = false, swiping = false;
        el.addEventListener( "contextmenu", function ( e )
        {
            if( e.target.closest( "a" ) ) return;
            e.preventDefault();
            if( ! held ) C.openCtx( m, e.pointerType !== "touch" && e.button === 2 ? e : null );
        } );
        el.addEventListener( "pointerdown", function ( e )
        {
            if( e.pointerType === "mouse" ) return;
            x0 = e.clientX; y0 = e.clientY; dx = 0; held = false; swiping = false;
            timer = setTimeout( function ()
            {
                held = true; timer = null;
                var sel = window.getSelection && window.getSelection();   // what the press selected, if anything
                if( sel ) sel.removeAllRanges();
                C.openCtx( m );
            }, Ayni.holdMs || 400 );   // Ayni's long tap, as every hold
        } );
        el.addEventListener( "pointermove", function ( e )
        {
            if( e.pointerType === "mouse" || ( ! timer && ! swiping ) ) return;
            var mx = e.clientX - x0, my = e.clientY - y0;
            if( Math.abs( mx ) > 10 || Math.abs( my ) > 10 ) { clearTimeout( timer ); timer = null; }
            if( mx > 12 && Math.abs( my ) < 30 ) swiping = true;
            if( swiping ) { dx = Math.max( 0, Math.min( mx, 90 ) ); el.style.transform = "translateX(" + dx + "px)"; }
        } );
        function up()
        {
            clearTimeout( timer ); timer = null;
            if( swiping ) { el.style.transform = ""; if( dx > 60 ) C.replyTo( m ); }
            swiping = false;
            setTimeout( function () { held = false; }, 400 );
        }
        el.addEventListener( "pointerup", up );
        el.addEventListener( "pointercancel", up );
        el.addEventListener( "dblclick", function ( e ) { if( ! e.target.closest( "a, img, .quote" ) && matchMedia( "(pointer: fine)" ).matches ) C.replyTo( m ); } );
    };

    // A bubble not on the server yet (THE OUTBOX, or a failed upload): a tap
    // on a failed one tries again; held (or right-clicked) - its menu: try
    // again, copy, delete. One still going up (its percent) has neither.
    C.wireUnsent = function ( el, m )
    {
        var timer = null, held = false;
        function menu() { return C.isUnsent( m ) || m.failed; }
        el.addEventListener( "click", function ()
        {
            if( held ) { held = false; return; }      // the end of a hold
            if( m.failed ) C.retry( m );
        } );
        el.addEventListener( "contextmenu", function ( e ) { e.preventDefault(); if( menu() ) C.openCtx( m, e.pointerType !== "touch" && e.button === 2 ? e : null ); } );
        el.addEventListener( "pointerdown", function ( e )
        {
            held = false;
            if( e.pointerType === "mouse" || ! menu() ) return;
            timer = setTimeout( function () { timer = null; held = true; C.openCtx( m ); }, Ayni.holdMs || 400 );
        } );
        function stop() { clearTimeout( timer ); timer = null; }
        el.addEventListener( "pointerup", stop );
        el.addEventListener( "pointercancel", stop );
        el.addEventListener( "pointerleave", stop );
    };

    // ---------------------------------------------------------------------
    // the menu of one message
    // ---------------------------------------------------------------------

    // at: a mouse right-click (its clientX/Y) - the menu opens at the
    // pointer, as on any desktop; held down (or the caret) it opens on the
    // bubble's side, as on a phone.
    C.openCtx = function ( m, at )
    {
        if( document.querySelector( ".ctx" ) ) return;
        var conv0 = S.open;        // another chat opened under it (a notification): its buttons only close it
        var mine = m.from === C.me();
        var unsent = m.id < 0;     // still on this device (THE OUTBOX, a failed upload): no reactions, its own three
        var layer = h( "div", { class: "ctx " + ( at ? "at" : mine ? "out" : "in" ) } );
        var box = h( "div", { class: "ctx-box" } );
        layer.appendChild( box );

        function close() { layer.remove(); document.removeEventListener( "keydown", esc, true ); }
        function done()  { C.popNav( "ctx" ); close(); }
        function esc( e ) { if( e.key === "Escape" ) { e.preventDefault(); done(); } }
        // Its top-left corner at the pointer, kept inside the window.
        function place()
        {
            if( ! at ) return;
            var w = box.offsetWidth, ht = box.offsetHeight;
            box.style.left = Math.max( 8, Math.min( at.clientX, innerWidth  - w - 8 ) ) + "px";
            box.style.top  = Math.max( 8, Math.min( at.clientY, innerHeight - ht - 8 ) ) + "px";
        }

        var reacts = h( "div", { class: "reacts" } );
        var mineReact = ( m.reacts || {} )[ C.me() ];
        QUICK.forEach( function ( e )
        {
            reacts.appendChild( h( "button", { class: e === mineReact ? "on" : "", attrs: { type: "button" }, text: e,
                                               on: { click: function () { done(); if( S.open === conv0 ) C.react( m, e === mineReact ? "" : e ); } } } ) );
        } );
        var moreB = h( "button", { class: "more", attrs: { type: "button", "data-tip": T( "chat.moreEmoji" ) },
                                   on: { click: function ( ev )
                                   {
                                       ev.stopPropagation();
                                       reacts.replaceWith( emojiPanel( function ( e ) { done(); if( S.open === conv0 ) C.react( m, e ); } ) );
                                       place();
                                   } } } );
        moreB.appendChild( C.ic( "plus" ) );
        reacts.appendChild( moreB );
        if( ! unsent ) box.appendChild( reacts );

        var copy = C.bubble( m, null );
        copy.querySelectorAll( ".caret" ).forEach( function ( x ) { x.remove(); } );
        box.appendChild( copy );

        var menu = h( "div", { class: "top-menu" } );
        // opensLayer: fn opens a screen with its own "back" step, so it waits
        // until the menu's step is gone (or that step would close it).
        function item( icon, key, fn, danger, opensLayer )
        {
            menu.appendChild( h( "button", { class: "menu-item" + ( danger ? " danger" : "" ), attrs: { type: "button" },
                                             on: { click: function ()
                                             {
                                                 if( S.open !== conv0 ) { done(); return; }
                                                 if( opensLayer ) { C.popNav( "ctx", fn ); close(); } else { done(); fn(); }
                                             } } }, C.ic( icon ), T( key ) ) );
        }
        if( unsent )
        {
            if( m.failed ) item( "refresh", "chat.retry", function () { C.retry( m ); } );
            if( m.text || ( m.card && m.card.name ) )
                item( "copy", "chat.copy", function () { C.copyText( C.cutOrig( m.text ) || m.card.name ); } );
            menu.appendChild( h( "div", { class: "menu-sep" } ) );
            item( "trash", "chat.delete", function () { C.dropUnsent( m ); }, true );
        }
        else
        {
            item( "reply", "chat.reply", function () { C.replyTo( m ); } );
            if( m.kind !== "call" ) item( "forward", "chat.forward", function () { C.openForward( m ); } );   // the server forwards no call
            if( m.text || ( m.card && m.card.name ) )
                item( "copy", "chat.copy", function () { C.copyText( C.cutOrig( m.text ) || m.card.name ); } );
            if( mine && ( m.kind === "text" || m.kind === "file" ) )
                item( "edit", "chat.edit", function () { C.editMsg( m ); } );
            // A photo has two: its caption, and (the owner) the picture itself.
            if( m.kind === "photo" && mine ) item( "edit", "chat.editMsg", function () { C.editMsg( m ); } );
            if( m.kind === "photo" && m.id > 0 && C.canEditPhotos() ) item( "image", "chat.editPhoto", function () { C.editPhoto( m ); } );
            // Kept in the owner's files: the folder it is in, in Drive.
            if( m.kind === "photo" && m.kept && C.canEditPhotos() ) item( "folder", "ui.showInDrive", function () { C.showInDrive( m ); } );
            // Where it was taken: the server reads it from the photo's GPS.
            if( m.kind === "photo" && m.file && m.file.pos ) item( "pin-map", "photos.seeOnMap", function () { C.openMap( m.file.pos ); }, false, true );
            if( mine ) item( "info", "chat.info", function () { C.msgInfo( m ); } );
            if( mine )
            {
                menu.appendChild( h( "div", { class: "menu-sep" } ) );
                item( "trash", "chat.delete", function () { C.deleteMsg( m ); }, true );
            }
        }
        box.appendChild( menu );

        layer.addEventListener( "click", function ( e ) { if( e.target === layer ) done(); } );
        document.addEventListener( "keydown", esc, true );
        document.body.appendChild( layer );
        place();
        C.pushNav( "ctx", close );
        if( navigator.vibrate ) try { navigator.vibrate( 15 ); } catch( _ ) {}
    };

    C.react = async function ( m, emoji )
    {
        var conv = S.open;
        try
        {
            var out = await C.api( "POST", "conv/" + conv + "/messages/" + m.id + "/react", { emoji: emoji } );
            if( S.open === conv ) { S.msgs.set( out.id, out ); C.redraw( out.id ); }   // ids are per chat
        }
        catch( e ) { C.fail( e ); }
    };

    // Delete for everyone - with "Undo", never a second question. The bubble
    // hides now (by state: a redraw keeps it hidden, conv.js bubble) and the
    // server is told when the Undo is gone (Ayni.toast's `final`: 6 s, a
    // newer Undo, leaving the chat, the page closing).
    var hiding  = new Set();      // "conv:id" of the messages on their way out
    var msgUndo = null;           // the delete whose Undo is on show

    C.msgHidden = function ( id ) { return hiding.has( S.open + ":" + id ); };

    function unhideMsg( conv, id )
    {
        hiding.delete( conv + ":" + id );
        var el = S.open === conv ? S.els.get( id ) : null;
        if( el ) el.hidden = false;
    }

    C.deleteMsg = function ( m )
    {
        var conv = S.open;
        var mine = msgUndo = { id: m.id };
        hiding.add( conv + ":" + m.id );
        var el = S.els.get( m.id );
        if( el ) el.hidden = true;
        Ayni.toast( "ok", T( "chat.deletedToast" ), { undo: function ()
        {
            if( msgUndo === mine ) msgUndo = null;
            unhideMsg( conv, m.id );
        }, final: function ()
        {
            if( msgUndo === mine ) msgUndo = null;
            C.api( "DELETE", "conv/" + conv + "/messages/" + m.id ).then( function ( out )
            {
                hiding.delete( conv + ":" + m.id );
                if( S.open === conv ) C.dropMsg( out );
            }, function ( e ) { unhideMsg( conv, m.id ); C.fail( e ); } );
        } } );
    };

    // Leaving the chat makes a message's delete final now (only that Undo:
    // another one on show - a chat's, the auto-delete - keeps its time).
    C.flushDeletes = function ()
    {
        if( msgUndo ) Ayni.settleUndo();
    };

    // ---------------------------------------------------------------------
    // sheets: who reacted, who read it, forward to
    // ---------------------------------------------------------------------

    // A sheet with a title and a body; closes on its × or Escape (and then
    // calls onClose, when given). Escape closes the innermost dialog only: a
    // sheet opened from it goes first. A lone × sits in the title row.
    C.sheet = function ( title, body, actions, onClose, cls )
    {
        var close = Ayni.dialogButton( "close", T( "ui.close" ) );
        var d = Ayni.dialog( { cls: cls, title: title } );
        d.body.appendChild( body );
        d.place( actions ? [ close, actions ] : [ close ] );
        var me = { conv: S.open, close: done };
        function done()
        {
            sheets.delete( me );
            if( d.close() && onClose ) onClose();
        }
        close.addEventListener( "click", done );
        d.dialog.addEventListener( "close", done );
        sheets.add( me );
        d.show();
        NayiveUI.applySheetButtons( d.dialog );
        return { el: d.dialog, close: done };
    };

    // Another chat opening under a sheet (a notification tapped while it is
    // on screen): the sheet goes. Its buttons read the open chat when pressed
    // - a Send or a Forward would reach the wrong chat (conv.js openConv).
    var sheets = new Set();
    C.closeSheets = function ( conv )
    {
        Array.from( sheets ).forEach( function ( s ) { if( s.conv && s.conv !== conv ) s.close(); } );   // opened with no chat: not one's
    };
    // A sheet made elsewhere (the photo step, AyniPhoto.review) goes the
    // same way: close() closes it; call the returned function once it is closed.
    C.trackSheet = function ( close )
    {
        var me = { conv: S.open, close: close };
        sheets.add( me );
        return function () { sheets.delete( me ); };
    };

    C.showReactions = function ( m )
    {
        var list = h( "ul", { class: "who-list" } );
        var sh;
        Object.keys( m.reacts || {} ).forEach( function ( p )
        {
            var li = h( "li", {}, C.avatar( p, C.nameOf( p ), "sm" ), h( "span", { text: C.nameOf( p ) } ),
                        h( "span", { class: "em", text: m.reacts[ p ] } ) );
            if( p === C.me() )
            {
                li.appendChild( h( "button", { class: "btn text bordered", attrs: { type: "button" }, text: T( "chat.remove" ),
                                               on: { click: function () { sh.close(); C.react( m, "" ); } } } ) );
            }
            list.appendChild( li );
        } );
        sh = C.sheet( T( "chat.reactions" ), list );
    };

    C.msgInfo = function ( m )
    {
        var body = h( "div" );
        var me = C.me();
        var others = C.membersOf( S.open ).filter( function ( p ) { return p !== me; } );
        var read = others.filter( function ( p ) { return ( S.read[ p ] || 0 ) >= m.id; } );
        var not  = others.filter( function ( p ) { return ( S.read[ p ] || 0 ) < m.id; } );
        [ [ "chat.readBy", read ], [ "chat.notRead", not ] ].forEach( function ( part )
        {
            if( ! part[ 1 ].length ) return;
            body.appendChild( h( "div", { class: "section-label", text: T( part[ 0 ] ) } ) );
            var ul = h( "ul", { class: "who-list" } );
            part[ 1 ].forEach( function ( p ) { ul.appendChild( h( "li", {}, C.avatar( p, C.nameOf( p ), "sm" ), h( "span", { text: C.nameOf( p ) } ) ) ); } );
            body.appendChild( ul );
        } );
        body.appendChild( h( "p", { class: "hint", style: "margin-top:12px", text: C.TF( "chat.sentAt", { day: C.dayLabel( m.at ), time: C.time( m.at ) } ) } ) );
        C.sheet( T( "chat.msgInfo" ), body );
    };

    C.openForward = function ( m )
    {
        var rows = h( "div", { class: "rows", style: "max-height:60vh;padding-bottom:0" } );
        var sh;
        // To every chat, whichever home it lives in, and to every Nayive user
        // (2026-12-14, his ask). A chat in another home gets "fwdHome": the
        // home of the original, so the server copies it from there.
        var from = S.open, world = C.W( from ), fromVia = ( C.convOf( from ) || {} ).via || "";
        async function fwdTo( conv, name )
        {
            var body = { fwdConv: from, fwdId: m.id };
            if( C.W( conv ) !== world )
            {
                body.fwdHome = fromVia || await C.whoami();
                if( ! body.fwdHome ) return;
            }
            var out = await C.sendMsg( body, conv );
            if( out ) Ayni.toast( "ok", C.TF( "chat.forwardedTo", { name: name } ) );
        }
        function row( av, name, go )
        {
            rows.appendChild( h( "button", { class: "row", attrs: { type: "button" },
                on: { click: function () { sh.close(); go(); } } },
                av, h( "div", { class: "body" }, h( "span", { class: "name", text: name } ) ) ) );
        }
        C.sortedConvs().forEach( function ( c )
        {
            row( C.avatar( c.id, c.name ), c.name, function () { fwdTo( c.id, c.name ); } );
        } );
        // The users with no chat with me yet: a tap starts it (in my home), as
        // "New chat" does, and forwards there.
        if( S.mode === "owner" ) ( S.users || [] ).filter( function ( u ) { return ! C.userConv( u.user ); } )
            .sort( function ( a, b ) { return a.name.localeCompare( b.name ); } ).forEach( function ( u )
        {
            row( C.avatar( "u:" + u.user, u.name, null, null ), u.name, async function ()
            {
                try
                {
                    var r = await C.api( "POST", "contacts", { user: u.user } );
                    if( ! C.convOf( r.conv ) ) await C.loadSummary();
                    await fwdTo( r.conv, u.name );
                }
                catch( e ) { C.fail( e ); }
            } );
        } );
        sh = C.sheet( T( "chat.forwardTo" ), rows );
    };

    // ---------------------------------------------------------------------
    // searching inside the open conversation
    // ---------------------------------------------------------------------

    // Ayni's folded search field, as every app's search: the magnifier
    // opens the field in the bar, the chat's buttons stay and go into the
    // ⋮ only when the bar is too narrow (fitBar); count · up · down · × inside
    // the field. Built once: renderConvHead puts the same box back each time.
    var fold = null, box = null, toggle = null, input = null;

    C.convSearch = function ()
    {
        if( box ) return [ box, toggle ];
        input = h( "input", { class: "input", attrs: { type: "search", enterkeyhint: "search", autocomplete: "off",
                              placeholder: T( "chat.searchIn" ), "aria-label": T( "chat.searchIn" ) } } );
        box = h( "div", { class: "input-group search-field fold" }, input );
        toggle = C.btn( "search", "chat.searchIn", startSearch );
        toggle.id = "convSearchBtn";
        toggle._help = "chat.helpSearchIn";
        toggle.dataset.rank = 20;      // search never leaves the bar (fitBar)
        toggle.setAttribute( "data-search", "" );
        var t = null;
        input.addEventListener( "input", function () { clearTimeout( t ); t = setTimeout( run, 200 ); } );
        // Enter goes up, to the older hit (Shift+Enter down): ours, before the field's
        input.addEventListener( "keydown", function ( e )
        {
            if( e.key !== "Enter" || e.isComposing ) return;
            e.preventDefault();
            e.stopImmediatePropagation();
            step( e.shiftKey ? 1 : -1 );
        } );
        fold = Ayni.searchField( box, { toggle: toggle, step: step, onClose: stopSearch } );
        return [ box, toggle ];
    };

    C.startSearch = function () { if( toggle ) toggle.click(); };

    async function startSearch()
    {
        if( ! S.open || S.searching ) return;
        S.searching = { q: "", hits: [], at: -1 };
        C.pushNav( "search", endSearch );
        try { await C.loadAll(); } catch( _ ) {}
        if( S.searching && input.value.trim() ) run();
    }

    function run()
    {
        if( ! S.searching ) return;
        var q = input.value.trim();
        S.searching.q = q;
        var f = Ayni.matcher( q );
        S.searching.hits = ! f ? [] : S.order.filter( function ( id )
        {
            var m = S.msgs.get( id );
            return m && ! m.deleted && ! C.msgHidden( id ) && f( m.text || ( m.file && m.file.name ) || "" );
        } );
        S.searching.at = S.searching.hits.length;
        C.renderAll();
        step( -1 );
    }

    function step( d )
    {
        var s = S.searching;
        if( ! s || ! s.hits.length ) { fold.count( s && s.q ? "0" : "" ); fold.canStep( false ); return; }
        s.at = Math.max( 0, Math.min( s.hits.length - 1, s.at + d ) );
        fold.count( ( s.at + 1 ) + "/" + s.hits.length );
        fold.canStep( true );
        S.els.forEach( function ( el ) { el.classList.remove( "hit" ); } );
        var el = S.els.get( s.hits[ s.at ] );
        if( el ) { el.classList.add( "hit" ); el.scrollIntoView( { block: "center" } ); }
    }

    // The field's × or Escape (on an empty field).
    function stopSearch() { C.popNav( "search" ); endSearch(); }

    // "back", or another chat opened (conv.js): the field folds away quietly.
    function endSearch()
    {
        if( fold && fold.isOpen() ) fold.close( true );
        if( fold ) fold.canStep( false );
        if( ! S.searching ) return;
        S.searching = null;
        C.renderConvHead();
        C.renderAll();
        C.toBottom( false );
    }
    C.endSearch = endSearch;
} )();
