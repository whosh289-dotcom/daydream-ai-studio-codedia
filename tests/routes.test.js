import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  ADAPTION_DEFAULT_MODEL,
  buildUpstreamUrl,
  datasetActionBodyError,
  extractDatasetId,
  fileSearchDatasetIds,
  filterByIds,
  isDatasetScopedPath,
  issuerFromPublishableKey,
  mapStudioPath,
  parseAllowedOrigins,
  parseResponsesBody,
  redactResponseIds,
  responsesBodyError,
  sanitizeResponsesBody,
} from '../worker/routes.js';
import {
  adaption,
  apiErrorMessage,
  estimateCredits,
  extractAnswer,
  extractToolTrace,
  splitIds,
} from '../src/lib/api.js';
import { analyseRows, suggestInsightQuestions } from '../src/lib/insights.js';

const PUBLISHABLE_KEY = 'pk_test_cmVsYXRpdmUtY2hpY2tlbi02NDQxLmNsZXJrLmFjY291bnRzLmRldiQ';

describe('worker routing', () => {
  test('the readout does not use a separate inference route', () => {
    const worker = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
    const client = readFileSync(new URL('../src/lib/api.js', import.meta.url), 'utf8');
    expect(worker).not.toMatch(/insightsRoute|api\/insights/);
    expect(client).not.toMatch(/insights:/);
  });

  test('handles in-place translation before generated-table id remapping', () => {
    const source = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
    const translateIndex = source.indexOf("datasetScope.action === 'translate'");
    const mappingIndex = source.indexOf('generatedMeta.search_dataset_id');
    expect(translateIndex).toBeGreaterThan(-1);
    expect(mappingIndex).toBeGreaterThan(-1);
    expect(translateIndex).toBeLessThan(mappingIndex);
  });

  test('Translate returns usable rows and opens the finished table', () => {
    const worker = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
    const client = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');

    expect(worker).toContain("status: 'succeeded',\n      file_search_ready: false,");
    expect(worker).not.toContain("status: 'indexing',");
    expect(worker).toMatch(/rowsPending = \['indexing', 'pending', 'running'\]/);

    expect(client).toMatch(/Translating \$\{sourceName\} into \$\{languageLabel\}/);
    expect(client).toContain("datasetChoiceTouched.current = true;\n        selectDataset(newId);");
    expect(client).toContain("setTab('datasets');\n        watchDataset(newId);");
    expect(client).toContain("status: result?.status || 'succeeded',");
  });

  test('maps studio paths onto the Adaption REST API', () => {
    expect(mapStudioPath('api/adaption/datasets')).toBe('datasets');
    expect(mapStudioPath('adaption/datasets/invent/domains')).toBe('datasets/invent/domains');
    expect(mapStudioPath('adaption/responses')).toBe('responses');
  });

  test('builds upstream URLs with query strings preserved', () => {
    expect(buildUpstreamUrl('https://studio.test/api/adaption/datasets?limit=5', 'datasets')).toBe(
      'https://api.prod.adaptionlabs.ai/api/v1/datasets?limit=5',
    );
  });

  test('derives the Clerk issuer from the publishable key', () => {
    expect(issuerFromPublishableKey(PUBLISHABLE_KEY)).toBe('https://relative-chicken-6441.clerk.accounts.dev');
    expect(issuerFromPublishableKey('not-a-key')).toBe(null);
  });

  test('parses allowed origins', () => {
    expect(parseAllowedOrigins(' http://localhost:5173 , https://example.com ')).toEqual([
      'http://localhost:5173',
      'https://example.com',
    ]);
  });

  test('extracts owned ids without inventing them', () => {
    expect(extractDatasetId({ dataset_id: 'd1' })).toBe('d1');
    expect(extractDatasetId({ id: 'd2' })).toBe('d2');
    expect(extractDatasetId({ estimate: true })).toBe(null);
  });

  test('identifies account-scoped paths', () => {
    expect(isDatasetScopedPath('datasets/123/status')).toEqual({ id: '123', action: 'status' });
    expect(isDatasetScopedPath('datasets/invent')).toBe(null);
    expect(isDatasetScopedPath('datasets/launch')).toBe(null);
    expect(isDatasetScopedPath('datasets/ingest')).toBe(null);
    expect(isDatasetScopedPath('datasets')).toBe(null);
  });

  test('filters lists to owned ids', () => {
    expect(filterByIds([{ id: 'a' }, { id: 'b' }], ['b'])).toEqual([{ id: 'b' }]);
    expect(filterByIds({ runs: [{ id: 'x' }, { id: 'y' }] }, ['y'])).toEqual({ runs: [{ id: 'y' }] });
  });

  test('strips response ids before the browser sees a response', () => {
    expect(redactResponseIds({
      id: 'resp_123',
      output_text: '12 * 7 = 84',
      previous_response_id: 'resp_000',
      output: [{ type: 'code_execution_call', call_id: 'resp_456', code: 'print(12 * 7)' }],
    })).toEqual({
      output_text: '12 * 7 = 84',
      output: [{ type: 'code_execution_call', call_id: '[redacted]', code: 'print(12 * 7)' }],
    });
  });

  test('forces the fixed model and drops client response ids before forwarding', () => {
    const parsed = parseResponsesBody(JSON.stringify({
      input: [],
      'model': 'client-choice',
      previous_response_id: 'resp_000',
    }));
    const clean = sanitizeResponsesBody(parsed);
    expect(clean.model).toBe(ADAPTION_DEFAULT_MODEL);
    expect(clean.max_tool_calls).toBe(8);
    expect(clean.instructions).toMatch(/final text answer/);
    expect(clean.tool_choice).toBe('auto');
    expect(clean.tools).toEqual([]);
    expect(Object.hasOwn(clean, 'previous_response_id')).toBe(false);
    expect(clean.store).toBe(true);
    expect(clean.background).toBe(false);
    expect(clean.max_output_tokens).toBe(8192);
  });

  test('rejects malformed responses bodies before proxying', () => {
    expect(responsesBodyError(null)).toBe('Invalid responses request body.');
    expect(responsesBodyError([])).toBe('Invalid responses request body.');
    expect(responsesBodyError({ input: 'hello', tools: 'file_search' })).toBe('tools must be an array.');
    expect(responsesBodyError({
      input: 'hello',
      tools: [{ type: 'file_search', dataset_ids: 'ds_1' }],
    })).toBe('file_search.dataset_ids must contain 1 to 32 dataset ids.');
    expect(responsesBodyError({
      input: 'hello',
      tools: [{ type: 'file_search', dataset_ids: ['ds_1'], search_mode: 'magic' }],
    })).toBe('Invalid file_search.search_mode.');
    expect(responsesBodyError({
      input: 'hello',
      tools: [{ type: 'web_search' }],
    })).toBe('Unsupported tool type.');
    expect(responsesBodyError({ input: 'hello', tools: [{ type: 'file_search', dataset_ids: ['ds_1'] }] })).toBe('');
  });

  test('normalizes allowed tools and drops conversation state', () => {
    const clean = sanitizeResponsesBody({
      input: 'hello',
      store: true,
      previous_response_id: 'resp_000',
      tool_choice: 'magic',
      tools: [
        { type: 'file_search', dataset_ids: [7], search_mode: 'lexical' },
        { type: 'code_execution', session_id: 'notes', session_mode: 'persistent' },
        { type: 'web_search' },
      ],
    });
    expect(clean.store).toBe(true);
    expect(Object.hasOwn(clean, 'previous_response_id')).toBe(false);
    expect(clean.tool_choice).toBe('auto');
    expect(clean.tools).toEqual([
      { type: 'file_search', dataset_ids: ['7'], search_mode: 'lexical' },
      { type: 'code_execution', session_id: 'notes', session_mode: 'persistent' },
    ]);
  });

  test('collects file-search dataset ids for ownership checks', () => {
    expect(fileSearchDatasetIds({
      tools: [
        { type: 'code_execution' },
        { type: 'file_search', dataset_ids: ['d1', 'd2'] },
      ],
    })).toEqual(['d1', 'd2']);
  });

  test('filters shared-account lists down to ids owned by the signed-in user', () => {
    const datasets = [
      { dataset_id: 'mine' },
      { dataset_id: 'someone-else' },
      { id: 'also-mine' },
    ];
    expect(filterByIds(datasets, ['mine', 'also-mine'])).toEqual([
      { dataset_id: 'mine' },
      { id: 'also-mine' },
    ]);
    expect(filterByIds({ data: datasets, total_count: 3 }, ['mine'])).toEqual({
      data: [{ dataset_id: 'mine' }],
      total_count: 1,
    });
  });
});

describe('client helpers', () => {
  test('exposes no client-side credential management', () => {
    expect(adaption.account).toBeUndefined();
    expect(Object.keys(adaption).join(' ')).not.toMatch(/connect|disconnect|key/i);
  });

  test('exposes a read-only global usage endpoint', () => {
    expect(typeof adaption.usage).toBe('function');
  });

  test('the usage reset endpoint is server-only and token-guarded', () => {
    const source = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
    expect(source).toContain("incoming.pathname === '/api/usage/reset' && method === 'POST'");
    expect(source).toContain("request.headers.get('x-admin-token')");
    expect(source).toContain('env.ADMIN_RESET_TOKEN');
    expect(source).toContain('await resetGlobalUsage(env)');
    expect(source.indexOf("incoming.pathname === '/api/usage/reset'")).toBeLessThan(
      source.indexOf('const auth = await authenticate(request, env)'),
    );
    expect(adaption).not.toHaveProperty('resetUsage');
  });

  test('agent UI does not display or request a response id', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).not.toMatch(/Response id|Previous response id|continueRun|previousId|previous_response_id/i);
  });

  test('agent UI does not show or request connectors', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).not.toMatch(/connector|refresh catalogue|selectedConnectors|catalogueError/i);
    expect(adaption.tools).toBeUndefined();
  });

  test('Agent sends custom questions to the model with the full table', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    const agent = source.slice(source.indexOf('function AgentTool('), source.indexOf('function AdaptiveDataTool('));
    expect(source).toContain("import { answerFromRows, buildAgentPrompt, formatAgentAnswer } from './lib/agentAnswers.js';");
    expect(source).toContain("import { adaption, downloadDataset, errorMessage, estimateCredits, extractAnswer } from './lib/api.js';");
    expect(agent).toMatch(/adaption\.responses\(\s*buildAgentPrompt\(rows, question\.trim\(\), profile \|\| analyseRows\(rows\)\)/);
    expect(agent).toMatch(/formatAgentAnswer\(rawText\)/);
    expect(source).toContain("import remarkGfm from 'remark-gfm';");
    expect(source).toContain('<ReactMarkdown remarkPlugins={[remarkGfm]}>');
    expect(source).toMatch(/Answer written by the adaptation ai model from all loaded rows\./);
    expect(agent).not.toMatch(/file_search|tool_choice: 'auto'/i);
  });

  test('agent UI does not offer unavailable web search or stack-only flags', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).not.toMatch(/Web search|web_search|flags\.web/i);
    expect(source).not.toMatch(/Self-improvement|selfImprovement|Agentic memory|agentic_memory/i);
  });

  test('client exposes no response-id or delete helpers', () => {
    expect(adaption.response).toBeUndefined();
    expect(adaption.deleteDataset).toBeUndefined();
  });

  test('Translate does not ask for a sample rate', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).not.toMatch(/Sample rate|sampleRate|sample_rate/i);
    expect(source).toMatch(/row and column count stays the same/i);
    expect(source).toMatch(/\['translate', 'Translate'\]/);
    expect(source).not.toMatch(/\['localize', 'Locale'\]/);
    expect(source).not.toMatch(/>\s*Locale\s*</i);
  });

  test('action buttons reveal their output area', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).toMatch(/function useOutputReveal\(\)/);
    expect(source).toMatch(/scrollIntoView\(\{ behavior: 'smooth', block: 'start' \}\)/);
    expect(source).toMatch(/requestAnimationFrame\(\(\) => requestAnimationFrame\(scroll\)\)/);
    expect(source).toMatch(/min-h-24 scroll-mt-24/);
    expect(source).toMatch(/revealAgentOutput\(\);/);
    expect(source).toMatch(/revealDatasetDetail\(\);/);
    expect(source).toMatch(/revealPreview\(\);/);
    expect(source).toMatch(/revealDataOutput\(\);/);
    expect(source).toMatch(/revealAnalysisOutput\(\);/);
  });

  test('dataset status is shown as full readable details, not raw JSON', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).toMatch(/function DatasetDetails\(\{ detail, datasets = \[\] \}\)/);
    expect(source).toMatch(/Full status/);
    expect(source).toMatch(/<DatasetDetails detail=\{datasetDetail\} datasets=\{datasets\} \/>/);
    expect(source).not.toMatch(/JSON\.stringify\(datasetDetail/);
    expect(source).toMatch(/adaption\.dataset\(selectedId, getToken\)/);
    expect(source).toMatch(/adaption\.status\(selectedId, getToken\)/);
    expect(source).toMatch(/Full details are shown above/);
  });

  test('generation keeps running while users switch tools and hides raw JSON', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    const start = source.indexOf('function AdaptiveDataTool(');
    const end = source.indexOf('function DataAnalyserTool(');
    const dataTool = source.slice(start, end);
    const tabNav = dataTool.slice(
      dataTool.indexOf('<div className="mt-6 flex flex-wrap gap-2">'),
      dataTool.indexOf('<div className="mt-4 grid gap-4'),
    );
    expect(tabNav).not.toMatch(/disabled/);
    expect(dataTool).not.toMatch(/setRaw/);
    expect(dataTool).not.toMatch(/\{raw &&/);
    expect(dataTool).toMatch(/You can use other tools while it finishes/);
    expect(dataTool).toMatch(/const background = Boolean\(pendingRun\.current\);/);
    expect(source).not.toMatch(/\{result\.raw && <JsonBlock/);
  });

  test('evaluation is one local action, not a separate upstream call', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    const client = readFileSync(new URL('../src/lib/api.js', import.meta.url), 'utf8');
    const worker = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
    const start = source.indexOf("{tab === 'datasets' && (");
    const end = source.indexOf("{tab === 'translate' && (");
    const datasetTab = source.slice(start, end);

    expect(datasetTab).not.toMatch(/>\s*Evaluation\s*</);
    expect(datasetTab).not.toMatch(/inspect\('evaluation'\)/);
    expect(source).not.toMatch(/>\s*Load rows\s*</);
    expect(source).toMatch(/onClick=\{\(\) => loadDatasetRows\(\)\}/);
    expect(source).toMatch(/Run evaluation/);
    expect(source).toMatch(/setReport\(buildEvaluation\(profile\)\)/);
    expect(source).not.toMatch(/adaption\.evaluation\(/);
    expect(client).not.toMatch(/evaluation:/);
    expect(worker).toMatch(/datasetScope\?\.action === 'evaluation'/);
    expect(worker).not.toMatch(/status: 'succeeded', summary: null/);
  });

  test('Analyser shows a readout built from computed signals without naming a provider', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).toMatch(/buildReadout\(summary\)/);
    expect(source).not.toMatch(/adaption\.insights\(|runInsights|aiReadout|aiBusy/i);
    expect(source).toMatch(/>Readout</);
    expect(source).not.toMatch(/AI readout|AI READOUT|model readout/i);
    expect(source).toMatch(/ingest it first in Adaptive Data/);
    expect(source).toMatch(/onClick=\{\(\) => loadDatasetRows\(\)\}/);
    expect(source).not.toMatch(/onClick=\{loadDatasetRows\}/);
  });

  test('a stale prefilled dataset id falls back to an owned dataset', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).toMatch(/function autoSelectDataset\(merged\)/);
    expect(source).toMatch(/datasetChoiceTouched\.current = true/);
    expect(source).toMatch(/autoSelectDataset\(merged\);/);
  });

  test('Adaptive Data no longer exposes an Adapt or Domains tab', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\['adapt', 'Adapt'\]/);
    expect(source).not.toMatch(/tab === 'adapt'/);
    expect(source).not.toMatch(/priceAdapt/);
    expect(source).not.toMatch(/brand_controls/);
    expect(source).not.toMatch(/\['domains', 'Domains'\]/);
    expect(source).not.toMatch(/loadDomains/);
  });

  test('the standalone Localizer and the workspace line are gone', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).not.toMatch(/LocalizerTool|id: 'localizer'|daydream:focus|What work are we doing/);
    const api = readFileSync(new URL('../src/lib/api.js', import.meta.url), 'utf8');
    expect(api).not.toMatch(/localize:|domains:/);
  });

  test('generated search actions map chosen columns onto the prompt/completion index', () => {
    const source = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
    expect(source).toMatch(/generatedMeta && method === 'POST' && datasetScope\.action === 'adapt'/);
    expect(source).toMatch(/usesSearchDataset && datasetScope\.action === 'adapt'/);
    expect(source).toMatch(/parsedBody\.column_mapping = \{\s*\.\.\.mapping,\s*prompt: 'original_prompt',\s*completion: 'original_completion',/);
  });

  test('generated downloads keep their own cached CSV', () => {
    const source = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
    expect(source).toContain('downloadDatasetCsv(apiKey, meta.search_dataset_id || id, upstreamFetch)');
    expect(source).toContain('This table is still being built.');
    expect(source).not.toMatch(/augment/i);
  });

  test('Augment is removed from the UI, Worker, routes and docs', () => {
    const sources = [
      readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8'),
      readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8'),
      readFileSync(new URL('../worker/routes.js', import.meta.url), 'utf8'),
      readFileSync(new URL('../README.md', import.meta.url), 'utf8'),
    ];
    for (const source of sources) expect(source).not.toMatch(/augment/i);
  });

  test('credit-spending actions get per-user idempotency keys', () => {
    const source = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
    expect(source).toMatch(/studioIdempotencyKey\(\s*auth\.userId/);
    expect(source).toMatch(/datasetScope\?\.action === 'adapt'/);
    expect(source).toMatch(/session_id: `agent:\$\{auth\.userId\}`/);
  });

  test('dataset action bodies follow the official action shapes', () => {
    expect(datasetActionBodyError('adapt', { column_mapping: { prompt: 'question' } })).toBe('');
    expect(datasetActionBodyError('adapt', {})).toMatch(/column mapping/);
    expect(datasetActionBodyError('adapt', {
      column_mapping: { chat: [{ user: 'u' }], prompt: 'question' },
    })).toMatch(/cannot be combined/);
    expect(datasetActionBodyError('adapt', {
      column_mapping: { universal_prompt: 'prompt' },
    })).toMatch(/needs context or image/);
  });

  test('a rejected request returns its shared quota reservation', () => {
    const source = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
    expect(source).toMatch(/response\??\.status >= 400 && response\.status < 500/);
    expect(source).toMatch(/releaseGlobalUsage\(env, reservedTool\)/);
    expect(source).toMatch(/usageReservations\.set\(request, usageTool\)/);
  });

  test('UI does not assume every table has original_prompt/original_completion', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).not.toMatch(/original_(prompt|completion)/);
    expect(source).not.toMatch(/columnMapping|Smart defaults|Apply smart defaults/i);
    expect(source).not.toMatch(/placeholder="original_(prompt|completion)"/);
  });

  test('demo inputs are prefilled with usable values', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).toMatch(/useState\(DEMO_AGENT_QUESTION\)/);
    expect(source).toMatch(/useState\(EMPTY_DATASET_ID\)/);
    expect(source).toMatch(/useState\(DEMO_LAUNCH_NAME\)/);
    expect(source).toMatch(/useState\(DEMO_LAUNCH_PROMPT\)/);
    expect(source).toMatch(/const \[columns, setColumns\] = useState\(''\)/);
    expect(source).toMatch(/useState\(DEMO_INGEST_URL\)/);
    expect(source).toMatch(/language: 'hi',/);
    expect(source).not.toMatch(/domainRows|generalRows|DEMO_COLUMN_MAPPING/);
    expect(source).toMatch(/useState\('dataset'\)/);
    expect(source).toMatch(/buildAgentPrompt\(rows, question\.trim\(\), profile \|\| analyseRows\(rows\)\)/);
    expect(source).not.toMatch(/search_mode: 'hybrid'|tool_choice: 'auto'/);
  });

  test('a shared starter dataset is available and edits fork a private copy', () => {
    const worker = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
    const client = readFileSync(new URL('../src/lib/api.js', import.meta.url), 'utf8');
    expect(worker).toMatch(/ensureDemoDataset\(env, apiKey, upstreamFetch\)/);
    expect(worker).toMatch(/\[starter, \.\.\.generated\]/);
    expect(worker).toMatch(/forkDemoDataset\(env, demoId, auth\.userId, \{[^}]*ownedIds: demoOwnedIds[\s\S]{0,120}?\}\)/);
    expect(worker).toMatch(/const demoOwnedIds = \(await readOwnedIds\(env, auth\.userId, 'datasets'\)\) \|\| \[\]/);
    expect(worker).toMatch(/mappedPath = mappedPath\.replace\(`datasets\/\$\{datasetScope\.id\}`, `datasets\/\$\{copy\.dataset_id\}`\)/);
    expect(worker).toMatch(/forkedDemo\?\.sourceId !== datasetScope\.id/);
    expect(worker).toMatch(/The starter dataset cannot be deleted/);
    expect(worker).toMatch(/fileIds\.some\(\(id\) => !owned\.includes\(id\) && id !== currentDemoId\)/);
    expect(client).toMatch(/copyDataset: \(id, getToken\)/);
    expect(worker).not.toMatch(/6cb9c36d-0762-4c34-904e-bb5fd88d19ad/);
  });

  test('AI chooses Launch column headers; names are only an optional override', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    const worker = readFileSync(new URL('../worker/launch.js', import.meta.url), 'utf8');
    expect(source).toMatch(/const \[columns, setColumns\] = useState\(''\)/);
    expect(source).toMatch(/The AI chooses the column names/);
    expect(source).toMatch(/AI chooses automatically/);
    expect(source).not.toMatch(/DEMO_LAUNCH_COLUMNS/);
    expect(worker).toMatch(/const schemaSource = requestedColumns \? 'requested' : 'ai';/);
    expect(worker).toMatch(/columns = await inferLaunchColumns\(/);
  });

  test('datasets are chosen by friendly name, never by pasted id', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).toMatch(/function DatasetPicker\(\{/);
    expect((source.match(/<DatasetPicker/g) || []).length).toBeGreaterThanOrEqual(3);
    expect(source).not.toMatch(/label="Dataset id"/);
    expect(source).not.toMatch(/placeholder="paste dataset id"/);
    expect(source).not.toMatch(/<input className="field mono" value=\{(?:selectedId|datasetId)\}/);
    expect(source).toMatch(/!\/_id\$\/i\.test\(key\)/);
  });

  test('one workflow hands the same dataset to Analyser without a chat handoff', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).toMatch(/Create or upload[\s\S]{0,400}Clean & expand[\s\S]{0,400}Ask questions/);
    expect(source).toMatch(/onHandoff\?\.\(selectedId, nameForDataset\(selectedId, datasets\)\); onOpen\?.\('analyser', \{ keepPosition: true \}\)/);
    expect(source).toMatch(/onHandoff\(latestId, latestName\); onOpen\('analyser', \{ keepPosition: true \}\)/);
    expect(source).toMatch(/Analyze this dataset/);
    expect(source).not.toMatch(/Chat with this dataset/);
    expect(source).toMatch(/Field label="Choose dataset" hint="Pick a friendly table name/);
    expect(source).toMatch(/<Play size=\{14\} \/>\} Run agent/);
    expect(source).not.toMatch(/onOpen\?.\('agent', \{ keepPosition: true \}\)/);
    expect(source).toMatch(/onClick=\{\(\) => refreshLibrary\?\.\(\)\}/);
  });

  test('Agent suggests three dataset-specific questions from real columns', () => {
    const summary = analyseRows([
      { region: 'East', product: 'Bricks', revenue: 120, units: 4 },
      { region: 'West', product: 'Blocks', revenue: 180, units: 6 },
      { region: 'East', product: 'Blocks', revenue: 90, units: 3 },
    ]);
    const suggestions = suggestInsightQuestions(summary);
    expect(suggestions).toHaveLength(3);
    expect(suggestions[0]).toMatch(/Which region has the highest revenue/i);
    expect(suggestions.join(' ')).toMatch(/revenue/);
  });

  test('Launch loading stays active while users use other tools', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).toMatch(/pendingRun\.current = id && indexing \? \{ id, readyNote: readyMessage \} : null/);
    expect(source).toMatch(/finishPendingRun\(id, detail\.status === 'succeeded'/);
    expect(source).toMatch(/You can use other tools while it finishes/);
    const tabStart = source.indexOf('{DATA_TABS.map');
    const tabNav = source.slice(tabStart, source.indexOf('<div className="mt-4 grid gap-4 lg:grid-cols-[1.4fr_1fr]">', tabStart));
    expect(tabNav).not.toMatch(/disabled/);
  });

  test('finished runs scroll to the loaded rows, not past them', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).toContain('if (profile) revealPreview();');
    expect(source).toContain('else revealDatasetDetail();');
    expect(source).toMatch(/A finished run should land on the rows, not just leave the page/);
  });

  test('the Agent has no image input', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    const agent = source.slice(
      source.indexOf('function AgentTool('),
      source.indexOf('function AdaptiveDataTool('),
    );
    expect(agent).not.toMatch(/image/i);
    expect(source).not.toMatch(/DEMO_IMAGE_URL|input_image/);
  });

  test('dataset details no longer display an image mapping field', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    const details = source.slice(
      source.indexOf('function DatasetDetails('),
      source.indexOf('function AuthScreen('),
    );
    expect(details).not.toMatch(/image/i);
    expect(source).not.toMatch(/image: null, \.\.\.mapping/);
  });

  test('guest access is a bold login action backed by a Worker-signed scope', () => {
    const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    const worker = readFileSync(new URL('../worker/index.js', import.meta.url), 'utf8');
    const client = readFileSync(new URL('../src/lib/api.js', import.meta.url), 'utf8');
    expect(app).toMatch(/btn btn-primary[^>]*font-black[^>]*>\s*\{starting \?[\s\S]{0,80}Continue as guest/);
    expect(app).toMatch(/adaption\.guestSession\(\)/);
    expect(client).toMatch(/guestSession: \(\) => apiFetch\('guest-session'/);
    expect(worker).toMatch(/incoming\.pathname === '\/api\/guest-session'/);
    expect(worker).toMatch(/verifyGuestToken\(token, guestSigningSecret\(env\)\)/);
    expect(worker).toMatch(/userId: guestUserId/);
  });

  test('Visualize still has its dataset preview component', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).toMatch(/function DatasetPreview\(\{/);
    expect(source).toMatch(/<DatasetPreview rows=\{previewRows\}/);
    expect(source).not.toMatch(/<th key=\{name\}[^>]*uppercase/);
  });

  test('README describes in-place translation with no extra rows', () => {
    const source = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    expect(source).toMatch(/rewrites every text cell in place/i);
    expect(source).toMatch(/no extra rows/i);
  });

  test('browser client cannot read the Clerk user directory or admin APIs', () => {
    const source = readFileSync(new URL('../src/lib/api.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\/users\b|api\.clerk\.com|\/admin\b|\/platform\b/i);
  });

  test('surfaces nested upstream errors instead of object placeholders', () => {
    expect(apiErrorMessage({ error: { message: 'Dataset index is not ready.' } }, 400))
      .toBe('Dataset index is not ready.');
    expect(apiErrorMessage(null, 500)).toBe('Request failed (500).');
  });

  test('reads credit estimates from either upstream field name', () => {
    expect(estimateCredits({ estimated_credits: 12 })).toBe(12);
    expect(estimateCredits({ estimatedCreditsConsumed: 9 })).toBe(9);
    expect(estimateCredits({})).toBe(null);
  });

  test('splits comma-separated dataset ids', () => {
    expect(splitIds(' a, b c ,,')).toEqual(['a', 'b', 'c']);
  });

  test('extracts answers and tool traces from Responses output', () => {
    const payload = {
      id: 'resp_1',
      output_text: 'Repo rate is unchanged.',
      output: [
        { type: 'message', content: [{ type: 'output_text', text: 'Repo rate is unchanged.' }] },
        { type: 'web_search_call', query: 'repo rate 2026' },
      ],
    };
    expect(extractAnswer(payload)).toBe('Repo rate is unchanged.');
    expect(extractToolTrace(payload)).toEqual([
      { type: 'web_search_call', label: '', detail: 'repo rate 2026' },
    ]);
  });
});

describe('friendly dataset labels in the UI', () => {
  test('tool traces and raw reports display dataset names instead of ids', () => {
    const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    expect(source).toContain("import { isDatasetId, redactDatasetIds } from './lib/display.js'");
    expect(source).toContain('{redactDatasetIds(error, labelForId)}');
    expect(source).not.toContain('displayText(');
    expect(source).not.toContain('Raw response');
    expect(source).not.toContain('JSON.stringify(item.detail)');
  });
});
