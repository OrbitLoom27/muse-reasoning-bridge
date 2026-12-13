const instruction = 'Review this task as an adviser. Answer in the user’s language. Give a concise recommendation, assumptions, actionable steps and checks. Do not claim to have performed actions. Never request secrets or reveal private reasoning.'

export function validRequest(body) {
  return body && typeof body === 'object' && Object.keys(body).length === 3 &&
    ['chatgpt', 'deepseek'].includes(body.provider) &&
    typeof body.task === 'string' && body.task.trim().length > 0 && body.task.length <= 12000 &&
    typeof body.request_id === 'string' && /^[a-zA-Z0-9_-]{16,64}$/.test(body.request_id)
}

export function payload(provider, model, task) {
  const input = { role: 'user', content: task }
  if (provider === 'chatgpt') {
    return { model, instructions: instruction, input: [input], store: false, stream: true }
  }
  if (provider === 'deepseek') {
    return { model, messages: [{ role: 'system', content: instruction }, input],
      thinking: { type: 'enabled' }, max_tokens: 8192, stream: false }
  }
  throw new Error('Unknown provider')
}

function answer(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 48000) {
    throw new Error('Invalid answer')
  }
  return value.trim()
}

export function deepseekAnswer(json) {
  const choice = json.choices?.[0]
  if (choice?.finish_reason !== 'stop') throw new Error('Incomplete response')
  return answer(choice.message?.content)
}

// Consume decoded SSE chunks. Never return partial output, tool events or reasoning.
export async function chatgptAnswer(chunks) {
  let pending = '', output = '', size = 0
  for await (const chunk of chunks) {
    size += chunk.length
    if (size > 2000000) throw new Error('Stream too large')
    const frames = (pending + chunk).split(/\r?\n\r?\n/)
    pending = frames.pop()
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter(s => s.startsWith('data:'))
        .map(s => s.slice(5).trimStart()).join('\n')
      if (!data) continue
      const event = JSON.parse(data)
      if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') output += event.delta
      if (event.type === 'response.completed' && event.response?.status === 'completed') return answer(output)
      if (['error', 'response.failed', 'response.incomplete', 'response.completed'].includes(event.type)) {
        throw new Error('Unsuccessful response')
      }
    }
  }
  throw new Error('Incomplete response')
}
