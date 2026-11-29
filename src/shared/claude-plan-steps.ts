/**
 * Pull the step list out of a Claude Code plan (`ExitPlanMode` markdown) for ValkAde's plan card and dock.
 *
 * Plans have no fixed shape, so this is a heuristic: a steps-like section's numbered list (or its
 * sub-headings) wins, then `### Step N` / `### N.` headings anywhere, then the plan's own sections
 * (minus context / files / verification), then the first numbered list outside those. No match
 * returns `[]` and the card shows the markdown only.
 */

const MAX_STEPS = 30;
const MAX_STEP_CHARS = 160;

/** Headings (below the title) that name the plan's work list: they start with one of these. */
const STEPS_HEADING =
  /^(?:the\s+)?(?:implementation(?:\s+(?:steps|plan|order))?|steps?|approach|plan|proposed changes|changes|tasks|phases?|work(?:\s+plan)?|order of work|execution(?:\s+plan)?)\b/i;
/** Headings whose lists are not steps (background, checks, risks, file inventories). */
const SKIP_HEADING =
  /\b(context|background|verification|verify|testing|tests?|risks?|questions?|notes?|summary|files?|out of scope|overview|goals?|assumptions?|why)\b/i;
/** `Step 2 —` / `Step 2:` / `2.` prefixes; a bare leading number stays (it may be part of the step). */
const NUMBERED_HEADING = /^step\s+\d+\s*[.):\-–—]?\s*|^\d+[.):]\s+/i;

interface Section {
  level: number;
  title: string;
  ordered: string[];
  bullets: string[];
  /** Direct sub-headings (one level down) with their titles. */
  children: string[];
}

function cleanStep(raw: string): string {
  const text = raw
    .replace(/\*\*|__/g, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(NUMBERED_HEADING, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > MAX_STEP_CHARS ? `${text.slice(0, MAX_STEP_CHARS - 1).trimEnd()}…` : text;
}

function parseSections(markdown: string): Section[] {
  const sections: Section[] = [{ level: 0, title: '', ordered: [], bullets: [], children: [] }];
  const stack: Section[] = [sections[0]!];
  let fence: string | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const fenceMatch = /^\s*(```|~~~)/.exec(line);
    if (fenceMatch) {
      fence = fence === null ? fenceMatch[1]! : fence === fenceMatch[1] ? null : fence;
      continue;
    }
    if (fence !== null) {
      continue;
    }
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      const section: Section = {
        level: heading[1]!.length,
        title: heading[2]!.trim(),
        ordered: [],
        bullets: [],
        children: [],
      };
      while (stack.length > 1 && stack[stack.length - 1]!.level >= section.level) {
        stack.pop();
      }
      stack[stack.length - 1]!.children.push(section.title);
      stack.push(section);
      sections.push(section);
      continue;
    }
    // Top-level list items only: nested items are details of the step above them.
    const ordered = /^\d+[.)]\s+(.+)$/.exec(line);
    if (ordered) {
      stack[stack.length - 1]!.ordered.push(ordered[1]!);
      continue;
    }
    const bullet = /^[-*+]\s+(?!\[[ xX]\]\s*$)(.+)$/.exec(line);
    if (bullet) {
      stack[stack.length - 1]!.bullets.push(bullet[1]!);
    }
  }
  return sections;
}

function finish(items: readonly string[]): string[] {
  return items.map(cleanStep).filter(Boolean).slice(0, MAX_STEPS);
}

/** Ordered step texts from a Claude Code plan's markdown (empty when none can be found). */
export function claudePlanSteps(markdown: string): string[] {
  const plan = (markdown ?? '').trim();
  if (!plan) {
    return [];
  }
  const sections = parseSections(plan);
  const isStepsSection = (s: Section): boolean =>
    s.level >= 2 && STEPS_HEADING.test(s.title) && !SKIP_HEADING.test(s.title);
  const workChildren = (s: Section): string[] => s.children.filter((title) => !SKIP_HEADING.test(title));

  for (const section of sections.filter(isStepsSection)) {
    if (section.ordered.length >= 2) return finish(section.ordered);
    if (workChildren(section).length >= 2) return finish(workChildren(section));
    if (section.bullets.length >= 2) return finish(section.bullets);
  }

  const numberedHeadings = sections
    .filter((s) => s.level >= 2 && /^(?:step\s+\d+|\d+[.):])/i.test(s.title))
    .map((s) => s.title);
  if (numberedHeadings.length >= 2) {
    return finish(numberedHeadings);
  }

  // A plan laid out as one section per area of work (Data model, Persistence, UI, …).
  const title = sections.find((s) => s.level === 1) ?? sections[0]!;
  if (workChildren(title).length >= 3) {
    return finish(workChildren(title));
  }

  const firstList = sections.find((s) => !SKIP_HEADING.test(s.title) && s.ordered.length >= 2);
  return firstList ? finish(firstList.ordered) : [];
}

/**
 * A plan title without its own leading "Plan" (`Plan: Rust folder view` → `Rust folder view`), for
 * places that already label it as a plan. Titles that are only "Plan" stay as they are.
 */
export function planTitleWithoutPrefix(title: string): string {
  const trimmed = (title ?? '').trim();
  const rest = trimmed.replace(/^(?:implementation\s+)?plan(?:\s*[:\-–—]\s*|\s+(?:for|to)\s+)/i, '').trim();
  if (!rest || rest === trimmed) {
    return trimmed;
  }
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}
