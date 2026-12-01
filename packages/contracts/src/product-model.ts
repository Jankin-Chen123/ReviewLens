import { z } from 'zod';

const titleField = z.string().trim().min(1).nullable();
export const productTitleSchema = z.strictObject({
  brand: titleField,
  model: titleField,
  chipset: titleField,
  ram: titleField,
  storage: titleField,
  color: titleField,
  operating_system: titleField,
  selling_points: z.array(z.string().trim().min(1)),
});
export type ProductTitle = z.infer<typeof productTitleSchema>;

export function identifiedModel(product: ProductTitle) {
  if (!product.model) return null;
  if (
    !product.brand ||
    product.model.toLowerCase().startsWith(product.brand.toLowerCase())
  )
    return product.model;
  return product.brand + ' ' + product.model;
}

// Chart labels describe the product a review belongs to. The extracted ATOS
// target stays separate because an opinion can mention a different device.
export function productModelLabel(value: string | null): string | null {
  if (!value) return null;
  const title = value.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  // Retail titles often put a memory configuration and sales copy after the
  // model. Only strip a configuration after a nonempty product name.
  const model = title
    .replace(
      /\s+\d+\s*(?:GB?|TB?)?\s*\+\s*\d+\s*(?:[GT]B?(?![a-z\d])|(?=\s|$)).*/iu,
      '',
    )
    // A named chipset can sit between the complete model and the capacity.
    .replace(/\s+(?:麒麟|Kirin)\s*\d{3,4}[a-z]?$/iu, '')
    .replace(/【[^【】]*同款】$/u, '')
    .trim();
  if (
    !model ||
    /^(?:(?:这|那)(?:款|部|台))?手机$|^(?:未知|未指明|不详)$/u.test(model)
  )
    return null;
  return model
    .replace(
      /^vivo\s*([a-z]+)(?=\d)/iu,
      (_, series: string) => 'vivo ' + series.toUpperCase(),
    )
    .replace(/(?<=\d)\s*pro\s*max\b/giu, ' Pro Max')
    .replace(
      /(?<=\d)\s*(pro|max|plus|ultra|mini)(?=\s|\+|$)/giu,
      (_, suffix: string) =>
        ' ' + suffix[0]!.toUpperCase() + suffix.slice(1).toLowerCase(),
    );
}
