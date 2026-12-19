/* tasks.js - the Assistant's scheduled tasks dialog (docs/assistant-tasks-plan.md).
 *
 * The title row's clock button opens it: the tasks, each with its on/off
 * switch, when it runs and ▶ Run now; a tap opens the task's form; (+) makes a
 * new one (at most `max`). Close-only, as every settings dialog: a form is
 * saved when it is left (Back or ×). Delete acts at once.
 *
 * The server keeps them (GET/POST /api/assistant/tasks, DELETE tasks/<id>,
 * server/go/assistant_tasks.go) and runs them by itself; this page never
 * writes a file. With no tasks file yet, "My day" shows as a suggestion,
 * off and unsaved, until it is changed.
 *
 * AssistantTasks.load()        reads the tasks (names for the conversation)
 * AssistantTasks.name( id )    a task's name, '' when unknown
 * AssistantTasks.open( opts )  the dialog; opts.run( task ) runs one now
 */

( function()
{
'use strict';

    const T  = function( k ) { return Ayni.t( k ); };
    const TF = function( k, o ) { return Ayni.tf( k, o ); };
    const API = ( window.AyniNames || {} ).api || '/api/';
    const h = function( tag, o, kids ) { return Ayni.h( tag, o, kids ); };

    let tasks  = [];
    let none   = false;
    let max    = 5;
    let groups = [ 'trips', 'mail', 'files', 'photos' ];

    async function call( method, url, body )
    {
        const opts = { method: method, cache: 'no-store', credentials: 'same-origin' };
        if( body ) { opts.headers = { 'Content-Type': 'application/json' }; opts.body = JSON.stringify( body ); }
        const r = await fetch( API + url, opts );
        return { ok: r.ok, status: r.status, body: await r.json().catch( function() { return {}; } ) };
    }

    async function load()
    {
        const res = await call( 'GET', 'assistant/tasks' );
        if( ! res.ok ) return false;
        tasks  = res.body.tasks || [];
        none   = !! res.body.none;
        max    = res.body.max || max;
        groups = res.body.groups || groups;
        return true;
    }

    function name( id )
    {
        const t = tasks.find( function( x ) { return x.id === id; } );
        return t ? t.name : '';
    }

    // "My day", as the button did it: off, unsaved, every day at 08:00
    function suggestion()
    {
        return { id: '', name: T( 'assistant.myDay' ), text: T( 'assistant.myDayText' ), groups: [ 'trips', 'mail' ],
                 on: false, time: '08:00', days: [ 1, 2, 3, 4, 5, 6, 7 ], date: '' };
    }

    function fresh()
    {
        return { id: '', name: '', text: '', groups: groups.slice(), on: true, time: '08:00', days: [ 1, 2, 3, 4, 5, 6, 7 ], date: '' };
    }

    // Day n (1 = Monday) in the page's language, short or narrow.
    function dayName( n, style )
    {
        return new Date( 2024, 0, n ).toLocaleDateString( Ayni.i18n.lang(), { weekday: style } );   // 2024-01-01 was a Monday
    }

    // "08:00 · Every day", "08:00 · Mon, Wed", "08:00 · 24 Dec"
    function when( t )
    {
        let days;
        if( t.date ) days = new Date( t.date + 'T12:00' ).toLocaleDateString( Ayni.i18n.lang(), { day: 'numeric', month: 'short' } );
        else if( t.days.length === 7 ) days = T( 'assistant.taskEveryDay' );
        else days = t.days.map( function( n ) { return dayName( n, 'short' ); } ).join( ', ' );
        return t.time + ' · ' + days;
    }

    // Saves t; the saved task, or null (a toast said why).
    async function save( t )
    {
        try
        {
            const res = await call( 'POST', 'assistant/tasks', { task: t } );
            if( res.ok )
            {
                const got = res.body.task;
                const i = tasks.findIndex( function( x ) { return x.id === got.id; } );
                if( i < 0 ) tasks.push( got ); else tasks[ i ] = got;
                none = false;
                return got;
            }
            Ayni.toast( 'err', res.status === 409 ? TF( 'assistant.taskMax', { n: max } ) : T( 'ayni.saveFailed' ) );
        }
        catch( e ) { Ayni.toast( 'err', T( 'ayni.saveFailed' ) ); }
        return null;
    }

    async function open( opts )
    {
        let ok = false;
        try { ok = await load(); } catch( e ) {}
        if( ! ok ) { Ayni.toast( 'err', T( 'ayni.loadFailed' ) ); return; }

        const dl = Ayni.dialog( { title: T( 'assistant.tasks' ) } );
        dl.body.classList.add( 'as-tasks' );
        const x = Ayni.dialogButton( 'close', T( 'ayni.close' ) );
        x.addEventListener( 'click', function() { dl.close(); } );
        dl.place( [ x ] );
        let leave = null;   // the open form's "save me", run when it is left
        dl.dialog.addEventListener( 'close', function() { if( leave ) leave(); } );

        //--------------------------------------------------------------------//
        // THE LIST

        const list = function()
        {
            leave = null;
            dl.header.querySelector( '.as-task-back' )?.remove();
            dl.body.textContent = '';
            dl.body.append( h( 'p', { class: 'hint', text: T( 'assistant.taskHint' ) } ) );
            const shown = none && ! tasks.length ? [ suggestion() ] : tasks;
            shown.forEach( function( t )
            {
                const box = h( 'input', { attrs: { type: 'checkbox', role: 'switch', 'aria-label': T( 'assistant.taskOn' ) } } );
                box.checked = !! t.on;
                box.addEventListener( 'change', async function()
                {
                    const got = await save( Object.assign( {}, t, { on: box.checked } ) );
                    if( got ) Object.assign( t, got ); else box.checked = !! t.on;
                } );
                const run = h( 'button', { class: 'btn', html: Ayni.icon( 'play' ),
                                           attrs: { type: 'button', 'data-tip': T( 'assistant.taskRun' ), 'aria-label': T( 'assistant.taskRun' ) } } );
                run.addEventListener( 'click', function() { dl.close(); opts.run( t ); } );
                const main = h( 'button', { class: 'btn text as-task-main', attrs: { type: 'button' } }, [
                    h( 'span', { class: 'as-task-name', text: t.name } ), h( 'span', { class: 'as-task-when', text: when( t ) } ) ] );
                main.addEventListener( 'click', function() { form( t ); } );
                dl.body.append( h( 'div', { class: 'as-task' }, [ h( 'label', { class: 'switch sm' }, [ box ] ), main, run ] ) );
            } );
            const add = h( 'button', { class: 'btn text bordered sm as-task-add', attrs: { type: 'button' } },
                           [ h( 'span', { html: Ayni.icon( 'plus' ) } ), document.createTextNode( ' ' + T( 'assistant.taskNew' ) ) ] );
            if( tasks.length >= max ) { add.disabled = true; add.setAttribute( 'data-tip', TF( 'assistant.taskMax', { n: max } ) ); }
            add.addEventListener( 'click', function() { form( fresh() ); } );
            dl.body.append( add );
        };

        //--------------------------------------------------------------------//
        // ONE TASK

        const form = function( t )
        {
            dl.body.textContent = '';
            const was = JSON.stringify( t );
            const field = function( id, label, control ) { return h( 'div', { class: 'field' }, [ h( 'label', { attrs: { for: id }, text: label } ), control ] ); };

            const nameIn = h( 'input', { class: 'input', attrs: { id: 'asTaskName', maxlength: '60' } } );
            nameIn.value = t.name;
            const textIn = h( 'textarea', { class: 'input', attrs: { id: 'asTaskText', rows: '4', maxlength: '4000' } } );
            textIn.value = t.text;
            const timeIn = h( 'input', { class: 'input', attrs: { id: 'asTaskTime', type: 'time', required: '',
                                         'aria-label': T( 'assistant.taskTime' ), 'data-tip': T( 'assistant.taskTime' ) } } );
            timeIn.value = t.time;
            const dateIn = h( 'input', { class: 'input', attrs: { id: 'asTaskDate', type: 'date' } } );
            dateIn.value = t.date || new Date().toLocaleDateString( 'sv' );   // sv = YYYY-MM-DD

            // Days of the week, or once on a date
            let once = !! t.date;
            let days = t.days.length ? t.days.slice() : [ 1, 2, 3, 4, 5, 6, 7 ];
            const chips = h( 'div', { class: 'as-task-days', attrs: { role: 'group', 'aria-label': T( 'assistant.taskDays' ) } } );
            for( let n = 1; n <= 7; n++ )
            {
                const b = h( 'button', { class: 'btn text sm', attrs: { type: 'button', 'aria-pressed': String( days.includes( n ) ),
                                         'aria-label': dayName( n, 'long' ) }, text: dayName( n, 'narrow' ) } );
                b.addEventListener( 'click', function()
                {
                    const on = days.includes( n );
                    if( on && days.length === 1 ) return;   // at least one day
                    days = on ? days.filter( function( d ) { return d !== n; } ) : days.concat( n ).sort();
                    b.setAttribute( 'aria-pressed', String( ! on ) );
                } );
                chips.append( b );
            }
            const kindDays = h( 'button', { class: 'btn text sm', attrs: { type: 'button' }, text: T( 'assistant.taskDays' ) } );
            const kindOnce = h( 'button', { class: 'btn text sm', attrs: { type: 'button' }, text: T( 'assistant.taskOnce' ) } );
            const dateBox = h( 'div', {}, [ dateIn ] );
            const showKind = function()
            {
                kindDays.setAttribute( 'aria-pressed', String( ! once ) );
                kindOnce.setAttribute( 'aria-pressed', String( once ) );
                chips.hidden = once;
                dateBox.hidden = ! once;
            };
            kindDays.addEventListener( 'click', function() { once = false; showKind(); } );
            kindOnce.addEventListener( 'click', function() { once = true; showKind(); } );
            showKind();

            // Tools: base always (on, greyed); the others picked, all on for a new task
            const tools = h( 'div', { class: 'as-task-tools' } );
            const sw = function( box, label ) { return h( 'label', { class: 'switch sm' }, [ box, document.createTextNode( ' ' + label ) ] ); };
            const baseBox = h( 'input', { attrs: { type: 'checkbox', role: 'switch', disabled: '' } } );
            baseBox.checked = true;
            const baseRow = sw( baseBox, T( 'assistant.taskToolsBase' ) );
            baseRow.append( h( 'span', { class: 'info-tip', attrs: { role: 'button', tabindex: '0', 'data-help': T( 'assistant.taskToolsBaseInfo' ) } } ) );
            tools.append( baseRow );
            const boxes = {};
            groups.forEach( function( g )
            {
                boxes[ g ] = h( 'input', { attrs: { type: 'checkbox', role: 'switch' } } );
                boxes[ g ].checked = t.groups.includes( g );
                tools.append( sw( boxes[ g ], T( 'assistant.taskTool_' + g ) ) );
            } );

            // the standard back button, before the title
            dl.header.querySelector( '.as-task-back' )?.remove();
            const back = h( 'button', { class: 'btn as-task-back', html: Ayni.icon( 'back' ),
                                        attrs: { type: 'button', 'data-tip': T( 'assistant.tasks' ), 'aria-label': T( 'assistant.tasks' ) } } );
            dl.header.prepend( back );
            const del = h( 'button', { class: 'btn danger', html: Ayni.icon( 'trash' ),
                                       attrs: { type: 'button', 'data-tip': T( 'assistant.taskDelete' ), 'aria-label': T( 'assistant.taskDelete' ) } } );

            dl.body.append(
                field( 'asTaskName', T( 'assistant.taskName' ), h( 'div', { class: 'as-task-name-row' }, [ nameIn, del ] ) ),
                field( 'asTaskText', T( 'assistant.taskQuestion' ), textIn ),
                h( 'div', { class: 'as-task-kind', attrs: { role: 'group' } }, [ kindDays, kindOnce, timeIn ] ),
                chips, dateBox,
                h( 'h3', { text: T( 'assistant.taskTools' ) } ), tools );
            Ayni.init( dl.dialog );   // the (i) and the tips of what was just built
            ( t.id || t.text ? textIn : nameIn ).focus();

            // what the form says now, as the server wants it
            const now = function()
            {
                const text = textIn.value.trim();
                return Object.assign( {}, t, {
                    name: nameIn.value.trim() || text.slice( 0, 40 ),
                    text: text,
                    time: timeIn.value || t.time,
                    days: once ? [] : days,
                    date: once ? dateIn.value : '',
                    groups: groups.filter( function( g ) { return boxes[ g ].checked; } ) } );
            };
            // Leaving the form: saved when changed. An empty question saves nothing.
            leave = async function()
            {
                leave = null;
                const n = now();
                if( JSON.stringify( n ) === was ) return true;
                if( ! n.text ) { if( t.id ) Ayni.toast( 'warn', T( 'assistant.taskNeedQuestion' ) ); return true; }
                return !! await save( n );
            };
            back.addEventListener( 'click', async function() { if( await leave() ) list(); } );
            del.addEventListener( 'click', async function()
            {
                leave = null;
                if( ! t.id ) { list(); return; }   // never saved: nothing to delete, the form is dropped
                try
                {
                    const res = await call( 'DELETE', 'assistant/tasks/' + encodeURIComponent( t.id ) );
                    if( ! res.ok && res.status !== 404 ) { Ayni.toast( 'err', T( 'ayni.saveFailed' ) ); return; }
                    tasks = tasks.filter( function( x ) { return x.id !== t.id; } );
                }
                catch( e ) { Ayni.toast( 'err', T( 'ayni.saveFailed' ) ); return; }
                list();
            } );
        };

        list();
        dl.show();
    }

    window.AssistantTasks = { load: load, name: name, open: open };
} )();
