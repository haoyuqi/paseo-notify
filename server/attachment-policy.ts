import { z } from "zod";
import { attachmentFormats, type AttachmentFormat, type AttachmentSubtype } from "../shared/attachments.ts";

// Freeze the legacy shorthand even as new formats are added to the registry.
export const legacyMimes = ["image/png", "image/jpeg", "application/pdf"] as const;

function subtypes(category: AttachmentFormat["category"]) {
  const names = attachmentFormats.filter((format) => format.category === category).map((format) => format.subtype);
  return z.array(z.enum(names)).min(1).refine((items) => new Set(items).size === items.length);
}

const categories = z.strictObject({
  image: subtypes("image").optional(),
  pdf: subtypes("pdf").optional(),
  text: subtypes("text").optional(),
});

export const attachmentConfigSchema = z.strictObject({ allowedCategories: categories });
export const callerCategoriesSchema = z.strictObject({
  image: categories.shape.image.or(z.literal(true)),
  pdf: categories.shape.pdf.or(z.literal(true)),
  text: categories.shape.text.or(z.literal(true)),
});

type GlobalCategories = z.output<typeof categories>;
interface AttachmentPolicy {
  allowAttachments?: boolean;
  allowedAttachmentTypes?: readonly (typeof legacyMimes)[number][];
  allowedAttachmentCategories?: z.output<typeof callerCategoriesSchema>;
}

// Undefined signals a configuration conflict, an empty array means no access.
export function resolveAttachmentSubtypes(
  policy?: AttachmentPolicy,
  global?: GlobalCategories,
): AttachmentSubtype[] | undefined {
  const requested = policy?.allowedAttachmentCategories;
  if (!requested) {
    const mimes: readonly string[] = policy?.allowedAttachmentTypes ?? (policy?.allowAttachments ? legacyMimes : []);
    const formats = attachmentFormats.filter((format) => mimes.includes(format.mime));
    if (global && formats.some(({ category, subtype }) => !global[category]?.includes(subtype))) return undefined;
    return formats.map((format) => format.subtype);
  }

  if (policy.allowAttachments !== undefined || policy.allowedAttachmentTypes !== undefined) return undefined;
  const result: AttachmentSubtype[] = [];
  for (const category of ["image", "pdf", "text"] as const) {
    const selection = requested[category];
    if (!selection) continue;
    const enabled = global?.[category];
    if (!enabled) return undefined;
    if (selection !== true && selection.some((item) => !enabled.includes(item))) return undefined;
    result.push(...(selection === true ? enabled : selection));
  }
  return result;
}
