/**
 * @fileoverview Public question records normalized from validated Questions API rows.
 * @module tests/services/questions/question-models.test
 */
import { describe, expect, it } from 'vitest';
import {
  QuestionItemSchema,
  QuestionRecordSchema,
  toQuestionRecord,
} from '@/services/questions/question-models.js';
import { item, question } from './questions-fixtures.js';

function record(value: unknown, detailLevel: 'summary' | 'complete' = 'summary') {
  return QuestionRecordSchema.parse(
    toQuestionRecord(QuestionItemSchema.parse(item(value)), detailLevel),
  );
}

describe('toQuestionRecord', () => {
  it('turns every question and expanded-member ID into a decimal string, with id equal to questionId', () => {
    const source = question(1962930);
    expect(record(source, 'complete')).toEqual({
      ...source,
      id: '1962930',
      questionId: '1962930',
      askingMemberId: '77',
      askingMember: { id: '77', name: 'Synthetic Asking Member', party: null },
      answeringBodyId: '13',
      answeringMemberId: '78',
      answeringMember: {
        id: '78',
        name: 'Synthetic Answering Member',
        thumbnailUrl: 'https://example.org/member.png',
      },
      correctingMemberId: '79',
      correctingMember: { id: '79', name: 'Synthetic Correcting Member' },
      links: [{ rel: 'self', href: '/Questions/701', method: 'GET' }],
      detailLevel: 'complete',
    });
  });
  it('keeps null IDs and members null and absent ones absent, never "null" or "0"', () => {
    const {
      askingMemberId: _asking,
      answeringBodyId: _body,
      correctingMember: _correcting,
      ...sparse
    } = question();
    const output = record({
      ...sparse,
      askingMember: { name: 'Synthetic member without an ID' },
      answeringMemberId: null,
      answeringMember: null,
      correctingMemberId: null,
    });
    expect(output).toMatchObject({
      id: '701',
      answeringMemberId: null,
      answeringMember: null,
      correctingMemberId: null,
      askingMember: { name: 'Synthetic member without an ID' },
    });
    for (const key of ['askingMemberId', 'answeringBodyId', 'correctingMember'])
      expect(output, key).not.toHaveProperty(key);
    expect(output.askingMember).not.toHaveProperty('id');
    const wire = JSON.stringify(output);
    for (const fake of ['"null"', '"0"', '"undefined"']) expect(wire).not.toContain(fake);
    expect(record({ ...question(), askingMember: null }).askingMember).toBeNull();
  });
  it('validates the integers the Questions API returns and rejects a string source ID', () => {
    expect(QuestionItemSchema.safeParse(item(question())).success).toBe(true);
    for (const value of [
      { ...question(), id: '701' },
      { ...question(), answeringBodyId: '13' },
      { ...question(), askingMember: { id: '77' } },
    ])
      expect(QuestionItemSchema.safeParse(item(value)).success).toBe(false);
  });
});
