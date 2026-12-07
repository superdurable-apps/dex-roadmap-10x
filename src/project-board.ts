// The GitHub Projects board (design R1): the Roadmap project in the org, with
// the README's fields. The item Flow writes it with the github connector's
// addProjectItem and setProjectItemField Steps; the schedule reads it with
// listProjectItems to spot fields edited by hand. These are the pure parts.

/** A field value: text, number, date (YYYY-MM-DD), a single-select option by name, or nothing. */
export type ProjectFieldValue =
  | { readonly text: string }
  | { readonly number: number }
  | { readonly date: string }
  | { readonly option: string }
  | { readonly clear: true };

/** The board's fields, by the names the project uses. */
export const PROJECT_FIELDS = {
  stage: "Stage",
  horizon: "Horizon",
  health: "Health",
  appetite: "Appetite",
  mvp: "MVP",
  keepMetric: "Keep metric",
  scaleCondition: "Scale condition",
  research: "Research",
  killDate: "Kill date",
} as const;

/** One board item as the schedule reads it: the issue and the shown value of each field, by field name. */
export interface ProjectItemView {
  readonly issueUrl: string;
  readonly fields: Readonly<Record<string, string>>;
}

/** The view of one listProjectItems item: text, number, date, option name or iteration title, as shown. */
export function projectItemView(item: {
  readonly url?: string;
  readonly fieldValues: readonly { readonly fieldName: string; readonly kind: string; readonly text?: string; readonly number?: number; readonly date?: string; readonly singleSelectOptionName?: string; readonly iterationTitle?: string }[] | null;
}): ProjectItemView {
  const fields: Record<string, string> = {};
  for (const value of item.fieldValues ?? []) {
    fields[value.fieldName] = value.text ?? (value.number !== undefined ? String(value.number) : undefined) ?? value.date ?? value.singleSelectOptionName ?? value.iterationTitle ?? "";
  }
  return { issueUrl: item.url ?? "", fields };
}

/** The board fields of an item's state, in the order the Flow writes them. */
export function boardFields(item: {
  readonly stage: string;
  readonly horizon?: string;
  readonly health?: string;
  readonly appetite?: string;
  readonly mvp?: string;
  readonly keepMetric?: string;
  readonly scaleCondition?: string;
  readonly researchUrl?: string;
  readonly killDate?: string;
}): readonly [string, ProjectFieldValue][] {
  const text = (value: string | undefined): ProjectFieldValue => (value ? { text: value } : { clear: true });
  return [
    [PROJECT_FIELDS.stage, { option: item.stage }],
    [PROJECT_FIELDS.horizon, item.horizon ? { option: item.horizon } : { clear: true }],
    [PROJECT_FIELDS.health, item.health ? { option: item.health } : { clear: true }],
    [PROJECT_FIELDS.appetite, text(item.appetite)],
    [PROJECT_FIELDS.mvp, text(item.mvp)],
    [PROJECT_FIELDS.keepMetric, text(item.keepMetric)],
    [PROJECT_FIELDS.scaleCondition, text(item.scaleCondition)],
    [PROJECT_FIELDS.research, text(item.researchUrl)],
    [PROJECT_FIELDS.killDate, item.killDate ? { date: item.killDate } : { clear: true }],
  ];
}

/** The text a board field should show for a value the Flow wrote; "" for a cleared field. */
export function shownValue(value: ProjectFieldValue): string {
  if ("text" in value) return value.text;
  if ("number" in value) return String(value.number);
  if ("date" in value) return value.date;
  if ("option" in value) return value.option;
  return "";
}
