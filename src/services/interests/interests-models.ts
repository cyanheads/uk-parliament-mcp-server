/**
 * @fileoverview Register of Members' Financial Interests raw source wrappers and public schemas.
 * @module services/interests/interests-models
 */
import { z } from '@cyanheads/mcp-ts-core';

const RawFieldTypeInfoSchema = z.object({
  currencyCode: z.string().nullish(),
});
const RawScalarValueSchema = z.union([z.string(), z.number(), z.boolean()]).nullish();

/** Depth-2 leaf field inside array-typed interest fields (e.g. VisitLocation[], Donor[]). */
const RawInterestSubFieldSchema = z.object({
  name: z.string().nullish(),
  description: z.string().nullish(),
  type: z.string().nullish(),
  typeInfo: RawFieldTypeInfoSchema.nullish(),
  value: RawScalarValueSchema,
});
type RawInterestSubField = z.infer<typeof RawInterestSubFieldSchema>;

/** Depth-1 structured interest field, optionally carrying depth-2 grouped `values`. */
const RawInterestFieldSchema = z.object({
  name: z.string().nullish(),
  description: z.string().nullish(),
  type: z.string().nullish(),
  typeInfo: RawFieldTypeInfoSchema.nullish(),
  value: RawScalarValueSchema,
  values: z.array(z.array(RawInterestSubFieldSchema)).nullish(),
});
type RawInterestField = z.infer<typeof RawInterestFieldSchema>;

/** Raw category record from `/api/v1/Categories` or embedded on an interest; self-links are dropped. */
export const RawInterestCategorySchema = z.object({
  id: z.number().int().positive(),
  number: z.string().nullish(),
  name: z.string().nullish(),
  parentCategoryIds: z.array(z.number().int().positive()).nullish(),
  type: z.string().nullish(),
});
export type RawInterestCategory = z.infer<typeof RawInterestCategorySchema>;

/** Raw member summary embedded on an interest; self-links are dropped. */
const RawInterestMemberSchema = z.object({
  id: z.number().int().positive(),
  nameDisplayAs: z.string().nullish(),
  nameListAs: z.string().nullish(),
  house: z.string().nullish(),
  memberFrom: z.string().nullish(),
  party: z.string().nullish(),
});

/** Raw published interest item from `GET /api/v1/Interests`; self-links are dropped. */
export const RawInterestSchema = z.object({
  id: z.number().int().positive(),
  summary: z.string().nullish(),
  parentInterestId: z.number().int().positive().nullish(),
  registrationDate: z.string().nullish(),
  publishedDate: z.string().nullish(),
  updatedDates: z.array(z.string()).nullish(),
  category: RawInterestCategorySchema.nullish(),
  member: RawInterestMemberSchema.nullish(),
  fields: z.array(RawInterestFieldSchema).nullish(),
  rectified: z.boolean().nullish(),
  rectifiedDetails: z.string().nullish(),
});
export type RawInterest = z.infer<typeof RawInterestSchema>;

/** Paginated categories search result from `GET /api/v1/Categories`. */
export const RawCategoriesPageSchema = z.object({
  skip: z.number().int().nonnegative(),
  take: z.number().int().nonnegative(),
  totalResults: z.number().int().nonnegative(),
  items: z
    .array(RawInterestCategorySchema)
    .nullable()
    .transform((items) => items ?? []),
});

/** Published register edition link matching OpenAPI `Link` / `MemberLinkSchema`. */
const RawRegisterLinkSchema = z.object({
  rel: z.string().nullish(),
  href: z.string().nullish(),
  method: z.string().nullish(),
});
export type RegisterLink = z.output<typeof RawRegisterLinkSchema>;

/** Edition metadata from the Commons register directory or singular edition route. */
export const RawRegisterSchema = z.object({
  id: z.int32().positive(),
  publishedDate: z.iso.date(),
  type: z.literal('Commons'),
  links: z.array(RawRegisterLinkSchema).nullish(),
});
export type RawRegister = z.output<typeof RawRegisterSchema>;

/** Paginated edition directory from `GET /api/v1/Registers`. */
export const RawRegistersPageSchema = RawCategoriesPageSchema.extend({
  items: z
    .array(RawRegisterSchema)
    .nullable()
    .transform((items) => items ?? []),
});

/** Paginated interests search result from `GET /api/v1/Interests`. */
export const RawInterestsPageSchema = z.object({
  skip: z.number().int().nonnegative(),
  take: z.number().int().nonnegative(),
  totalResults: z.number().int().nonnegative(),
  items: z.array(RawInterestSchema).nullable(),
});

/** Public category metadata embedded on an interest record; hoisted to `$defs`. */
export const InterestCategoryRefSchema = z
  .object({
    id: z.string().describe('Category decimal identifier.'),
    number: z.string().nullish().describe('Code of conduct category number.'),
    name: z.string().nullish().describe('Category name.'),
    type: z.string().nullish().describe('Register type label.'),
  })
  .describe('Published interest category.')
  .meta({ id: 'InterestCategory' });

/** Public member metadata embedded on an interest record; hoisted to `$defs`. */
export const InterestMemberSchema = z
  .object({
    memberId: z.string().describe('Members API decimal identifier.'),
    nameDisplayAs: z.string().nullish().describe('Member display name.'),
    nameListAs: z.string().nullish().describe('Member list name.'),
    house: z.string().nullish().describe('Member House label.'),
    memberFrom: z.string().nullish().describe('Constituency or membership basis.'),
    party: z.string().nullish().describe('Member party name.'),
  })
  .describe('MP who registered the interest.')
  .meta({ id: 'InterestMember' });

/**
 * Depth-2 leaf field inside `fields[].values` (e.g. VisitLocation[], Donor[]).
 * Raw validation enforces `string | number | boolean | null`; `value` stays `z.unknown()` on the
 * public schema so nested leaves stay within the 8-hop format-parity depth limit without a union hop.
 */
export const InterestSubFieldSchema = z
  .object({
    name: z.string().nullish().describe('Nested field name.'),
    description: z.string().nullish().describe('Nested field description.'),
    type: z.string().nullish().describe('Nested source field type.'),
    currencyCode: z.string().optional().describe('ISO currency code when supplied.'),
    value: z.unknown().optional().describe('Scalar value (string, number, boolean, or null).'),
  })
  .describe('One nested interest field.')
  .meta({ id: 'InterestSubField' });
export type InterestSubField = z.infer<typeof InterestSubFieldSchema>;

/** Depth-1 structured field on a published interest; hoisted to `$defs`. */
export const InterestFieldSchema = z
  .object({
    name: z.string().nullish().describe('Field name.'),
    description: z.string().nullish().describe('Field description.'),
    type: z.string().nullish().describe('Source field type.'),
    currencyCode: z.string().optional().describe('ISO currency code from typeInfo when supplied.'),
    value: z
      .union([
        z.string().describe('Text or decimal value.'),
        z.number().describe('Numeric value.'),
        z.boolean().describe('Boolean value.'),
        z.null().describe('Null when unset.'),
      ])
      .optional()
      .describe('Scalar field value when supplied.'),
    values: z
      .array(z.array(InterestSubFieldSchema).describe('One nested field group.'))
      .nullish()
      .describe('Nested field groups for array-typed fields such as VisitLocation[] and Donor[].'),
  })
  .describe('One structured interest field.')
  .meta({ id: 'InterestField' });
export type InterestField = z.infer<typeof InterestFieldSchema>;

/** Complete public registered interest record; hoisted to `$defs`. */
export const InterestRecordSchema = z
  .object({
    interestId: z.string().describe('Decimal interest identifier.'),
    parentInterestId: z
      .string()
      .nullish()
      .describe('Parent payer interest decimal ID for child payments, or null.'),
    summary: z.string().nullish().describe('Published interest summary.'),
    registrationDate: z
      .string()
      .nullish()
      .describe('Registration YYYY-MM-DD date, or null when unrecorded.'),
    publishedDate: z.string().nullish().describe('First publication YYYY-MM-DD date, or null.'),
    updatedDates: z
      .array(z.string())
      .nullish()
      .describe('Update YYYY-MM-DD dates since publication.'),
    rectified: z.boolean().nullish().describe('Whether the interest was rectified.'),
    rectifiedDetails: z.string().nullish().describe('Rectification details, or null.'),
    detailLevel: z
      .literal('complete')
      .describe('Complete interest record matching the singular interest endpoint.'),
    category: InterestCategoryRefSchema.nullish().describe('Published interest category.'),
    member: InterestMemberSchema.nullish().describe('MP who registered the interest.'),
    fields: z
      .array(InterestFieldSchema)
      .nullish()
      .describe('Structured interest fields, including nested VisitLocation[] and Donor[] groups.'),
  })
  .describe('One complete Commons Register of Interests record.')
  .meta({ id: 'InterestRecord' });
export type InterestRecord = z.infer<typeof InterestRecordSchema>;

/** Normalized register edition row for `ukparl_lookup_reference` `topic=registers`. */
export interface InterestsRegisterReference {
  id: string;
  links?: RegisterLink[] | null;
  publishedDate: string;
  type: 'Commons';
}

/** Normalize one register edition row, stripping only `rel === 'self'` while preserving absent/null/empty links. */
export function toRegisterReference({
  id,
  publishedDate,
  type,
  links,
}: RawRegister): InterestsRegisterReference {
  return {
    id: String(id),
    publishedDate,
    type,
    ...(links !== undefined
      ? { links: links === null ? null : links.filter((link) => link.rel !== 'self') }
      : {}),
  };
}

/** Normalized category row for `ukparl_lookup_reference` `topic=interest_categories`. */
export interface InterestCategoryReference {
  house: 'commons';
  id: string;
  name?: string | null;
  number?: string | null;
  parentCategoryIds?: string[] | null;
}

/** Normalize one category directory row with decimal-string IDs and explicit Commons House. */
export function toCategoryReference(raw: RawInterestCategory): InterestCategoryReference {
  return {
    id: String(raw.id),
    ...(raw.number !== undefined ? { number: raw.number } : {}),
    ...(raw.name !== undefined ? { name: raw.name } : {}),
    ...(raw.parentCategoryIds !== undefined
      ? {
          parentCategoryIds:
            raw.parentCategoryIds === null ? null : raw.parentCategoryIds.map(String),
        }
      : {}),
    house: 'commons',
  };
}

function toSubField({ typeInfo, ...rest }: RawInterestSubField): InterestSubField {
  const currencyCode = typeInfo?.currencyCode;
  return {
    ...rest,
    ...(typeof currencyCode === 'string' ? { currencyCode } : {}),
  };
}

function toField({ typeInfo, values, ...rest }: RawInterestField): InterestField {
  const currencyCode = typeInfo?.currencyCode;
  return {
    ...rest,
    ...(typeof currencyCode === 'string' ? { currencyCode } : {}),
    ...(values !== undefined
      ? { values: values === null ? null : values.map((group) => group.map(toSubField)) }
      : {}),
  };
}

function toCategoryRef({
  id,
  parentCategoryIds: _parentCategoryIds,
  ...rest
}: RawInterestCategory) {
  return { id: String(id), ...rest };
}

function toInterestMember({ id, ...rest }: z.infer<typeof RawInterestMemberSchema>) {
  return { memberId: String(id), ...rest };
}

/** Normalize one validated raw interest item into the public record, dropping self-links. */
export function toInterestRecord({
  id,
  parentInterestId,
  category,
  member,
  fields,
  ...rest
}: RawInterest): InterestRecord {
  return {
    interestId: String(id),
    ...(parentInterestId !== undefined
      ? { parentInterestId: parentInterestId === null ? null : String(parentInterestId) }
      : {}),
    ...rest,
    detailLevel: 'complete',
    ...(category !== undefined
      ? { category: category === null ? null : toCategoryRef(category) }
      : {}),
    ...(member !== undefined ? { member: member === null ? null : toInterestMember(member) } : {}),
    ...(fields !== undefined ? { fields: fields === null ? null : fields.map(toField) } : {}),
  };
}
