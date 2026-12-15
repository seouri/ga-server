// merge_records (both transports): two stored copies of one record become one, after the person confirms. The engine is src/merge.ts.
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Resource } from '@medplum/fhirtypes';
import { z } from 'zod';
import { GaError } from '../config.ts';
import { CONFIRM_ON_PAGE, preview, previewLink, takeConfirmed } from '../confirm.ts';
import { mergeRecords, planMerge } from '../merge.ts';
import { date, name, source, value } from '../merge-cli.ts';
import { fail, text, type ToolDeps } from '../mcp.ts';

const REF = z.string().regex(/^[A-Z][A-Za-z]+\/[\w.-]+$/);

export function registerMergeTools(server: McpServer, deps: ToolDeps): void {
  const { client, remote } = deps;
  const side = (ref: string, r: Resource) => ({ ref, date: date(r), name: name(r), value: value(r), source: source(r) });

  server.registerTool(
    'merge_records',
    {
      description:
        'Merge two stored copies of one record (for example a result flagged possible-duplicate) into one: it keeps both sources\' identifiers, moves references to the kept record and keeps the deleted copy in a log. ' +
        'keep and drop: refs as Type/id; check first that both are the same event (same test, value and day). ' +
        (remote
          ? `${CONFIRM_ON_PAGE} `
          : 'Two steps: call without confirm to get a preview and a confirm code; show it to the user, and only after they agree call again with the same arguments plus confirm. ') +
        'GA already merges same-number lab results from two hospital feeds itself.',
      inputSchema: { keep: REF, drop: REF, ...(!remote && { confirm: z.string().optional() }) },
      annotations: { destructiveHint: true },
    },
    async ({ confirm, ...a }) => {
      const by = remote?.clientName ?? 'ga-server';
      const run = () => mergeRecords(client, a.keep, a.drop, by, { lockDir: deps.lockDir });
      try {
        if (confirm) {
          const prev = takeConfirmed<typeof a>('merge', confirm);
          if (JSON.stringify(prev) !== JSON.stringify(a)) throw new GaError('arguments changed since the preview; ask for a new preview');
          await run();
          return text({ merged: a.drop, into: a.keep });
        }
        const { keep, drop, merged } = await planMerge(client, a.keep, a.drop);
        const view = { keep: side(a.keep, keep), drop: side(a.drop, drop), result: { date: date(merged), value: value(merged) } };
        if (!remote) return text({ ...view, ...preview('merge', a) });
        const page = async () => (await run(), { done: `Merged ${a.drop} into ${a.keep}.` });
        return text({ ...view, ...previewLink(remote.publicUrl, { title: 'Merge two copies of one record', view, run: page }) });
      } catch (e) {
        return fail(e);
      }
    },
  );
}
