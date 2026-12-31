/** A dispatcher response's JSON body, read up to `maxBytes`. Network and timeout errors pass through. */
export async function readJson(res: Response, maxBytes: number): Promise<unknown> {
  const chunks: Uint8Array[] = []
  let size = 0
  // Cast: the DOM lib that `next build` checks with omits the stream's async iterator.
  for await (const chunk of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length
    if (size > maxBytes) throw new Error(`response over ${maxBytes} bytes`)
    chunks.push(chunk)
  }
  // Not JSON.parse's own message: it quotes the body.
  try { return JSON.parse(Buffer.concat(chunks).toString()) } catch { throw new Error('response is not JSON') }
}
