// The page and v1 expose only declared fields, and only presence for secrets.
import type { TObject } from "typebox";

type Fields = Record<string, unknown>;
export function settingsView(
  schema: TObject,
  values: Fields,
  includeDefaults = true,
) {
  const properties: Record<string, Fields> = Object.create(null);
  const shown: Fields = Object.create(null);
  const defaults: Fields = Object.create(null);
  for (const [key, property] of Object.entries(schema.properties)) {
    const field = property as Fields;
    if (field.secret) {
      const { default: _hidden, ...publicField } = field;
      properties[key] = publicField;
      if (Object.hasOwn(values, key) && values[key] != null) shown[key] = true;
    } else {
      properties[key] = field;
      defaults[key] = field.default;
      if (Object.hasOwn(values, key)) shown[key] = values[key];
      else if (includeDefaults) shown[key] = field.default;
    }
  }
  return {
    schema: { ...schema, properties, default: defaults },
    values: shown,
  };
}
