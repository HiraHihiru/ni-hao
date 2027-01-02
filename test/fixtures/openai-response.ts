export const openaiResponse = (
  value: unknown,
  status: 'completed' | 'incomplete' = 'completed',
  usage: unknown = { input_tokens: 20, output_tokens: 12, total_tokens: 32 },
  envelope = true,
  incompleteReason: 'max_output_tokens' | 'content_filter' = 'max_output_tokens',
) => new Response(
  `event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'msg_fixture', type: 'message', role: 'assistant', status: 'in_progress', content: [] } })}\n\n` +
  `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg_fixture', output_index: 0, delta: JSON.stringify(envelope ? { result: value } : value) })}\n\n` +
  `event: response.output_text.done\ndata: ${JSON.stringify({ type: 'response.output_text.done', item_id: 'msg_fixture', output_index: 0, text: JSON.stringify(envelope ? { result: value } : value) })}\n\n` +
  `event: response.${status}\ndata: ${JSON.stringify({ type: `response.${status}`, response: {
    id: 'resp_fixture', object: 'response', created_at: 0, status, error: null,
    incomplete_details: status === 'incomplete' ? { reason: incompleteReason } : null,
    model: 'gpt-6-luna', output: [{ id: 'msg_fixture', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify(envelope ? { result: value } : value), annotations: [] }] }],
    usage,
  } })}\n\n`, { headers: { 'content-type': 'text/event-stream' } },
);
