import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseModelPricingCsv,
  buildPricingTable,
  findModelPricingInTable,
  type ModelPricingTable
} from '../modelPricing';

const CSV_HEADER = 'provider,model,input_per_1m,output_per_1m,cache_write_5m_per_1m,cache_write_1h_per_1m,cache_read_per_1m,currency,effective_date,notes';

function sampleCsv(): string {
  return [
    CSV_HEADER,
    'claude,claude-fable-5,10,50,12.50,20,1,USD,2026-06-10,Claude Fable 5',
    'claude,anthropic/claude-fable-5,10,50,12.50,20,1,USD,2026-06-10,OpenRouter-style alias',
    'claude,claude-sonnet-5,2,10,2.50,4,0.20,USD,2026-06-30,Claude Sonnet 5 intro',
    'claude,claude-sonnet-5,3,15,3.75,6,0.30,USD,2026-09-01,Claude Sonnet 5 standard',
    'claude,claude-sonnet-4-6,3,15,3.75,6,0.30,USD,2026-06-04,Claude Sonnet 4.6',
    'codex,gpt-5.6-sol,5,30,6.25,6.25,0.50,USD,2026-07-09,GPT-5.6 Sol pre-promotion',
    'codex,gpt-5.6-sol,4,20,5,5,0.40,USD,2026-08-21,GPT-5.6 Sol promotional',
    'codex,gpt-5.6-terra,2.50,15,3.125,3.125,0.25,USD,2026-07-09,GPT-5.6 Terra historical',
    'codex,gpt-5.6-terra,2,12,2.5,2.5,0.20,USD,2026-07-30,GPT-5.6 Terra reduction',
    'codex,gpt-5.6-luna,1,6,1.25,1.25,0.10,USD,2026-07-09,GPT-5.6 Luna historical',
    'codex,gpt-5.6-luna,0.20,1.20,0.25,0.25,0.02,USD,2026-07-30,GPT-5.6 Luna reduction',
    'codex,gpt-6-astra,10,50,12.5,12.5,1,USD,2026-09-03,GPT-6 Astra',
    'codex,gpt-5.4,2.50,15,,,0.25,USD,2026-06-04,GPT-5.4',
    'codex,codex-auto-review,1.75,14,,,0.175,USD,2026-06-04,Codex Auto Review',
    'claude,claude-opus-4-8,5,25,6.25,10,0.50,USD,2026-06-04,Claude Opus 4.8'
  ].join('\n');
}

describe('model pricing CSV parser', () => {
  it('parses all rows from valid CSV', () => {
    const rows = parseModelPricingCsv(sampleCsv());
    assert.equal(rows.length, 15);
  });

  it('parses numeric values correctly', () => {
    const rows = parseModelPricingCsv(sampleCsv());
    const sonnet = rows.find(r => r.model === 'claude-sonnet-4-6')!;
    assert.equal(sonnet.inputPer1m, 3);
    assert.equal(sonnet.outputPer1m, 15);
  });

  it('parses decimal values correctly', () => {
    const rows = parseModelPricingCsv(sampleCsv());
    const gpt54 = rows.find(r => r.model === 'gpt-5.4')!;
    assert.equal(gpt54.inputPer1m, 2.50);
    assert.equal(gpt54.outputPer1m, 15);
  });

  it('parses provider and model strings', () => {
    const rows = parseModelPricingCsv(sampleCsv());
    assert.equal(rows[0].provider, 'claude');
    assert.equal(rows[0].model, 'claude-fable-5');
    assert.equal(rows[0].currency, 'USD');
    assert.equal(rows[0].effectiveDate, '2026-06-10');
  });

  it('returns empty array for empty content', () => {
    assert.equal(parseModelPricingCsv('').length, 0);
  });

  it('returns empty array for header-only CSV', () => {
    assert.equal(parseModelPricingCsv(CSV_HEADER).length, 0);
  });

  it('returns empty array for wrong header', () => {
    const rows = parseModelPricingCsv('a,b,c\n1,2,3');
    assert.equal(rows.length, 0);
  });

  it('skips blank lines', () => {
    const csv = `${CSV_HEADER}\n\nclaude,sonnet,3,15,3.75,6,0.30,USD,2026-06-04,\n\ncodex,gpt5,5,30,,,0.50,USD,2026-06-04,\n`;
    const rows = parseModelPricingCsv(csv);
    assert.equal(rows.length, 2);
  });
});

describe('blank optional numeric fields', () => {
  it('parses blank cache_write_5m as undefined', () => {
    const rows = parseModelPricingCsv(sampleCsv());
    const gpt54 = rows.find(r => r.model === 'gpt-5.4')!;
    assert.equal(gpt54.cacheWrite5mPer1m, undefined);
  });

  it('parses blank cache_write_1h as undefined', () => {
    const rows = parseModelPricingCsv(sampleCsv());
    const gpt54 = rows.find(r => r.model === 'gpt-5.4')!;
    assert.equal(gpt54.cacheWrite1hPer1m, undefined);
  });

  it('parses cache_write and cache_read values', () => {
    const rows = parseModelPricingCsv(sampleCsv());
    const sonnet = rows.find(r => r.model === 'claude-sonnet-4-6')!;
    assert.equal(sonnet.cacheWrite5mPer1m, 3.75);
    assert.equal(sonnet.cacheWrite1hPer1m, 6);
    assert.equal(sonnet.cacheReadPer1m, 0.30);

    const fable = rows.find(r => r.model === 'claude-fable-5')!;
    assert.equal(fable.cacheWrite5mPer1m, 12.50);
    assert.equal(fable.cacheWrite1hPer1m, 20);
    assert.equal(fable.cacheReadPer1m, 1);

    const sol = rows.find(r => r.model === 'gpt-5.6-sol')!;
    assert.equal(sol.cacheWrite5mPer1m, 6.25);
    assert.equal(sol.cacheWrite1hPer1m, 6.25);
    assert.equal(sol.cacheReadPer1m, 0.50);
  });

  it('parses explicit zero cache values correctly', () => {
    const csv = `${CSV_HEADER}\nclaude,test,1,2,0,0,0,USD,2026-06-04,\n`;
    const rows = parseModelPricingCsv(csv);
    assert.equal(rows[0].cacheWrite5mPer1m, 0);
    assert.equal(rows[0].cacheWrite1hPer1m, 0);
    assert.equal(rows[0].cacheReadPer1m, 0);
  });
});

describe('buildPricingTable', () => {
  it('builds a lookup table keyed by provider then model with scheduled rows preserved', () => {
    const rows = parseModelPricingCsv(sampleCsv());
    const table = buildPricingTable(rows);
    assert.equal(table.size, 2);
    assert.ok(table.has('claude'));
    assert.ok(table.has('codex'));
    assert.equal(table.get('claude')!.size, 5);
    assert.equal(table.get('codex')!.size, 6);
    assert.equal(table.get('claude')!.get('claude-sonnet-5')!.length, 2);
    assert.equal(table.get('codex')!.get('gpt-5.6-sol')!.length, 2);
    assert.equal(table.get('codex')!.get('gpt-5.6-terra')!.length, 2);
    assert.equal(table.get('codex')!.get('gpt-5.6-luna')!.length, 2);
  });
});

describe('findModelPricingInTable', () => {
  let table: ModelPricingTable;

  before(() => {
    table = buildPricingTable(parseModelPricingCsv(sampleCsv()));
  });

  // Prices are input, output, 5m cache write and cache read, per million tokens.
  type Prices = [number, number, number | undefined, number];
  const found: Array<[what: string, provider: string, model: string, asOf: string | undefined, key: string, prices: Prices]> = [
    ['an exact name', 'claude', 'claude-sonnet-4-6', undefined, 'claude-sonnet-4-6', [3, 15, 3.75, 0.3]],
    ['a dated suffix', 'claude', 'claude-sonnet-4-6-20260514', undefined, 'claude-sonnet-4-6', [3, 15, 3.75, 0.3]],
    ['a hyphenated date suffix', 'codex', 'gpt-5.4-2026-05-13', undefined, 'gpt-5.4', [2.5, 15, undefined, 0.25]],
    ['another letter case', 'CLAUDE', 'CLAUDE-SONNET-4-6', undefined, 'claude-sonnet-4-6', [3, 15, 3.75, 0.3]],
    ['a direct name beside an alias', 'claude', 'claude-fable-5', undefined, 'claude-fable-5', [10, 50, 12.5, 1]],
    ['an OpenRouter-style alias', 'claude', 'anthropic/claude-fable-5', undefined, 'anthropic/claude-fable-5', [10, 50, 12.5, 1]],
    ['the last day of an old price', 'claude', 'claude-sonnet-5', '2026-08-31', 'claude-sonnet-5', [2, 10, 2.5, 0.2]],
    ['the first day of a new price', 'claude', 'claude-sonnet-5', '2026-09-01', 'claude-sonnet-5', [3, 15, 3.75, 0.3]],
    ['the day before a promotion', 'codex', 'gpt-5.6-sol', '2026-08-20', 'gpt-5.6-sol', [5, 30, 6.25, 0.5]],
    ['the day a promotion starts', 'codex', 'gpt-5.6-sol', '2026-08-21', 'gpt-5.6-sol', [4, 20, 5, 0.4]],
    ['months into a promotion', 'codex', 'gpt-5.6-sol', '2026-11-21', 'gpt-5.6-sol', [4, 20, 5, 0.4]],
    ['a dated suffix with an old price', 'codex', 'gpt-5.6-sol-20260710', '2026-07-10', 'gpt-5.6-sol', [5, 30, 6.25, 0.5]],
    ['Terra before its reduction', 'codex', 'gpt-5.6-terra', '2026-07-29', 'gpt-5.6-terra', [2.5, 15, 3.125, 0.25]],
    ['Terra after its reduction', 'codex', 'gpt-5.6-terra', '2026-07-30', 'gpt-5.6-terra', [2, 12, 2.5, 0.2]],
    ['Luna before its reduction', 'codex', 'gpt-5.6-luna', '2026-07-29', 'gpt-5.6-luna', [1, 6, 1.25, 0.1]],
    ['Luna after its reduction', 'codex', 'gpt-5.6-luna', '2026-07-30', 'gpt-5.6-luna', [0.2, 1.2, 0.25, 0.02]],
    ['a model on its first day', 'codex', 'gpt-6-astra', '2026-09-03', 'gpt-6-astra', [10, 50, 12.5, 1]]
  ];
  for (const [what, provider, model, asOf, key, prices] of found) {
    it(`finds ${what}: ${model}${asOf ? ` on ${asOf}` : ''}`, () => {
      const result = findModelPricingInTable(table, provider, model, asOf);
      assert.ok(result);
      assert.equal(result.matchedKey, key);
      assert.deepEqual([result.row.inputPer1m, result.row.outputPer1m, result.row.cacheWrite5mPer1m, result.row.cacheReadPer1m], prices);
    });
  }

  it('finds nothing for a model that is unknown, not priced yet, or only shares a prefix', () => {
    for (const [provider, model, asOf] of [
      ['unknown', 'some-model'], ['claude', 'claude-unknown-model'], ['codex', '<synthetic>:o3-20260513'], ['codex', 'gpt-5.6-solar'],
      ['claude', 'claude-sonnet-5', '2026-06-29'], ['codex', 'gpt-6-astra', '2026-09-02']
    ]) assert.equal(findModelPricingInTable(table, provider, model, asOf), undefined, `${model} ${asOf ?? ''}`);
  });

  it('finds model with longest key match on partial prefix', () => {
    const csv = [
      CSV_HEADER,
      'codex,gpt-5.4,2.50,15,,,0.25,USD,2026-06-04,',
      'codex,gpt-5.4-mini,0.75,4.50,,,0.075,USD,2026-06-04,'
    ].join('\n');
    const t = buildPricingTable(parseModelPricingCsv(csv));

    const result = findModelPricingInTable(t, 'codex', 'gpt-5.4-mini-20260513');
    assert.ok(result);
    assert.equal(result.matchedKey, 'gpt-5.4-mini');
  });
});
