'use client';

import { useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, FileText } from 'lucide-react';
import { DSR_DENOMINATIONS, DSR_SECTIONS, compareDsrEvidence, dsrDisplay, type DsrBaseline, type DsrDate, type DsrDetail, type DsrForm, type DsrSection, type DsrSourceStatus } from '@potato-corner/shared';
import { DsrPdfButtons, ErrorMessage, request } from './dsr-client';
import { useBranchStore } from '@/stores/branch.store';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DsrPaperForm } from './dsr-form';

const input = 'w-full rounded-md border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const drawerFields = [...DSR_DENOMINATIONS.map((denomination) => `cash.${denomination}`), 'cash.coins'];
type Action = { action: 'check' | 'accept' | 'finalize' | 'revise' | 'open' }
  | { action: 'correct'; fields: Record<string, string>; reason: string }
  | { action: 'revert'; field: string; reason: string }
  | { action: 'exclude' | 'restore'; rowId: string; reason: string }
  | { action: 'manual'; section: DsrSection; name: string; unit: string; quantity: string; reason: string };

function CorrectionForm({ detail, busy, save }: { detail: DsrDetail; busy: boolean; save: (action: Action) => void }) {
  const [field, setField] = useState('');
  const { fields } = detail.form.baseline;
  const { values, correctedFields } = detail.form;
  const editable = Object.entries(fields).filter(([key, metadata]) => metadata.edit && !drawerFields.includes(key));
  const active = new Map<string, (typeof detail.corrections)[number]>();
  for (const correction of detail.corrections) {
    if (correction.reverted) active.delete(correction.field);
    else active.set(correction.field, correction);
  }
  const isDrawer = field === '@drawer';
  const editableDrawer = drawerFields.filter((key) => fields[key]?.edit);
  const targets = isDrawer ? editableDrawer : field && fields[field]?.edit ? [field] : [];

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const reason = String(data.get('reason') ?? '').trim();
    if (!reason) return;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    if (submitter?.getAttribute('value') === 'revert') {
      save({ action: 'revert', field, reason });
      return;
    }
    const changes = Object.fromEntries(targets.map((key) => [key, String(data.get(key) ?? '').trim()]).filter(([, value]) => value));
    if (Object.keys(changes).length) save({ action: 'correct', fields: changes, reason });
  }

  return (
    <form className="space-y-3" onSubmit={submit}>
      <label className="block space-y-1 text-sm font-medium">
        <span>Report field</span>
        <select className={input} value={field} onChange={(event) => setField(event.target.value)}>
          <option value="">Choose a field</option>
          {editableDrawer.length > 0 && <option value="@drawer">Closing drawer count</option>}
          {editable.map(([key, metadata]) => <option value={key} key={key}>{metadata.label}{active.has(key) ? ' · corrected' : ''}</option>)}
          {[...active.values()].filter((entry) => drawerFields.includes(entry.field) || !Object.hasOwn(fields, entry.field)).map((entry) => <option value={entry.field} key={entry.field}>{entry.label} · corrected</option>)}
        </select>
      </label>
      {field && (
        <fieldset key={field} className="space-y-3" disabled={busy}>
          <div className={isDrawer ? 'grid grid-cols-2 gap-2 sm:grid-cols-5' : 'max-w-md'}>
            {targets.map((key) => {
              const metadata = fields[key];
              if (!metadata) return null;
              return (
                <label key={key} className="block space-y-1 text-sm">
                  <span className="font-medium">{isDrawer ? metadata.label : 'Corrected value'}</span>
                  <input className={input} name={key} maxLength={metadata.edit === 'text' ? 120 : 16} inputMode={metadata.edit === 'text' ? 'text' : metadata.edit === 'count' ? 'numeric' : 'decimal'} defaultValue={values[key] ?? ''} placeholder={metadata.edit === 'text' && !key.endsWith('.name') ? 'HH:mm or YYYY-MM-DD HH:mm' : undefined} />
                  {!isDrawer && <span className="block text-xs text-muted-foreground">Original {dsrDisplay(metadata.value)}{metadata.value == null && metadata.note ? ` · ${metadata.note}` : ''}{correctedFields.includes(key) ? ` · Current ${dsrDisplay(values[key])}` : ''}</span>}
                </label>
              );
            })}
          </div>
          {isDrawer && <p className="text-xs text-muted-foreground">Enter the verified closing count. Enter 0 for denominations with no pieces.</p>}
          <label className="block space-y-1 text-sm font-medium">
            <span>Correction reason</span>
            <textarea className={input} name="reason" rows={2} maxLength={500} required />
          </label>
          <div className="flex flex-wrap gap-2">
            {targets.length > 0 && <Button type="submit">Save correction</Button>}
            {!isDrawer && active.has(field) && <Button type="submit" value="revert" variant="outline">Revert correction</Button>}
          </div>
        </fieldset>
      )}
    </form>
  );
}

function RowEditor({ form, busy, save }: { form: DsrForm; busy: boolean; save: (action: Action) => void }) {
  const [rowId, setRowId] = useState('');
  const excluded = form.excludedRows ?? [];
  const included = form.rows ?? form.baseline.rows;
  const restoring = excluded.some((row) => row.id === rowId);
  return <div className="space-y-3 border-t pt-3">
    <form className="grid gap-2 sm:grid-cols-2" onSubmit={(event) => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      save({ action: restoring ? 'restore' : 'exclude', rowId, reason: String(data.get('reason') ?? '') });
    }}>
      <label className="text-sm">Report row
        <select className={input} required value={rowId} onChange={(event) => setRowId(event.target.value)}>
          <option value="">Choose a row</option>
          {included.map((row) => <option key={row.id} value={row.id}>{row.name} · {row.section} · {row.unit}{row.detail ? ` · ${row.detail}` : ''} · {row.id.slice(-8)}</option>)}
          {excluded.map((row) => <option key={row.id} value={row.id}>{row.name} · Excluded · {row.id.slice(-8)}</option>)}
        </select>
      </label>
      <label className="text-sm">Row change reason<input className={input} name="reason" maxLength={500} required /></label>
      <Button type="submit" disabled={busy || !rowId} variant="outline">{restoring ? 'Restore row' : 'Exclude from DSR'}</Button>
    </form>
    <details className="rounded-md border p-3">
      <summary className="cursor-pointer text-sm font-semibold">Add manual report-only row</summary>
      <form className="mt-2 grid gap-2 sm:grid-cols-2" onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        save({ action: 'manual', section: String(data.get('section')) as DsrSection, name: String(data.get('name')),
          unit: String(data.get('unit')), quantity: String(data.get('quantity')), reason: String(data.get('reason')) });
      }}>
        <label className="text-sm">Paper section<select className={input} name="section" required>{DSR_SECTIONS.map((section) => <option key={section}>{section}</option>)}</select></label>
        <label className="text-sm">Particular<input className={input} name="name" maxLength={100} required /></label>
        <label className="text-sm">Unit<input className={input} name="unit" maxLength={20} required /></label>
        <label className="text-sm">Reported quantity<input className={input} inputMode="decimal" name="quantity" pattern="[0-9]{1,7}(\.[0-9]{1,3})?" required /></label>
        <label className="text-sm sm:col-span-2">Manual row reason<input className={input} name="reason" maxLength={500} required /></label>
        <Button type="submit" disabled={busy}>Add manual row</Button>
      </form>
    </details>
  </div>;
}

function SourceReview({ form, after }: { form: DsrForm; after: DsrBaseline }) {
  const before = form.baseline;
  const keys = new Set([...Object.keys(before.fields), ...Object.keys(after.fields)]);
  const changed = [...keys].filter((key) => JSON.stringify(before.fields[key]) !== JSON.stringify(after.fields[key]));
  const changes = compareDsrEvidence(before, after).changes;
  return (
    <details open className="rounded-md border border-amber-500/50 bg-amber-500/5 p-3 text-sm">
      <summary className="cursor-pointer font-semibold">Source changes require review</summary>
      <p className="mt-2 text-muted-foreground">Compare the accepted baseline and the newly read data. Accepting the update keeps the correction history.</p>
      {before.branch.name !== after.branch.name && <p>Branch name changed from {before.branch.name} to {after.branch.name}.</p>}
      {after.blockers.map((message) => <p key={message} className="font-medium">{message}</p>)}
      <ul className="mt-2 max-h-60 overflow-y-auto break-words list-inside list-disc">
        {Object.entries(changes).flatMap(([kind, entries]) => entries.map((entry) => (
          <li key={`${kind}.${entry.source}.${entry.id}`}>
            {kind} · {entry.source.replaceAll('_', ' ')} · {entry.label} · {entry.id}
          </li>
        )))}
        {changed.map((key) => <li key={key}>{after.fields[key]?.label ?? before.fields[key]?.label} · {before.fields[key] ? dsrDisplay(before.fields[key].value) : 'Absent'} → {after.fields[key] ? dsrDisplay(after.fields[key].value) : 'Absent'}{form.correctedFields.includes(key) ? ` · Applied correction ${dsrDisplay(form.values[key])}` : ''}</li>)}
      </ul>
      {!changed.length && <p className="mt-2">Source record details changed with no difference in the displayed input values.</p>}
    </details>
  );
}

function DsrDialog({ branchId, date, close, returnFocus }: { branchId: string; date: string; close: () => void; returnFocus: () => void }) {
  const path = `/api/dsr/${branchId}/${date}`;
  const queryClient = useQueryClient();
  const key = ['supervisor-dsr', branchId, date];
  const post = (action: Action, sequence?: number) => request<DsrDetail>(path, { method: 'POST', body: JSON.stringify({ ...action, sequence }) });
  const report = useQuery({
    queryKey: key,
    queryFn: async () => {
      const result = await post({ action: 'open' });
      void queryClient.invalidateQueries({ queryKey: ['supervisor-dsr-dates', branchId] });
      return result;
    },
    retry: false,
    refetchOnWindowFocus: false,
  });
  const detail = report.data;
  const [version, setVersion] = useState<number | null>(null);
  const statusKey = [...key, 'source-status'];
  const live = useQuery({ queryKey: statusKey, queryFn: () => request<DsrSourceStatus>(`${path}/source-status`),
    enabled: Boolean(detail), refetchInterval: 30_000, retry: false });

  const mutation = useMutation({
    mutationFn: (action: Action) => post(action, detail?.sequence),
    onSuccess: (result) => {
      queryClient.setQueryData(key, result);
      void queryClient.invalidateQueries({ queryKey: ['supervisor-dsr-dates', branchId] });
      void queryClient.invalidateQueries({ queryKey: statusKey });
    },
  });
  const versionQuery = useQuery({ queryKey: [...key, 'finalized', version], queryFn: () => request<DsrForm>(`${path}/versions/${version}`), enabled: version !== null, retry: false });
  const form = version === null ? detail?.form : versionQuery.data;


  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent size="wide" className="transition-none" onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus(); }}>
        <DialogHeader>
          <DialogTitle>Daily Sales Report · {date}</DialogTitle>
          <DialogDescription>{form ? `${form.finalizedAt ? 'Finalized' : 'Draft'} · Version ${form.version}` : 'Supervisor branch report'}</DialogDescription>
        </DialogHeader>
        <div className="min-w-0 space-y-4 px-4 pb-5 sm:px-6">
          {report.isPending && <p role="status" className="text-sm text-muted-foreground">Loading report…</p>}
          <ErrorMessage error={report.error ?? versionQuery.error ?? mutation.error} />
          {report.isError && <Button variant="outline" onClick={() => void report.refetch()}>Try again</Button>}
          {detail && (
            <>
              <div className="flex flex-wrap items-end gap-2">
                {detail.versions.length > 0 && (
                  <label className="mr-auto block space-y-1 text-sm font-medium">
                    <span>Report version</span>
                    <select className={input} value={version ?? 'current'} onChange={(event) => setVersion(event.target.value === 'current' ? null : Number(event.target.value))}>
                      <option value="current">Current · v{detail.form.version}</option>
                      {detail.versions.filter((entry) => entry.version !== detail.form.version).map((entry) => <option key={entry.version} value={entry.version}>Finalized · v{entry.version}</option>)}
                    </select>
                  </label>
                )}
                {form?.finalizedAt && <>
                  <DsrPdfButtons path={path} date={date} version={form.version} />
                  {version === null && <Button disabled={mutation.isPending} onClick={() => mutation.mutate({ action: 'revise' })}>Start new version</Button>}
                </>}
                {version === null && !detail.form.finalizedAt && <>
                  <Button variant="outline" disabled={mutation.isPending} onClick={() => mutation.mutate({ action: 'check' })}>Check for source changes</Button>
                  {detail.sourceReview && <Button variant="outline" disabled={mutation.isPending} onClick={() => mutation.mutate({ action: 'accept' })}>Accept reviewed sources</Button>}
                  <Button disabled={mutation.isPending || detail.blockers.length > 0} onClick={() => mutation.mutate({ action: 'finalize' })}>Finalize version {detail.form.version}</Button>
                </>}
                {mutation.error && <Button variant="outline" onClick={() => { mutation.reset(); void report.refetch(); }}>Reload report</Button>}
              </div>
              {version === null && live.data && (
                <p role="status" className="text-sm text-muted-foreground">
                  {live.data.changed && detail.form.finalizedAt && (detail.form.baseline.evidence
                    ? 'New records available. Start a revision to review them.' : 'Source coverage changed. Start a revision to review it.')}
                  {live.data.changed && !detail.form.finalizedAt && 'Source changes available. Check for source changes to review them.'}
                  {!live.data.changed && 'The accepted sources are current.'}
                  {' Last checked '}{new Date(live.data.checkedAt).toLocaleString('en-PH', { timeZone: 'Asia/Manila' })}
                </p>
              )}
              {version === null && live.isError && <ErrorMessage error={live.error} />}
              {version !== null && versionQuery.isPending && <p role="status" className="text-sm text-muted-foreground">Loading finalized version…</p>}
              {form && <DsrPaperForm form={form} />}
              {version === null && detail.sourceReview && <SourceReview form={detail.form} after={detail.sourceReview} />}
              {version === null && !detail.form.finalizedAt && (
                <section className="space-y-3 rounded-md border p-4" aria-label="Report corrections">
                  <h3 className="font-semibold">Report-only corrections</h3>
                  <p className="text-sm text-muted-foreground">The accepted baseline was generated {new Date(detail.form.baseline.generatedAt).toLocaleString('en-PH', { timeZone: 'Asia/Manila' })} in Manila time.</p>
                  <CorrectionForm key={detail.sequence} detail={detail} busy={mutation.isPending} save={(action) => mutation.mutate(action)} />
                  <RowEditor key={`rows.${detail.sequence}`} form={detail.form} busy={mutation.isPending} save={(action) => mutation.mutate(action)} />
                  {detail.blockers.length > 0 && <details open className="rounded-md bg-muted p-3 text-sm">
                    <summary className="cursor-pointer font-semibold">Required before finalization ({detail.blockers.length})</summary>
                    <ul className="mt-2 list-inside list-disc space-y-1">{detail.blockers.map((message, index) => <li key={index}>{message}</li>)}</ul>
                  </details>}
                </section>
              )}
              {form?.excludedRows?.length ? <details className="rounded-md border p-3 text-sm">
                <summary>Show Excluded Rows ({form.excludedRows.length})</summary>
                <ul className="mt-2 list-inside list-disc">{form.excludedRows.map((row) => <li key={row.id}>{row.name} · {row.section} · {row.unit}</li>)}</ul>
              </details> : null}
              {form?.baseline.evidence?.length ? <details className="rounded-md border p-3 text-sm">
                <summary>Source evidence ({form.baseline.evidence.length})</summary>
                <ul className="mt-2 max-h-60 divide-y overflow-y-auto break-words">
                  {form.baseline.evidence.map((entry) => <li key={`${entry.source}.${entry.id}`} className="py-1">
                    {entry.label} · {entry.source.replaceAll('_', ' ')} · {entry.id}{entry.actor ? ` · ${entry.actor.name ?? entry.actor.id}` : ''}
                  </li>)}
                </ul>
              </details> : null}
              {detail.rowChanges?.some((entry) => entry.version <= (form?.version ?? 0)) && (
                <details className="rounded-md border p-3 text-sm">
                  <summary>Row change history</summary>
                  <ul className="mt-2 divide-y">{detail.rowChanges.filter((entry) => entry.version <= (form?.version ?? 0)).map((entry) => (
                    <li key={entry.sequence} className="py-2">
                      <p>{entry.row.name} · {entry.before} → {entry.after} · {entry.reason}</p>
                      <p className="text-muted-foreground">{entry.actorName} · v{entry.version} · {new Date(entry.createdAt).toLocaleString('en-PH', { timeZone: 'Asia/Manila' })}</p>
                    </li>
                  ))}</ul>
                </details>
              )}
              {detail.corrections.some((entry) => entry.version <= (form?.version ?? 0)) && (
                <details className="rounded-md border p-3 text-sm">
                  <summary className="cursor-pointer font-semibold">View Corrections</summary>
                  <ul className="mt-2 divide-y">
                    {detail.corrections.filter((entry) => entry.version <= (form?.version ?? 0)).reverse().map((entry) => (
                      <li key={`${entry.sequence}.${entry.field}`} className="py-2">
                        <p className="font-medium">{entry.label} · {dsrDisplay(entry.previous)} → {dsrDisplay(entry.value)}{entry.reverted ? ' · Reverted' : ''}</p>
                        <p>{entry.reason}</p>
                        <p className="text-muted-foreground">Baseline {dsrDisplay(entry.original)} · {entry.actorName} · v{entry.version} · {new Date(entry.createdAt).toLocaleString('en-PH', { timeZone: 'Asia/Manila' })}</p>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function BranchDsr({ branchId, branchName }: { branchId: string; branchName?: string }) {
  const [date, setDate] = useState<string | null>(null);
  const [pages, setPages] = useState<string[]>([]);
  const [on, setOn] = useState('');
  const opener = useRef<HTMLButtonElement | null>(null);
  const before = pages.at(-1);
  const list = useQuery({
    queryKey: ['supervisor-dsr-dates', branchId, before, on],
    queryFn: () => request<{ dates: DsrDate[]; nextBefore: string | null }>(`/api/dsr/${branchId}${on ? `?on=${on}` : before ? `?before=${before}` : ''}`),
    retry: false,
  });

  return (
    <section className="max-w-4xl space-y-4">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Daily Sales Report</h1>
        <p className="text-sm text-muted-foreground">{branchName ? `${branchName} · ` : ''}Asia/Manila dates with recorded activity or a saved report.</p>
      </header>
      <label className="block max-w-56 text-sm font-medium">Business date
        <input type="date" className={input} value={on} onChange={(event) => { setOn(event.target.value); setPages([]); }} />
      </label>
      {list.isPending && <p role="status" className="text-sm text-muted-foreground">Loading business dates…</p>}
      <ErrorMessage error={list.error} />
      {list.isError && <Button variant="outline" onClick={() => void list.refetch()}>Try again</Button>}
      {list.data && (
        <>
          {list.data.dates.length > 0 ? (
            <ul className="divide-y overflow-hidden rounded-lg border bg-card">
              {list.data.dates.map((entry) => (
                <li key={entry.businessDate}>
                  <button type="button" disabled={entry.status === 'No Activity'} className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" onClick={(event) => { opener.current = event.currentTarget; setDate(entry.businessDate); }}>
                    <FileText aria-hidden className="h-4 w-4 text-muted-foreground" />
                    <span className="flex-1 text-sm font-medium">{entry.businessDate}</span>
                    <span className="rounded-full border px-2.5 py-1 text-xs">{entry.status}{entry.version ? ` · v${entry.version}` : ''}</span>
                    <ChevronRight aria-hidden className="h-4 w-4 text-muted-foreground" />
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className="rounded-lg border p-5 text-sm text-muted-foreground">No supported dates were found.</p>}
          {(pages.length > 0 || list.data.nextBefore) && <nav className="flex gap-2" aria-label="DSR date pages">
            <Button variant="outline" disabled={!pages.length} onClick={() => setPages((previous) => previous.slice(0, -1))}>Newer dates</Button>
            <Button variant="outline" disabled={!list.data.nextBefore} onClick={() => { if (list.data.nextBefore) setPages([...pages, list.data.nextBefore]); }}>Older dates</Button>
          </nav>}
        </>
      )}
      {date && <DsrDialog key={date} branchId={branchId} date={date} close={() => setDate(null)} returnFocus={() => opener.current?.focus()} />}
    </section>
  );
}

export function SupervisorDsr() {
  const branchId = useBranchStore((state) => state.activeBranchId);
  const branch = useBranchStore((state) => state.activeBranch);
  if (!branchId) return <p className="rounded-lg border p-5 text-sm text-muted-foreground">Select an assigned branch to view its Daily Sales Reports.</p>;
  return <BranchDsr key={branchId} branchId={branchId} branchName={branch?.name} />;
}
