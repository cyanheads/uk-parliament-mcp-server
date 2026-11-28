/**
 * @fileoverview Checks real framework enrichment composition after bounded delivery.
 * @module tests/services/parliament-http/parliament-wire-budget.test
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { expect, it } from 'vitest';
import {
  DeliveryShape,
  deliverPayload,
  enrichmentField,
  formatData,
} from '@/services/parliament-http/parliament-delivery.js';

const wireBytes = (result: unknown) =>
  Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: Number.MAX_SAFE_INTEGER, result }));
/** Decode the payload block of the content surface independently of the renderer. */
const contentPayload = (text: string): unknown =>
  JSON.parse(/^value\n(`{3,})json\n([^\n]*)\n\1/.exec(text)?.[2] ?? 'null');

it('outlines a payload only past 24,000 bytes of its own JSON, within a 24000-byte reply', async () => {
  const applied = { limit: 20, source: 'official_reference_api', query: 'whole source selection' };
  const notice =
    'Contains Parliamentary information. Follow the returned cursor to read remaining complete records.';
  const boundaryTool = tool('parliament_budget_fixture', {
    description: 'Exercise Parliament delivery with real framework enrichment composition.',
    input: z.object({ size: z.number().int() }),
    output: z.object({ ...DeliveryShape, text: z.string().optional() }),
    enrichment: {
      applied: z.object({ limit: z.number(), source: z.string(), query: z.string() }),
      notice: z.string(),
      totalCount: z.number(),
      truncated: z.boolean(),
      shown: z.number(),
      cap: z.number(),
    },
    enrichmentTrailer: {
      applied: { render: enrichmentField('applied') },
      notice: { render: enrichmentField('notice') },
      totalCount: { render: enrichmentField('totalCount') },
      truncated: { render: enrichmentField('truncated') },
      shown: { render: enrichmentField('shown') },
      cap: { render: enrichmentField('cap') },
    },
    handler(input, ctx) {
      return deliverPayload(
        { text: 'x'.repeat(input.size) },
        {
          tool: 'parliament_budget_fixture',
          selection: { size: input.size },
          enrichmentFor: () => ({
            applied,
            notice,
            totalCount: 200,
            truncated: true,
            shown: 1,
            cap: 20,
          }),
          applyEnrichment: (values) => ctx.enrich(values),
        },
      );
    },
    format: formatData,
  });
  // `{"text":"…"}` is 11 bytes plus the text: sizes straddle a 24,000-byte payload. Measure the
  // actual production-shaped result, including framework prefixes and final enrichment.
  for (let size = 23_980; size <= 24_000; size++) {
    const result = await runToolContract(boundaryTool, { size });
    expect(result.isError, `size=${size}`).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      delivery: size + 11 <= 24_000 ? 'full' : 'outline',
      applied,
      notice,
      totalCount: 200,
      truncated: true,
      shown: 1,
      cap: 20,
    });
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    expect(text).toContain('200');
    expect(text).toContain(notice);
    if (size + 11 <= 24_000) {
      expect(result.structuredContent).toMatchObject({ text: 'x'.repeat(size) });
      expect(contentPayload(text)).toEqual({ delivery: 'full', text: 'x'.repeat(size) });
      expect(wireBytes(result), `size=${size}`).toBeGreaterThan(48_000);
    } else expect(wireBytes(result), `size=${size}`).toBeLessThanOrEqual(24_000);
  }
});

it.each([
  ['every record fits', -1, 20],
  ['record 8 is oversized', 7, 7],
])(
  'computes collection enrichment from the emitted whole-item count: %s',
  async (_name, oversizedAt, shown) => {
    const items = Array.from({ length: 20 }, (_, id) => ({
      id: String(id),
      text: 'x'.repeat(id === oversizedAt ? 30_000 : 1800),
    }));
    const collectionTool = tool('parliament_collection_budget_fixture', {
      description: 'Exercise whole-item Parliament delivery with final collection enrichment.',
      input: z.object({}),
      output: z.object({
        ...DeliveryShape,
        items: z.array(z.object({ id: z.string(), text: z.string() })).optional(),
      }),
      enrichment: {
        shown: z.number(),
        truncated: z.boolean(),
        totalCount: z.number(),
        applied: z.object({ limit: z.number() }),
      },
      enrichmentTrailer: {
        shown: { render: enrichmentField('shown') },
        truncated: { render: enrichmentField('truncated') },
        totalCount: { render: enrichmentField('totalCount') },
        applied: { render: enrichmentField('applied') },
      },
      handler(_input, ctx) {
        return deliverPayload(
          { items },
          {
            tool: 'parliament_collection_budget_fixture',
            selection: { limit: 20 },
            collection: { records: items, repage: (shown: typeof items) => ({ items: shown }) },
            enrichmentFor: (selected) => ({
              shown: selected.items.length,
              truncated: selected.items.length < 20,
              totalCount: 20,
              applied: { limit: 20 },
            }),
            applyEnrichment: (values) => ctx.enrich(values),
          },
        );
      },
      format: formatData,
    });
    const result = await runToolContract(collectionTool, {});
    expect(result.isError).not.toBe(true);
    const schema = z.object({
      delivery: z.literal('full'),
      items: z.array(z.object({ id: z.string(), text: z.string() })),
      shown: z.number(),
      truncated: z.boolean(),
      totalCount: z.number(),
    });
    const output = schema.parse(result.structuredContent);
    expect(output.items).toEqual(items.slice(0, shown));
    expect(output.shown).toBe(shown);
    expect(output.truncated).toBe(shown < 20);
    expect(output.totalCount).toBe(20);
    const text = result.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    expect(contentPayload(text)).toEqual({ delivery: 'full', items: items.slice(0, shown) });
    expect(text).toContain(`shown\n\`\`\`json\n${shown}\n\`\`\``);
    expect(text).toContain(`truncated\n\`\`\`json\n${shown < 20}\n\`\`\``);
    expect(wireBytes(result)).toBeGreaterThan(shown * 2 * 1800);
  },
);

it('fits inline children and Unicode fragments with final enrichment and JSON-RPC framing', async () => {
  const payload = {
    large: '🦊\n"source"\\<p>HTML</p>'.repeat(1600),
    small: { nullable: null, empty: [], source: 'https://example.test/source' },
  };
  const notice = 'Parliamentary source notice. '.repeat(50);
  const definition = tool('parliament_fragment_budget_fixture', {
    description: 'Exercise final enriched recursive delivery wire envelopes.',
    input: z.object({ contentCursor: z.string().optional() }),
    output: z.object({ ...DeliveryShape }),
    enrichment: { notice: z.string() },
    enrichmentTrailer: { notice: { render: enrichmentField('notice') } },
    handler(input, ctx) {
      return deliverPayload(payload, {
        tool: 'parliament_fragment_budget_fixture',
        selection: {},
        contentCursor: input.contentCursor,
        enrichmentFor: () => ({ notice }),
        applyEnrichment: (values) => ctx.enrich(values),
      });
    },
    format: formatData,
  });
  const check = async (contentCursor?: string) => {
    const result = await runToolContract(definition, contentCursor ? { contentCursor } : {});
    expect(result.isError).not.toBe(true);
    expect(wireBytes(result)).toBeLessThanOrEqual(24_000);
    expect(result.structuredContent).toMatchObject({ notice });
    return { result, output: definition.output.parse(result.structuredContent) };
  };
  const root = await check();
  const entries = root.output.contentPage!.entries!;
  const small = entries.find((entry) => entry.path === '/small')!;
  expect(JSON.parse(small.jsonValue!)).toEqual(payload.small);
  expect(root.result.content[0]).toMatchObject({
    text: expect.stringContaining('[Open source link](<https://example.test/source>)'),
  });
  const fetched = await check(small.contentCursor);
  expect(JSON.parse(fetched.output.contentPage!.fragment!)).toEqual(payload.small);
  let cursor: string | undefined = entries.find((entry) => entry.path === '/large')!.contentCursor;
  let encoded = '';
  do {
    const next = await check(cursor);
    const page = next.output.contentPage!;
    expect(page.offset).toBe(encoded.length);
    expect(page.fragment!.length).toBeGreaterThan(0);
    expect(/[\uD800-\uDBFF]$/.test(page.fragment!)).toBe(false);
    encoded += page.fragment;
    cursor = page.nextCursor;
  } while (cursor);
  expect(JSON.parse(encoded)).toBe(payload.large);
});
