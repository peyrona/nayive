// run.mjs - THE data-safety suite: every test that guards a user-data write,
// move or delete path (the "sealed CRUD" code, docs: README.md here).
//
//   node tools/data-safety-test/run.mjs            everything
//   node tools/data-safety-test/run.mjs office     only the browser tests whose name holds "office"
//   node tools/data-safety-test/run.mjs --go-only  only the Go tests
//
// 1. Go: `go test -count=1 -run TestDS ./...` in server/go (every TestDS_* function).
// 2. Browser: every ds-*.mjs file beside this one, one after the other (each
//    builds its own scratch server; nothing of the real store/ is touched).
// Exits non-zero when anything fails.
// At the end it writes REPORT.txt beside this file: only what failed (the FAIL
// lines with their section, or the last lines of a test that crashed), so
// nobody has to hunt for them in the terminal. Rewritten on every run.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HERE = path.dirname( new URL( import.meta.url ).pathname );
const REPO = path.resolve( HERE, "../.." );
const GO   = process.env.GO || ( fs.existsSync( os.homedir() + "/sdk/go1.27.1/bin/go" ) ? os.homedir() + "/sdk/go1.27.1/bin/go" : "go" );
const args = process.argv.slice( 2 );
const goOnly = args.includes( "--go-only" );
const filter = args.filter( a => ! a.startsWith( "--" ) );

const REPORT = path.join( HERE, "REPORT.txt" );
const results = [];   // [ name, good, details ]

// Runs one child: its output still reaches the terminal live, and is kept
// to build the report. Resolves to { status, signal, timedOut, out }.
function run( cmd, argv, opts, ms )
{
    return new Promise( resolve =>
    {
        const p = spawn( cmd, argv, { ...opts, stdio: [ "inherit", "pipe", "pipe" ] } );
        let out = "", timedOut = false;
        const keep = ( chunk, to ) => { to.write( chunk ); out += chunk.toString(); };
        p.stdout.on( "data", c => keep( c, process.stdout ) );
        p.stderr.on( "data", c => keep( c, process.stderr ) );
        const t = ms ? setTimeout( () => { timedOut = true; p.kill( "SIGTERM" ); }, ms ) : null;
        p.on( "error", e => { out += "\n" + e.message + "\n"; } );
        p.on( "close", ( status, signal ) => { if( t ) clearTimeout( t ); resolve( { status, signal, timedOut, out } ); } );
    } );
}

const tail = ( out, n ) => out.trimEnd().split( "\n" ).slice( -n );
const how  = r => r.timedOut ? "TIMED OUT (15 min)" : r.signal ? "killed by " + r.signal : "exit code " + r.status;

// Browser test: every FAIL line under its section; the last lines when the
// test did not reach its "N passed, M failed" tally (it crashed or hung).
function browserDetails( r )
{
    const lines = [ how( r ) ];
    let sect = "";
    for( const l of r.out.split( "\n" ) )
    {
        if( /^\S/.test( l ) && ! /^\d+ passed, \d+ failed$/.test( l ) ) sect = l;
        if( l.startsWith( "  FAIL " ) ) lines.push( ( sect ? "[" + sect + "] " : "" ) + l.trim() );
    }
    const tally = r.out.match( /^\d+ passed, \d+ failed$/m );
    if( tally ) lines.push( tally[ 0 ] );
    if( ! tally || lines.length === 2 ) lines.push( "--- last 40 lines:", ...tail( r.out, 40 ) );
    return lines;
}

// Go: every "--- FAIL" block (the test's own log lines come right after it),
// plus panics and build errors; the last lines when none of those is found.
function goDetails( r )
{
    const lines = [ how( r ) ], all = r.out.split( "\n" );
    for( let i = 0; i < all.length; i++ )
    {
        const l = all[ i ];
        if( /^\s*--- FAIL/.test( l ) )
        {
            lines.push( l );
            while( i + 1 < all.length && /^\s{4,}\S/.test( all[ i + 1 ] ) && ! /^\s*--- (FAIL|PASS|SKIP)/.test( all[ i + 1 ] ) )
                lines.push( all[ ++i ] );
        }
        else if( /^(panic:|# |FAIL\t)/.test( l ) || /\.go:\d+:\d+: /.test( l ) ) lines.push( l );
    }
    if( lines.length === 1 ) lines.push( "--- last 40 lines:", ...tail( r.out, 40 ) );
    return lines;
}

if( ! filter.length )
{
    console.log( "== Go: TestDS_*" );
    const g = await run( GO, [ "test", "-count=1", "-run", "TestDS", "./..." ],
                         { cwd: path.join( REPO, "server/go" ), env: { ...process.env } } );
    results.push( [ "go TestDS_*", g.status === 0, g.status === 0 ? null : goDetails( g ) ] );
}
else console.log( "== Go: SKIPPED (a filter was given)" );

if( ! goOnly )
{
    const files = fs.readdirSync( HERE ).filter( f => /^ds-.*\.mjs$/.test( f ) ).sort()
                    .filter( f => ! filter.length || filter.some( x => f.includes( x ) ) );
    for( const f of files )
    {
        console.log( "== " + f );
        const r = await run( process.execPath, [ path.join( HERE, f ) ], { env: { ...process.env, GO } }, 15 * 60 * 1000 );
        results.push( [ f, r.status === 0, r.status === 0 ? null : browserDetails( r ) ] );
    }
}

console.log( "\n== data-safety suite" );
if( filter.length ) console.log( "  SKIP go TestDS_* (a filter was given)" );
// Nothing ran (a filter that matches no test, `--go-only` with a filter):
// that is no proof of anything, never "ALL GREEN".
const head = [ "data-safety suite - " + new Date().toISOString(),
               "args: " + ( args.join( " " ) || "(none: everything)" ) ];
const writeReport = lines => { fs.writeFileSync( REPORT, lines.join( "\n" ) + "\n" ); console.log( "report: " + REPORT ); };
if( ! results.length )
{
    const why = "NOTHING RAN: " + ( goOnly ? "--go-only with a filter (a filter skips Go)" : "no test matches " + JSON.stringify( filter.join( " " ) ) );
    console.log( why );
    writeReport( [ ...head, why ] );
    process.exit( 1 );
}
for( const [ name, good ] of results ) console.log( ( good ? "  ok   " : "  FAIL " ) + name );
const bad = results.filter( r => ! r[ 1 ] );
const verdict = bad.length ? `${bad.length} FAILED (of ${results.length})` : `ALL GREEN (${results.length})`;
console.log( verdict );
const report = [ ...head, verdict ];
if( filter.length ) report.push( "go TestDS_* SKIPPED (a filter was given)" );
for( const [ name, , details ] of bad ) report.push( "", "== FAIL " + name, ...details );
writeReport( report );
process.exit( bad.length ? 1 : 0 );
