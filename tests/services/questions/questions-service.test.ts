/**
 * @fileoverview Written-question adapter tests at the Parliament exchange boundary.
 * @module tests/services/questions/questions-service.test
 */
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { disposeMembers } from '@/services/members/members-service.js';
import {
  disposeParliamentHttp,
  getParliamentHttp,
} from '@/services/parliament-http/parliament-http-service.js';
import { disposeQuestions, getQuestions } from '@/services/questions/questions-service.js';
import { installQuestions, item, page } from './questions-fixtures.js';

afterEach(() => {
  disposeQuestions();
  disposeMembers();
  disposeParliamentHttp();
});
describe('QuestionsService', () => {
  it.each([
    [undefined, 'Any'],
    [true, 'Answered'],
    [false, 'Unanswered'],
  ] as const)(
    'maps answered=%s independently from all-status scope',
    async (answered, expected) => {
      const { requests } = installQuestions(() => page([]));
      using call = getParliamentHttp().beginCall(createMockContext());
      await getQuestions().search(
        call,
        {
          answered,
          house: 'lords',
          memberId: '77',
          query: 'evidence',
          tabledFrom: '2026-02-01',
          tabledTo: '2026-02-28',
          answeredFrom: '2026-02-02',
          answeredTo: '2026-03-01',
        },
        5,
        10,
      );
      expect(requests[0]!.origin).toBe('https://questions-statements-api.parliament.uk');
      expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({
        searchTerm: 'evidence',
        askingMemberId: '77',
        house: 'Lords',
        answered: expected,
        tabledWhenFrom: '2026-02-01',
        tabledWhenTo: '2026-02-28',
        answeredWhenFrom: '2026-02-02',
        answeredWhenTo: '2026-03-01',
        sessionStatus: 'Any',
        questionStatus: 'AllQuestions',
        includeWithdrawn: 'true',
        expandMember: 'true',
        skip: '5',
        take: '10',
      });
    },
  );
  it('reads the complete answering-body directory before passing repeated IDs upstream within the same call', async () => {
    const { requests, signals } = installQuestions((url) =>
      url.hostname.startsWith('members-')
        ? Array.from({ length: 35 }, (_, index) => ({
            id: index + 1,
            name: `Synthetic ${index}`,
            department: null,
          }))
        : page([]),
    );
    using call = getParliamentHttp().beginCall(createMockContext());
    await getQuestions().search(call, { answeringBodyIds: ['13', '35'] }, 0, 10);
    await getQuestions().search(call, { answeringBodyIds: ['13', '35'] }, 10, 10);
    expect(requests.map((url) => url.pathname)).toEqual([
      '/api/Reference/AnsweringBodies',
      '/api/writtenquestions/questions',
      '/api/writtenquestions/questions',
    ]);
    expect(requests[1]!.searchParams.getAll('answeringBodies')).toEqual(['13', '35']);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
  });
  it('rejects unknown answering bodies in deduplicated input order after the full authoritative read without searching', async () => {
    const { requests } = installQuestions(() => [{ id: 13, name: 'Synthetic', department: null }]);
    using call = getParliamentHttp().beginCall(createMockContext());
    await expect(
      getQuestions().search(call, { answeringBodyIds: ['99'] }, 0, 10),
    ).rejects.toMatchObject({
      message:
        'answeringBodyIds 99 is not an answering-body ID; call ukparl_lookup_reference with topic=answering_bodies.',
      data: { reason: 'unknown_reference_id' },
    });
    await expect(
      getQuestions().search(call, { answeringBodyIds: ['13', '99999', '88888', '99999'] }, 0, 10),
    ).rejects.toMatchObject({
      message:
        'answeringBodyIds 99999, 88888 are not answering-body IDs; call ukparl_lookup_reference with topic=answering_bodies.',
      data: { reason: 'unknown_reference_id' },
    });
    expect(requests.map((url) => url.pathname)).toEqual([
      '/api/Reference/AnsweringBodies',
      '/api/Reference/AnsweringBodies',
    ]);
  });
  it('keeps detail identifiers distinct from numeric UINs and requests expanded members', async () => {
    const { requests } = installQuestions(() => item());
    using call = getParliamentHttp().beginCall(createMockContext());
    const result = await getQuestions().detail(call, '701');
    expect(result!.data.value.uin).toBe('42');
    expect(requests[0]!.pathname).toBe('/api/writtenquestions/questions/701');
    expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({
      expandMember: 'true',
      sessionStatus: 'Any',
    });
  });

  it('forwards correctedFrom and correctedTo as correctedWhenFrom and correctedWhenTo alongside other filters', async () => {
    // Captured live from questions-statements-api.parliament.uk for UIN 22633 corrected on 2025-01-31.
    const liveUin22633 = {
      totalResults: 1,
      results: [
        {
          value: {
            id: 1753573,
            askingMemberId: 4362,
            askingMember: {
              id: 4362,
              listAs: 'Argar, Edward',
              name: 'Edward Argar',
              party: 'Conservative',
              partyColour: '0063ba',
              partyAbbreviation: 'Con',
              memberFrom: 'Melton and Syston',
              thumbnailUrl: 'https://members-api.parliament.uk/api/Members/4362/Thumbnail',
            },
            house: 'Commons',
            memberHasInterest: false,
            dateTabled: '2025-01-08T00:00:00',
            dateForAnswer: '2025-01-13T00:00:00',
            uin: '22633',
            questionText: 'To ask the Secretary of State for Health and Social Care...',
            answeringBodyId: 17,
            answeringBodyName: 'Department of Health and Social Care',
            isWithdrawn: false,
            isNamedDay: true,
            groupedQuestions: [],
            answerIsHolding: false,
            answerIsCorrection: true,
            answeringMemberId: 4444,
            answeringMember: {
              id: 4444,
              listAs: 'Smyth, Karin',
              name: 'Karin Smyth',
              party: 'Labour',
              partyColour: 'd50000',
              partyAbbreviation: 'Lab',
              memberFrom: 'Bristol South',
              thumbnailUrl: 'https://members-api.parliament.uk/api/Members/4444/Thumbnail',
            },
            correctingMemberId: 4444,
            correctingMember: {
              id: 4444,
              listAs: 'Smyth, Karin',
              name: 'Karin Smyth',
              party: 'Labour',
              partyColour: 'd50000',
              partyAbbreviation: 'Lab',
              memberFrom: 'Bristol South',
              thumbnailUrl: 'https://members-api.parliament.uk/api/Members/4444/Thumbnail',
            },
            dateAnswered: '2025-01-13T00:00:00',
            answerText: 'My Rt Hon. Friend...',
            originalAnswerText: '',
            comparableAnswerText: '',
            dateAnswerCorrected: '2025-01-31T00:00:00',
            dateHoldingAnswer: '2025-01-13T00:00:00',
            attachmentCount: 0,
            heading: 'NHS: Weather',
            attachments: [],
            groupedQuestionsDates: [],
          },
          links: [{ rel: 'self', href: '/Questions/1753573', method: 'GET' }],
        },
      ],
    };
    const { requests } = installQuestions(() => liveUin22633);
    using call = getParliamentHttp().beginCall(createMockContext());
    const response = await getQuestions().search(
      call,
      {
        uin: '22633',
        answered: true,
        tabledFrom: '2025-01-01',
        tabledTo: '2025-01-31',
        answeredFrom: '2025-01-13',
        answeredTo: '2025-01-13',
        correctedFrom: '2025-01-31',
        correctedTo: '2025-01-31',
      },
      0,
      10,
    );
    expect(response.data.results[0]!.value.id).toBe(1753573);
    expect(Object.fromEntries(requests[0]!.searchParams)).toEqual({
      uIN: '22633',
      answered: 'Answered',
      tabledWhenFrom: '2025-01-01',
      tabledWhenTo: '2025-01-31',
      answeredWhenFrom: '2025-01-13',
      answeredWhenTo: '2025-01-13',
      correctedWhenFrom: '2025-01-31',
      correctedWhenTo: '2025-01-31',
      sessionStatus: 'Any',
      questionStatus: 'AllQuestions',
      includeWithdrawn: 'true',
      expandMember: 'true',
      skip: '0',
      take: '10',
    });
  });
});
