/**
 * Fixed server-side models for the short Worker tasks. The browser never sends
 * a model field; the reasoning model is reserved for Agent work, while fast
 * tasks such as Translate, Launch and the Analyser readout use this model.
 */
export const FAST_INSTRUCT_MODEL = 'gemma-4-31b-it';
