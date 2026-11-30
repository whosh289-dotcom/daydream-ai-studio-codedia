import { describe, expect, test } from 'bun:test';
import {
  buildContinuationBody,
  buildFinalizeBody,
  mergeFinalizedPayload,
  needsFinalAnswer,
  toolEvidence,
  userTextFromResponsesBody,
} from '../worker/responses.js';
import { ADAPTION_DEFAULT_MODEL } from '../worker/routes.js';

const tracePayload = {
  status: 'completed',
  output_text: '',
  output: [
    { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'Searching.' }] },
    {
      type: 'file_search_call',
      queries: ['top revenue'],
      results: [{ text: 'row 4: Chemistry Lab Set revenue 69.00' }],
    },
    { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'Still searching.' }] },
  ],
};

describe('Agent final-answer recovery', () => {
  test('reads the user question from Responses input parts', () => {
    expect(userTextFromResponsesBody({
      input: [{
        role: 'user',
        content: [
          { type: 'input_text', text: 'Which product sold most?' },
          { type: 'input_image', image_url: 'https://example.test/a.png' },
        ],
      }],
    })).toBe('Which product sold most?');
    expect(userTextFromResponsesBody('Plain question')).toBe('Plain question');
  });

  test('collects evidence from tool calls without reasoning text', () => {
    expect(toolEvidence(tracePayload)).toEqual([
      'Search: top revenue',
      'row 4: Chemistry Lab Set revenue 69.00',
    ]);
  });

  test('detects a completed response that never wrote its answer', () => {
    expect(needsFinalAnswer(tracePayload)).toBe(true);
    expect(needsFinalAnswer({ ...tracePayload, output_text: 'Chemistry Lab Set' })).toBe(false);
    expect(needsFinalAnswer({ output: [{ type: 'reasoning' }] })).toBe(false);
    expect(needsFinalAnswer({
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'reasoning' }],
    })).toBe(true);
  });

  test('stored continuation disables tools and keeps the response id server-side', () => {
    const body = buildContinuationBody('resp_internal_only');
    expect(body.previous_response_id).toBe('resp_internal_only');
    expect(body.tools).toEqual([]);
    expect(body.tool_choice).toBe('none');
    expect(body.store).toBe(true);
    expect(body.background).toBe(false);
    expect(body.model).toBe(ADAPTION_DEFAULT_MODEL);
  });

  test('finalize request has no tools and a fixed server-side model', () => {
    const body = buildFinalizeBody('Which product sold most?', ['row 4: revenue 69.00']);
    expect(body.model).toBe(ADAPTION_DEFAULT_MODEL);
    expect(Object.hasOwn(body, 'tools')).toBe(false);
    expect(Object.hasOwn(body, 'previous_response_id')).toBe(false);
    expect(body.input[0].content[0].text).toMatch(/Which product sold most\?/);
  });

  test('merges the final answer while preserving the tool trace', () => {
    const merged = mergeFinalizedPayload(tracePayload, {
      output_text: 'Chemistry Lab Set generated the most revenue: $69.00.',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Chemistry Lab Set generated the most revenue: $69.00.' }] }],
    });
    expect(merged.output_text).toBe('Chemistry Lab Set generated the most revenue: $69.00.');
    expect(merged.output.filter((item) => item.type === 'file_search_call')).toHaveLength(1);
    expect(merged.output.filter((item) => item.type === 'message')).toHaveLength(1);
  });
});
