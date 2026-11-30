import { describe, expect, test } from 'bun:test';
import { cleanString, extractResponseText, parseJsonObject, stringList } from '../worker/json.js';

describe('worker response parsing', () => {
  test('reads text from Responses output_text and message parts', () => {
    expect(extractResponseText({ output_text: 'ready' })).toBe('ready');
    expect(
      extractResponseText({
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'one' }, { text: 'two' }] }],
      }),
    ).toBe('one\n\ntwo');
    expect(extractResponseText({ choices: [{ message: { content: 'fallback' } }] })).toBe('fallback');
    expect(extractResponseText(null)).toBe('');
  });

  test('parses a JSON object with or without code fences', () => {
    expect(parseJsonObject('```json\n{"hi-IN":"नमस्ते"}\n```')).toEqual({ 'hi-IN': 'नमस्ते' });
    expect(parseJsonObject('Here you go: {"findings":["a"]} done')).toEqual({ findings: ['a'] });
    expect(parseJsonObject('not json')).toBe(null);
    expect(parseJsonObject('[1,2,3]')).toBe(null);
  });

  test('cleans untrusted structured values', () => {
    expect(cleanString('  hello\u0000  ', 20)).toBe('hello');
    expect(stringList([{ text: 'first' }, 'second', 4, '', 'third'], 2)).toEqual(['first', 'second']);
  });
});
