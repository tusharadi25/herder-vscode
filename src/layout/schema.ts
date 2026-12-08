/**
 * Herdr layout schema — manual Zod-like validation, no extra dependency.
 *
 * Layout JSON shape stored at `.herdr/layout.json`:
 * {
 *   "views": { "type": "kanban" | "grid" | "list", "filter"?: { "space"?: string, "state"?: string } },
 *   "statusBar"?: { "tokens": string[] }
 * }
 */

export const VIEW_TYPES = ['kanban', 'grid', 'list'] as const;
export type ViewType = (typeof VIEW_TYPES)[number];

export interface LayoutFilter {
  space?: string;
  state?: string;
}

export interface LayoutViews {
  type: ViewType;
  filter?: LayoutFilter;
}

export interface LayoutStatusBar {
  tokens: string[];
}

export interface HerdrLayout {
  views: LayoutViews;
  statusBar?: LayoutStatusBar;
}

export interface ValidationError {
  path: string;
  message: string;
}

export interface ValidationResult {
  success: boolean;
  data?: HerdrLayout;
  errors?: string[];
}

const ALLOWED_VIEW_TYPES: Set<string> = new Set(VIEW_TYPES as readonly string[]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function formatPath(path: string): string {
  return path || '(root)';
}

/**
 * Validate raw JSON (unknown) against HerdrLayout schema.
 * Returns Zod-like result: { success, data, errors }.
 * Strips unknown keys, keeps only allowed shape.
 */
export function validateLayout(input: unknown): ValidationResult {
  const errors: string[] = [];

  if (!isRecord(input)) {
    return { success: false, errors: ['layout must be an object'] };
  }

  // views — required
  const rawViews = input['views'];
  if (rawViews === undefined) {
    errors.push(`${formatPath('views')}: required`);
  }

  let parsedViews: LayoutViews | undefined;

  if (rawViews !== undefined) {
    if (!isRecord(rawViews)) {
      errors.push('views: must be an object');
    } else {
      const rawType = rawViews['type'];
      if (typeof rawType !== 'string') {
        errors.push('views.type: required string');
      } else if (!ALLOWED_VIEW_TYPES.has(rawType)) {
        errors.push(`views.type: must be one of ${[...ALLOWED_VIEW_TYPES].join(', ')}`);
      } else {
        parsedViews = { type: rawType as ViewType };
      }

      // filter — optional
      const rawFilter = rawViews['filter'];
      if (rawFilter !== undefined) {
        if (!isRecord(rawFilter)) {
          errors.push('views.filter: must be an object');
        } else {
          const filter: LayoutFilter = {};
          let hasFilter = false;

          if (rawFilter['space'] !== undefined) {
            if (typeof rawFilter['space'] !== 'string') {
              errors.push('views.filter.space: must be string');
            } else {
              filter.space = rawFilter['space'];
              hasFilter = true;
            }
          }
          if (rawFilter['state'] !== undefined) {
            if (typeof rawFilter['state'] !== 'string') {
              errors.push('views.filter.state: must be string');
            } else {
              filter.state = rawFilter['state'];
              hasFilter = true;
            }
          }

          // Surface unknown keys in filter as warnings? For now ignore, extensible.
          if (parsedViews && hasFilter) {
            parsedViews.filter = filter;
          } else if (parsedViews && !hasFilter && Object.keys(rawFilter).length > 0) {
            // filter present but empty after stripping — keep empty? No, omit.
          }
        }
      }

      // unknown keys in views are ignored (extensible)
    }
  }

  // statusBar — optional
  let parsedStatusBar: LayoutStatusBar | undefined;
  const rawStatusBar = input['statusBar'];
  if (rawStatusBar !== undefined) {
    if (!isRecord(rawStatusBar)) {
      errors.push('statusBar: must be an object');
    } else {
      const rawTokens = rawStatusBar['tokens'];
      if (rawTokens === undefined) {
        errors.push('statusBar.tokens: required when statusBar is present');
      } else if (!Array.isArray(rawTokens)) {
        errors.push('statusBar.tokens: must be string[]');
      } else {
        const tokens: string[] = [];
        rawTokens.forEach((t, i) => {
          if (typeof t !== 'string') {
            errors.push(`statusBar.tokens[${i}]: must be string`);
          } else {
            tokens.push(t);
          }
        });
        if (errors.length === 0 || tokens.length === rawTokens.length) {
          // Only assign if no token type errors, or even with errors we track but still check overall success
          parsedStatusBar = { tokens };
        }
      }
    }
  }

  if (errors.length > 0) {
    return { success: false, errors };
  }

  // At this point parsedViews must be defined (else we'd have error)
  if (!parsedViews) {
    return { success: false, errors: ['views: invalid'] };
  }

  const data: HerdrLayout = { views: parsedViews };
  if (parsedStatusBar) {
    data.statusBar = parsedStatusBar;
  }

  return { success: true, data };
}

/**
 * Zod-like safeParse — alias to validateLayout.
 */
export function safeParseLayout(input: unknown): ValidationResult {
  return validateLayout(input);
}

/**
 * Zod-like parse — throws on invalid.
 */
export function parseLayout(input: unknown): HerdrLayout {
  const res = validateLayout(input);
  if (!res.success || !res.data) {
    throw new Error(`Invalid Herdr layout: ${res.errors?.join('; ')}`);
  }
  return res.data;
}

/** Default layout used when none is stored. */
export const DEFAULT_LAYOUT: HerdrLayout = {
  views: { type: 'list' },
};

/** Deep equality helper for layouts (JSON canonical). */
export function layoutsEqual(a: HerdrLayout | null, b: HerdrLayout | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b));
}

/** Return canonical (sorted keys) form for stable diff/equality. */
export function canonicalize(layout: HerdrLayout): HerdrLayout {
  // Ensure stable JSON.stringify order: views first, then statusBar
  const out: HerdrLayout = { views: { type: layout.views.type } };
  if (layout.views.filter) {
    const f: LayoutFilter = {};
    if (layout.views.filter.space !== undefined) f.space = layout.views.filter.space;
    if (layout.views.filter.state !== undefined) f.state = layout.views.filter.state;
    if (Object.keys(f).length) out.views.filter = f;
  }
  if (layout.statusBar) {
    out.statusBar = { tokens: [...layout.statusBar.tokens] };
  }
  return out;
}

/** Pretty JSON for preview/diff. */
export function stringifyLayout(layout: HerdrLayout): string {
  return JSON.stringify(canonicalize(layout), null, 2);
}
