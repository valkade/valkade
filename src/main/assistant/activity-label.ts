import type { LlmStatus } from '../../shared';
import { condenseToolTrailText, toolPillLabel, toolTargetFromRunningDetail, toolTrailStatusStreamTag } from '../../shared';

/** Pill verbs as something being done now. A verb without an entry reads "Using …". */
const PRESENT: Readonly<Record<string, string>> = {
  Read: 'Reading',
  'Read staged': 'Reading',
  'Read plan': 'Reading the plan',
  'Read page': 'Reading the page',
  'View image': 'Looking at',
  List: 'Listing',
  Outline: 'Outlining',
  Search: 'Searching for',
  'Semantic search': 'Searching for',
  'Web search': 'Searching the web for',
  'Tool search': 'Looking for tools',
  Fetch: 'Fetching',
  'Open page': 'Opening',
  'Screenshot page': 'Taking a screenshot',
  Write: 'Writing',
  Edit: 'Editing',
  'Edit notebook': 'Editing',
  Format: 'Formatting',
  Rename: 'Renaming',
  Stage: 'Editing',
  Delete: 'Deleting',
  Copy: 'Copying',
  Wait: 'Waiting for',
  Diagnostics: 'Checking for problems in',
  Definition: 'Finding the definition in',
  References: 'Finding references in',
  Verification: 'Checking the changes',
  'Sub-agent': 'Starting sub-agent',
  'Start agent': 'Starting',
  'Message agent': 'Messaging',
  'Stop agent': 'Stopping',
  'Check agents': 'Checking on the agents',
  'Search memory': 'Remembering',
  Remember: 'Making a note',
  Forget: 'Forgetting something',
};

/** A lead with nothing to do itself. */
export const WAITING_FOR_TEAM = 'Waiting for its team';

/** "Reading src/format.ts" for a running tool status. */
export function activityLabel(status: LlmStatus): string {
  if (/^(?:mcp__valkade__)?wait_for_agents$/i.test(status.label) || status.label === 'Wait for agents') {
    // Not whom: the names it started waiting for go out of date as they finish.
    return WAITING_FOR_TEAM;
  }
  const { verb, target } = toolPillLabel(
    {
      streamTag: toolTrailStatusStreamTag(status.id),
      label: status.label,
      text: status.detail ?? '',
      toolChainState: 'running',
      toolTarget: status.subagent?.name ?? toolTargetFromRunningDetail(status.detail ?? ''),
    },
    true,
  );
  // Live verbs ("Running", "Compacting context") are already in the present.
  const doing = PRESENT[verb] ?? (/^\w+ing\b/.test(verb) ? verb : `Using ${verb.toLowerCase()}`);
  const what = condenseToolTrailText(target, 80);
  return what ? `${doing} ${what}` : doing.replace(/ (?:for|in|at)$/, '');
}
