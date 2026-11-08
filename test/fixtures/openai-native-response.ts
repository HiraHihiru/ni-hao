export function nativeResponse(calls: { id: string; name: string; input: unknown }[], usage: unknown = { input_tokens: 20, output_tokens: 12, total_tokens: 32 }): Response {
  const output = calls.map((call, index) => ({ type: 'function_call', id: `fc_${index}`, call_id: call.id, name: call.name, arguments: typeof call.input === 'string' ? call.input : JSON.stringify(call.input), status: 'completed' }));
  const events = output.flatMap((item, index) => [
    { type: 'response.output_item.added', output_index: index, item: { ...item, arguments: '', status: 'in_progress' } },
    { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: index, delta: item.arguments },
    { type: 'response.function_call_arguments.done', item_id: item.id, output_index: index, arguments: item.arguments },
    { type: 'response.output_item.done', output_index: index, item },
  ]);
  const completed = { type: 'response.completed', response: { id: 'resp_native', object: 'response', created_at: 0, status: 'completed', error: null, incomplete_details: null, model: 'gpt-6-luna', output, usage } };
  return new Response([...events, completed].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
}
