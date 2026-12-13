// Test-only switch: these suites exercise hub sources that are switched off by default
// (local hub checkouts and the git clone cache). Importing this file turns them back on
// for the importing test process, so the code that is kept but disabled stays covered.
//
// Suites that test the stream-only default must not import this file.
process.env.RULEBOOK_HUB_SOURCES ??= 'all';
