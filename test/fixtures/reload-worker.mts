import { appendFileSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';

if (process.argv[2] === 'dashboard') {
  const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
  if (!port) process.on('SIGTERM', () => appendFileSync('events', 'stopping\n'));
  const server = createServer();
  server.listen(port, '127.0.0.1', () => {
    const bound = server.address();
    if (!bound || typeof bound === 'string') throw new Error('Expected TCP address');
    appendFileSync('events', process.argv.slice(3).join(' ') + '\n');
    console.log(JSON.stringify({ port: bound.port }));
  });
} else {
  for await (const line of createInterface({ input: process.stdin })) {
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      console.log('invalid');
      continue;
    }
    if (!frame || typeof frame !== 'object' || !('id' in frame)) continue;
    const id = frame.id;
    if (id === '__rulebook_hot_reload_init__' && existsSync('reject')) {
      appendFileSync('events', 'rejected\n');
      console.log(JSON.stringify({ id, error: { code: -32603 } }));
    } else if (id === 'park' && !existsSync('release')) {
      appendFileSync('events', 'parked\n');
    } else {
      console.log(JSON.stringify({ id, result: process.pid }));
    }
  }
}
