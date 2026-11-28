export async function readEnvelope(limit: number): Promise<unknown> {
  const decoder = new TextDecoder()
  let length = 0
  let input = ''
  const stream = process.versions.bun ? Bun.stdin.stream() : process.stdin
  for await (const chunk of stream) {
    length += chunk.length
    if (length > limit) throw new Error('historian_invalid_input_size')
    input += decoder.decode(chunk, { stream: true })
  }
  return JSON.parse(input + decoder.decode())
}
