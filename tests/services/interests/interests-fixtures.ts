/**
 * @fileoverview Register of Interests fixtures built from live upstream captures, plus transport setup.
 * @module tests/services/interests/interests-fixtures
 */
import { initInterests } from '@/services/interests/interests-service.js';
import {
  getParliamentHttp,
  initParliamentHttp,
  type ParliamentExchange,
} from '@/services/parliament-http/parliament-http-service.js';

/** Full 12-category Commons directory captured from `GET /api/v1/Categories`. */
export function categoriesPage(
  items = allCategories(),
  totalResults = items.length,
  skip = 0,
  take = 50,
) {
  return {
    links: [
      {
        rel: 'self',
        href: `https://interests-api.parliament.uk/api/v1/Categories?Type=Commons&Skip=${skip}&Take=${take}`,
        method: 'GET',
      },
    ],
    skip,
    take,
    totalResults,
    items,
  };
}

/** All 12 Commons categories from live capture `categories.json`. */
export function allCategories() {
  return [
    {
      id: 12,
      number: '1',
      name: 'Employment and earnings',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/12',
          method: 'GET',
        },
      ],
    },
    {
      id: 1,
      number: '1.1',
      name: 'Employment and earnings - Ad hoc payments',
      parentCategoryIds: [12],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/1',
          method: 'GET',
        },
        {
          rel: 'parentCategory',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/12',
          method: 'GET',
        },
      ],
    },
    {
      id: 2,
      number: '1.2',
      name: 'Employment and earnings - Ongoing paid employment',
      parentCategoryIds: [12],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/2',
          method: 'GET',
        },
        {
          rel: 'parentCategory',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/12',
          method: 'GET',
        },
      ],
    },
    {
      id: 3,
      number: '2',
      name: 'Donations and other support (including loans) for activities as an MP',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/3',
          method: 'GET',
        },
      ],
    },
    {
      id: 4,
      number: '3',
      name: 'Gifts, benefits and hospitality from UK sources',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/4',
          method: 'GET',
        },
      ],
    },
    {
      id: 5,
      number: '4',
      name: 'Visits outside the UK',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/5',
          method: 'GET',
        },
      ],
    },
    {
      id: 6,
      number: '5',
      name: 'Gifts and benefits from sources outside the UK',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/6',
          method: 'GET',
        },
      ],
    },
    {
      id: 7,
      number: '6',
      name: 'Land and property (within or outside the UK)',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/7',
          method: 'GET',
        },
      ],
    },
    {
      id: 8,
      number: '7',
      name: 'Shareholdings',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/8',
          method: 'GET',
        },
      ],
    },
    {
      id: 9,
      number: '8',
      name: 'Miscellaneous',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/9',
          method: 'GET',
        },
      ],
    },
    {
      id: 10,
      number: '9',
      name: 'Family members employed',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/10',
          method: 'GET',
        },
      ],
    },
    {
      id: 11,
      number: '10',
      name: 'Family members engaged in third-party lobbying',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/11',
          method: 'GET',
        },
      ],
    },
  ];
}

/** Category 3 donation record (`interest-detail-17617.json`) with Decimal GBP `typeInfo`. */
export function donationInterest(id = 17617, summary = 'SME4Labour Ltd - £5,000.00') {
  return {
    id,
    summary,
    parentInterestId: null,
    registrationDate: '2026-11-21',
    publishedDate: '2026-11-23',
    updatedDates: [],
    category: {
      id: 3,
      number: '2',
      name: 'Donations and other support (including loans) for activities as an MP',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/3',
          method: 'GET',
        },
      ],
    },
    member: {
      id: 5176,
      nameDisplayAs: 'Baggy Shanker',
      nameListAs: 'Shanker, Baggy',
      house: 'Commons',
      memberFrom: 'Derby South',
      party: 'Labour (Co-op)',
      links: [
        { rel: 'self', href: 'https://members-api.parliament.uk/api/Members/5176', method: 'GET' },
      ],
    },
    fields: [
      {
        name: 'PaymentType',
        description: 'Whether the benefit was monetary or in kind',
        type: 'String',
        typeInfo: null,
        value: 'Monetary',
      },
      {
        name: 'Value',
        description: 'Value of the benefit',
        type: 'Decimal',
        typeInfo: { currencyCode: 'GBP' },
        value: '5000.00',
      },
      {
        name: 'IsSoleBeneficiary',
        description: 'Whether Member is the sole beneficiary',
        type: 'Boolean',
        typeInfo: null,
        value: false,
      },
      {
        name: 'DonorName',
        description: 'Name of the donor',
        type: 'String',
        typeInfo: null,
        value: 'SME4Labour Ltd',
      },
      {
        name: 'ReceivedDate',
        description: 'Date on which the benefit was received',
        type: 'DateOnly',
        typeInfo: null,
        value: null,
      },
    ],
    links: [
      {
        rel: 'self',
        href: `https://interests-api.parliament.uk/api/v1/Interests/${id}`,
        method: 'GET',
      },
    ],
    rectified: false,
    rectifiedDetails: null,
  };
}

/** Category 1 child payment record (`cat-1.json`) carrying non-null `parentInterestId`. */
export function childPaymentInterest(id = 17614) {
  return {
    id,
    summary: 'Payment received on 28 October 2026 - £918.31',
    parentInterestId: 11512,
    registrationDate: '2026-11-21',
    publishedDate: '2026-11-23',
    updatedDates: [],
    category: {
      id: 1,
      number: '1.1',
      name: 'Employment and earnings - Ad hoc payments',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/1',
          method: 'GET',
        },
      ],
    },
    member: {
      id: 5067,
      nameDisplayAs: 'Tony Vaughan',
      nameListAs: 'Vaughan, Tony',
      house: 'Commons',
      memberFrom: 'Folkestone and Hythe',
      party: 'Labour',
      links: [
        { rel: 'self', href: 'https://members-api.parliament.uk/api/Members/5067', method: 'GET' },
      ],
    },
    fields: [
      {
        name: 'PaymentReceived',
        description: 'Whether payment has been received',
        type: 'Boolean',
        typeInfo: null,
        value: true,
      },
      {
        name: 'Value',
        description: 'Amount or value of the payment',
        type: 'Decimal',
        typeInfo: { currencyCode: 'GBP' },
        value: '918.31',
      },
    ],
    links: [
      {
        rel: 'self',
        href: `https://interests-api.parliament.uk/api/v1/Interests/${id}`,
        method: 'GET',
      },
    ],
    rectified: false,
    rectifiedDetails: null,
  };
}

/** Category 5 visit record (`cat-5.json`) carrying depth-2 `VisitLocation[]` and `Donor[]` `values`. */
export function visitInterest(id = 17531) {
  return {
    id,
    summary: 'International visit to Germany between 04 November 2026 and 06 November 2026',
    parentInterestId: null,
    registrationDate: '2026-11-20',
    publishedDate: '2026-11-23',
    updatedDates: [],
    category: {
      id: 5,
      number: '4',
      name: 'Visits outside the UK',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/5',
          method: 'GET',
        },
      ],
    },
    member: {
      id: 4110,
      nameDisplayAs: 'Dame Karen Bradley',
      nameListAs: 'Bradley, Dame Karen',
      house: 'Commons',
      memberFrom: 'Staffordshire Moorlands',
      party: 'Conservative',
      links: [
        { rel: 'self', href: 'https://members-api.parliament.uk/api/Members/4110', method: 'GET' },
      ],
    },
    fields: [
      {
        name: 'VisitLocations',
        description: 'Destinations visited',
        type: 'VisitLocation[]',
        typeInfo: null,
        value: null,
        values: [
          [
            {
              name: 'Country',
              description: 'Country visited',
              type: 'String',
              typeInfo: null,
              value: 'Germany',
            },
            {
              name: 'Destination',
              description: 'Destinations within the country, if applicable',
              type: 'String',
              typeInfo: null,
              value: 'Berlin',
            },
          ],
        ],
      },
      {
        name: 'Purpose',
        description: 'Purpose of the visit',
        type: 'String',
        typeInfo: null,
        value: 'Guest Programme of the Federal Republic of Germany on “Hybrid Threats”',
      },
      {
        name: 'Donors',
        description: 'Donors and value of visits',
        type: 'Donor[]',
        typeInfo: null,
        value: null,
        values: [
          [
            {
              name: 'Name',
              description: 'Name of the donor',
              type: 'String',
              typeInfo: null,
              value: 'German Federal Foreign Office',
            },
            {
              name: 'IsPrivateIndividual',
              description: 'Whether the donor is a private individual',
              type: 'Boolean',
              typeInfo: null,
              value: false,
            },
            {
              name: 'Value',
              description: 'Value of the funded elements of the visit',
              type: 'Decimal',
              typeInfo: { currencyCode: 'GBP' },
              value: '1791.28',
            },
            {
              name: 'IsSoleBeneficiary',
              description:
                'Whether anyone accompanied the Member on this visit or undertook it on their behalf',
              type: 'Boolean',
              typeInfo: null,
              value: true,
            },
          ],
        ],
      },
    ],
    links: [
      {
        rel: 'self',
        href: `https://interests-api.parliament.uk/api/v1/Interests/${id}`,
        method: 'GET',
      },
    ],
    rectified: false,
    rectifiedDetails: null,
  };
}

/** Category 7 land/property record (`cat-7.json`) carrying an integer `NumberOfProperties` field. */
export function propertyInterest(id = 17598) {
  return {
    id,
    summary: 'Property in High Peak',
    parentInterestId: null,
    registrationDate: '2026-11-18',
    publishedDate: '2026-11-18',
    updatedDates: [],
    category: {
      id: 7,
      number: '6',
      name: 'Land and property (within or outside the UK)',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/7',
          method: 'GET',
        },
      ],
    },
    member: {
      id: 5115,
      nameDisplayAs: 'Jon Pearce',
      nameListAs: 'Pearce, Jon',
      house: 'Commons',
      memberFrom: 'High Peak',
      party: 'Labour',
      links: [
        { rel: 'self', href: 'https://members-api.parliament.uk/api/Members/5115', method: 'GET' },
      ],
    },
    fields: [
      {
        name: 'NumberOfProperties',
        description: 'The number of properties this interest relates to',
        type: 'Int',
        typeInfo: null,
        value: 1,
      },
      {
        name: 'IsSoleOwner',
        description: 'Whether the Member is the sole owner of the property',
        type: 'Boolean',
        typeInfo: null,
        value: false,
      },
    ],
    links: [
      {
        rel: 'self',
        href: `https://interests-api.parliament.uk/api/v1/Interests/${id}`,
        method: 'GET',
      },
    ],
    rectified: false,
    rectifiedDetails: null,
  };
}

/** Category 10 family-employed record (`cat-10.json`) with `registrationDate: null` and non-empty `updatedDates`. */
export function nullRegistrationInterest(id = 2704) {
  return {
    id,
    summary: 'Caroline Smith employed',
    parentInterestId: null,
    registrationDate: null,
    publishedDate: '2024-07-23',
    updatedDates: ['2015-06-05', '2017-06-30', '2024-07-23'],
    category: {
      id: 10,
      number: '9',
      name: 'Family members employed',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/10',
          method: 'GET',
        },
      ],
    },
    member: {
      id: 146,
      nameDisplayAs: 'Barry Gardiner',
      nameListAs: 'Gardiner, Barry',
      house: 'Commons',
      memberFrom: 'Brent West',
      party: 'Labour',
      links: [
        { rel: 'self', href: 'https://members-api.parliament.uk/api/Members/146', method: 'GET' },
      ],
    },
    fields: [
      {
        name: 'JobTitle',
        description: 'Job title or role',
        type: 'String',
        typeInfo: null,
        value: 'Executive Officer',
      },
      {
        name: 'EndDate',
        description: 'Date on which the employment ended',
        type: 'DateOnly',
        typeInfo: null,
        value: null,
      },
    ],
    links: [
      {
        rel: 'self',
        href: `https://interests-api.parliament.uk/api/v1/Interests/${id}`,
        method: 'GET',
      },
    ],
    rectified: false,
    rectifiedDetails: null,
  };
}

/** Category 12 parent employment record (`cat-12.json`). */
export function parentEmploymentInterest(id = 17633) {
  return {
    id,
    summary: 'Speaking engagement - Rhythm Pharmaceuticals',
    parentInterestId: null,
    registrationDate: '2026-11-23',
    publishedDate: '2026-11-23',
    updatedDates: [],
    category: {
      id: 12,
      number: '1',
      name: 'Employment and earnings',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/12',
          method: 'GET',
        },
      ],
    },
    member: {
      id: 5048,
      nameDisplayAs: 'Antonia Bance',
      nameListAs: 'Bance, Antonia',
      house: 'Commons',
      memberFrom: 'Tipton and Wednesbury',
      party: 'Labour',
      links: [
        { rel: 'self', href: 'https://members-api.parliament.uk/api/Members/5048', method: 'GET' },
      ],
    },
    fields: [
      {
        name: 'JobTitle',
        description: 'Type of work or service being provided',
        type: 'String',
        typeInfo: null,
        value: 'Speaking engagement',
      },
      {
        name: 'IsUntilFurtherNotice',
        description: 'Whether the agreement is until further notice',
        type: 'Boolean',
        typeInfo: null,
        value: true,
      },
    ],
    links: [
      {
        rel: 'self',
        href: `https://interests-api.parliament.uk/api/v1/Interests/${id}`,
        method: 'GET',
      },
    ],
    rectified: false,
    rectifiedDetails: null,
  };
}

/** Observed Commons edition shape with official publication date (omitted links). */
export function register(id = 773, publishedDate = '2025-07-14') {
  return { id, publishedDate, type: 'Commons' };
}

/** Live-captured Commons edition shape with official self, CSV, and document links (`register-832.json`, edition `729`). */
export function registerWithLinks(
  id = 832,
  publishedDate = '2026-12-07',
  includeUpdatesDoc = true,
) {
  return {
    id,
    publishedDate,
    type: 'Commons',
    links: [
      {
        rel: 'self',
        href: `https://interests-api.parliament.uk/api/v1/Registers/${id}`,
        method: 'GET',
      },
      {
        rel: 'csv',
        href: `https://interests-api.parliament.uk/api/v1/Interests/csv?registerId=${id}`,
        method: 'GET',
      },
      {
        rel: 'registerDocument',
        href: `https://interests-api.parliament.uk/api/v1/Registers/${id}/document`,
        method: 'GET',
      },
      ...(includeUpdatesDoc
        ? [
            {
              rel: 'registerUpdatesDocument',
              href: `https://interests-api.parliament.uk/api/v1/Registers/${id}/document?type=Updated`,
              method: 'GET',
            },
          ]
        : []),
    ],
  };
}

/** Official `/api/v1/Registers` paged envelope (`registers-take1.json`, `registers-page1.json`). */
export function registersPage(
  items: unknown[] | null = [registerWithLinks()],
  totalResults = items?.length ?? 0,
  skip = 0,
  take = 100,
) {
  return {
    links: [
      {
        rel: 'self',
        href: `https://interests-api.parliament.uk/api/v1/Registers?Type=Commons&Skip=${skip}&Take=${take}`,
        method: 'GET',
      },
    ],
    skip,
    take,
    totalResults,
    items,
  };
}

/** Live-captured category 3 donation updated after publication (`interests-upd-nov.json`, item 17336). */
export function updatedDonationInterest(id = 17336) {
  return {
    id,
    summary: 'Coforge UK Limited - £1,950.00',
    parentInterestId: null,
    registrationDate: '2026-10-26',
    publishedDate: '2026-10-26',
    updatedDates: ['2026-11-11'],
    category: {
      id: 3,
      number: '2',
      name: 'Donations and other support (including loans) for activities as an MP',
      parentCategoryIds: [],
      type: 'Commons',
      links: [
        {
          rel: 'self',
          href: 'https://interests-api.parliament.uk/api/v1/Categories/3',
          method: 'GET',
        },
      ],
    },
    member: {
      id: 5041,
      nameDisplayAs: 'Shaun Davies',
      nameListAs: 'Davies, Shaun',
      house: 'Commons',
      memberFrom: 'Telford',
      party: 'Labour',
      links: [
        { rel: 'self', href: 'https://members-api.parliament.uk/api/Members/5041', method: 'GET' },
      ],
    },
    fields: [
      {
        name: 'Value',
        description: 'Value of the benefit',
        type: 'Decimal',
        typeInfo: { currencyCode: 'GBP' },
        value: '1950.00',
      },
      {
        name: 'DonorName',
        description: 'Name of the donor',
        type: 'String',
        typeInfo: null,
        value: 'Coforge UK Limited',
      },
    ],
    links: [
      {
        rel: 'self',
        href: `https://interests-api.parliament.uk/api/v1/Interests/${id}`,
        method: 'GET',
      },
    ],
    rectified: false,
    rectifiedDetails: null,
  };
}

/** Official `/api/v1/Interests` search envelope. */
export function interestsPage(
  items: unknown[] | null,
  totalResults = items?.length ?? 0,
  skip = 0,
  take = 20,
) {
  return {
    links: [
      {
        rel: 'self',
        href: `https://interests-api.parliament.uk/api/v1/Interests?ExpandChildInterests=False&Take=${take}&SortOrder=PublishingDateDescending&Skip=${skip}`,
        method: 'GET',
      },
    ],
    skip,
    take,
    totalResults,
    items,
  };
}

/** Install real Parliament HTTP + Interests services with an injected network boundary. */
export function installInterests(
  route: (url: URL, signal: AbortSignal) => unknown | Response | Promise<unknown | Response>,
) {
  const requests: URL[] = [];
  const signals: AbortSignal[] = [];
  const exchange: ParliamentExchange = async (url, _timeoutMs, _ctx, signal) => {
    requests.push(new URL(url));
    signals.push(signal);
    const data = await route(url, signal);
    return data instanceof Response ? data : Response.json(data);
  };
  initParliamentHttp({ exchange });
  initInterests(getParliamentHttp());
  return { requests, signals };
}
