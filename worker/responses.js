import { ADAPTION_DEFAULT_MODEL } from './routes.js';
import { extractResponseText } from './json.js';

const MAX_EVIDENCE_CHARS = 12000;
const MAX_SNIPPET_CHARS = 1800;
const MAX_SNIPPETS = 24;

function cleanText(value, limit = MAX_SNIPPET_CHARS) {
  return String(value ?? '')
    .replace(/\u0000/g, '')
    .trim()
    .slice(0, limit);
}

/** Read only the user's words from a Responses request. */
export function userTextFromResponsesBody(body) {
  if (typeof body === 'string') return cleanText(body, 4000);
  if (typeof body?.input === 'string') return cleanText(body.input, 4000);
  if (!Array.isArray(body?.input)) return '';
  return body.input
    .filter((item) => !item?.role || item.role === 'user')
    .flatMap((item) => {
      if (typeof item === 'string') return [item];
      if (typeof item?.content === 'string') return [item.content];
      if (!Array.isArray(item?.content)) return [];
      return item.content
        .filter((part) => part?.type === 'input_text' || part?.type === 'text')
        .map((part) => part.text);
    })
    .map((text) => cleanText(text, 4000))
    .filter(Boolean)
    .join('\n');
}

/** Collect the useful text left behind by built-in tools. */
export function toolEvidence(payload) {
  const seen = new Set();
  const snippets = [];
  const push = (value) => {
    const text = cleanText(value);
    if (!text || seen.has(text)) return;
    seen.add(text);
    snippets.push(text);
  };

  for (const item of Array.isArray(payload?.output) ? payload.output : []) {
    if (item?.type === 'file_search_call') {
      for (const query of Array.isArray(item.queries) ? item.queries : []) push(`Search: ${query}`);
      for (const result of Array.isArray(item.results) ? item.results : []) {
        push(result?.text || result?.content || result?.snippet);
      }
    } else if (item && item.type !== 'message' && item.type !== 'reasoning') {
      const output = item.output ?? item.result ?? item.content ?? item.error;
      if (output !== undefined) push(typeof output === 'string' ? output : JSON.stringify(output));
    }
  }

  let remaining = MAX_EVIDENCE_CHARS;
  const kept = [];
  for (const snippet of snippets.slice(0, MAX_SNIPPETS)) {
    if (remaining <= 0) break;
    kept.push(snippet.slice(0, remaining));
    remaining -= snippet.length;
  }
  return kept;
}

/** The model can stop after tools or spend its budget on reasoning. Continue it. */
export function needsFinalAnswer(payload) {
  if (payload?.status && !['completed', 'incomplete'].includes(payload.status)) return false;
  if (extractResponseText(payload).trim()) return false;
  if (payload?.status === 'incomplete' && payload?.incomplete_details?.reason === 'max_output_tokens') return true;
  return toolEvidence(payload).length > 0 || String(payload?.id || '').startsWith('resp_');
}

/** Continue the stored upstream response without re-running its tool calls. */
export function buildContinuationBody(responseId) {
  const body = {
    previous_response_id: responseId,
    input:
      'The previous turn ended without a final answer. Using what is already in this conversation, answer the original question now. Do not call tools, do not show reasoning, and keep the answer concise.',
    tools: [],
    tool_choice: 'none',
    store: true,
    background: false,
  };
  body.model = ADAPTION_DEFAULT_MODEL;
  return body;
}

/** Input-replay fallback for providers that cannot continue a stored response. */
export function buildFinalizeBody(userText, evidence) {
  const body = {
    instructions:
      'Answer the user from the supplied evidence. Do not call tools. Be concise, cite exact values, and say what is missing if the evidence is insufficient.',
    input: [{
      role: 'user',
      content: [{
        type: 'input_text',
        text: [
          'Use the evidence gathered by the previous tool calls to answer the question.',
          '',
          `Question: ${userText}`,
          '',
          'Evidence:',
          evidence.join('\n\n'),
          '',
          'Final answer:',
        ].join('\n'),
      }],
    }],
  };
  body.model = ADAPTION_DEFAULT_MODEL;
  return body;
}

/** Keep the first call's tool trace, but replace its missing text with the final answer. */
export function mergeFinalizedPayload(first, second) {
  const answer = extractResponseText(second);
  if (!answer) return null;
  const messages = (Array.isArray(second?.output) ? second.output : [])
    .filter((item) => item?.type === 'message');
  return {
    ...first,
    output_text: answer,
    output: [...(Array.isArray(first?.output) ? first.output : []), ...messages],
  };
}
