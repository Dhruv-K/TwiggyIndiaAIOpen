// Shared by the browser UI and the tests. Parses a growing SSE text buffer into events.
export function parseSSE(buf) {
  const events = [];
  let rest = buf,
    i;
  while ((i = rest.indexOf('\n\n')) >= 0) {
    const block = rest.slice(0, i);
    rest = rest.slice(i + 2);
    let type = 'message';
    const data = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) type = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
    }
    if (data.length) {
      try {
        events.push({ type, data: JSON.parse(data.join('\n')) });
      } catch {
        /* skip malformed */
      }
    }
  }
  return { events, rest };
}
