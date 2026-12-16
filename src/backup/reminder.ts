// "By the way" reminder to download a backup, on a one-container (Render) install only: nothing else holds a copy of the record outside the host.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MedplumClient } from '@medplum/core';
import type { Basic } from '@medplum/fhirtypes';
import { searchAll } from '../labs.ts';
import { newestReminders, REMINDER, X } from '../maintenance.ts';
import { addDays } from '../vaccines.ts';

const STALE_DAYS = 30, HOLD_DAYS = 14;

export async function backupReminder(client: MedplumClient, patientId: string, gaDir: string, publicUrl: string | undefined, now: Date, env: Record<string, string | undefined> = process.env): Promise<{ line: string; topic: 'backup' } | undefined> {
  if (env.GA_ONE_CONTAINER !== '1' || !publicUrl) return undefined; // no public address, no page to point at
  let last = NaN;
  try { last = Date.parse(JSON.parse(readFileSync(join(gaDir, 'backup.json'), 'utf8')).lastDownload); } catch { /* missing or unreadable: never downloaded */ }
  const days = Math.floor((now.getTime() - last) / 864e5);
  if (!Number.isNaN(last) && days <= STALE_DAYS) return undefined;
  const day = now.toLocaleDateString('en-CA');
  const held = newestReminders(await searchAll(client, 'Basic', { subject: `Patient/${patientId}`, code: `${REMINDER}|` }) as Basic[]).get('backup');
  const code = held?.code?.coding?.[0]?.code;
  const until = (held?.extension?.find((e) => e.url === X.until)?.valueDate ?? '').slice(0, 10);
  if ((code === 'postpone' && until > day) || (code === 'not-now' && addDays((held?.created ?? '').slice(0, 10), HOLD_DAYS) > day)) return undefined;
  const url = `${publicUrl.replace(/\/+$/, '')}/backup`;
  return { topic: 'backup', line: Number.isNaN(last)
    ? `By the way, you haven't saved a backup of your GA record off this server yet. Want to download one now? ${url}`
    : `By the way, your last GA backup download was ${days} days ago. Want to download a fresh one? ${url}` };
}
