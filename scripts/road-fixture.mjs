// Synthetic OSRM Table fixture. A north/south barrier has one bridge.
import { URL } from 'node:url';
import { createServer } from 'node:http';
function seconds([x, y], [u, v]) {
  const crosses = (x < 77.209) !== (u < 77.209);
  const vertical = crosses ? Math.abs(y - 28.62) + Math.abs(v - 28.62) : Math.abs(y - v);
  return Math.round((vertical * 111 + Math.abs(x - u) * 98) * 3600 / 25);
}
createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/ready') return res.end('ok');
  if (!url.pathname.startsWith('/table/v1/driving/')) return res.writeHead(404).end();
  const points = url.pathname.split('/').at(-1).split(';').map(s => s.split(',').map(Number));
  const list = key => url.searchParams.get(key).split(';').map(i => points[i]);
  const targets = list('destinations');
  const durations = list('sources').map(from => targets.map(to => seconds(from, to)));
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 'Ok', durations }));
}).listen(33457, '127.0.0.1');
