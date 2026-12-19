import { z } from "zod";

// The agent and API bound strings in UTF-16 units. Zod 4 counts code points
// and can also apply length checks to a rejected array or array-like object.
export function boundedString(minimum: number, maximum: number) {
  return z.string().superRefine((value, ctx) => {
    if (value.length < minimum) ctx.addIssue({ code: "too_small", origin: "string", minimum, inclusive: true });
    if (value.length > maximum) ctx.addIssue({ code: "too_big", origin: "string", maximum, inclusive: true });
  });
}

// Enrollment, metrics and system config expose validation issues in HTTP 400
// responses. Keep their wire format independent of Zod's error serialization.
export function apiBodyValidator<T>(schema: z.ZodType<T>) {
  return (body: unknown) => {
    const result = schema.safeParse(body);
    if (result.success) return result;

    const issues = result.error.issues.map((issue) => {
      const { code, path } = issue;
      if (code === "invalid_type") {
        // Report only the JSON type. Never attach input (including collector secrets).
        let value = body;
        for (const key of path) value = (value as Record<PropertyKey, unknown>)[key];
        const received = z.util.getParsedType(value);
        const { expected } = issue;
        const message = received === "undefined" ? "Required" : `Expected ${expected}, received ${received}`;
        return { code, expected, received, path, message };
      }
      if (code === "invalid_format" && issue.format === "regex") {
        return { validation: "regex", code: "invalid_string", message: "Invalid", path };
      }
      if ((code === "too_small" || code === "too_big") && issue.origin === "string") {
        const limit = code === "too_small" ? issue.minimum : issue.maximum;
        const message = `String must contain ${code === "too_small" ? "at least" : "at most"} ${limit} character(s)`;
        return { code, [code === "too_small" ? "minimum" : "maximum"]: limit, type: "string", inclusive: true, exact: false, message, path };
      }
      return issue;
    });
    return { success: false as const, error: { issues, name: "ZodError" } };
  };
}
