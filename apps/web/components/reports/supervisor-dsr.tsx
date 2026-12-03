'use client';

import { useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Download, FileText } from 'lucide-react';
import { DSR_DENOMINATIONS, dsrDisplay, type DsrBaseline, type DsrDate, type DsrDetail, type DsrForm } from '@potato-corner/shared';
import { apiClient, fetchAuthenticated } from '@/lib/api-client';
import { useBranchStore } from '@/stores/branch.store';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DsrPaperForm } from './dsr-form';

const input = 'w-full rounded-md border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const drawerFields = [...DSR_DENOMINATIONS.map((denomination) => `cash.${denomination}`), 'cash.coins'];
type Action = { action: 'check' | 'accept' | 'finalize' | 'revise' | 'open' }
  | { action: 'correct'; fields: Record<string, string>; reason: string }
  | { action: 'revert'; field: string; reason: string };

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const result = await apiClient<T>(path, init);
  if (result.error || result.data === null) {
    throw new Error(typeof result.error === 'object' ? result.error?.message ?? result.error?.code ?? 'Could not load the DSR.' : result.error ?? 'Could not load the DSR.');
  }
  return result.data;
}

function ErrorMessage({ error }: { error: Error | null }) {
  return error && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error.message}</p>;
}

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
  const targets = isDrawer ? drawerFields : field && fields[field]?.edit ? [field] : [];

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
          <option value="@drawer">Closing drawer count</option>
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

function SourceReview({ form, after }: { form: DsrForm; after: DsrBaseline }) {
  const before = form.baseline;
  const keys = new Set([...Object.keys(before.fields), ...Object.keys(after.fields)]);
  const changed = [...keys].filter((key) => JSON.stringify(before.fields[key]) !== JSON.stringify(after.fields[key]));
  const references = [...new Set([...Object.keys(before.sources.records), ...Object.keys(after.sources.records)])];
  return (
    <details open className="rounded-md border border-amber-500/50 bg-amber-500/5 p-3 text-sm">
      <summary className="cursor-pointer font-semibold">Source changes require review</summary>
      <p className="mt-2 text-muted-foreground">Compare the accepted baseline and the newly read data. Accepting the update keeps the correction history.</p>
      {before.branch.name !== after.branch.name && <p>Branch name changed from {before.branch.name} to {after.branch.name}.</p>}
      {after.blockers.map((message) => <p key={message} className="font-medium">{message}</p>)}
      <ul className="mt-2 list-inside list-disc">
        {references.filter((key) => JSON.stringify(before.sources.records[key]) !== JSON.stringify(after.sources.records[key])).map((key) => (
          <li key={key}>{key.replaceAll('_', ' ')} references changed ({before.sources.records[key]?.length ?? 0} → {after.sources.records[key]?.length ?? 0})</li>
        ))}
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
  const [pdfError, setPdfError] = useState<Error | null>(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [checked, setChecked] = useState(false);

  const mutation = useMutation({
    mutationFn: (action: Action) => post(action, detail?.sequence),
    onSuccess: (result, action) => {
      queryClient.setQueryData(key, result);
      void queryClient.invalidateQueries({ queryKey: ['supervisor-dsr-dates', branchId] });
      setChecked(action.action === 'check' && !result.sourceReview);
    },
  });
  const versionQuery = useQuery({ queryKey: [...key, 'finalized', version], queryFn: () => request<DsrForm>(`${path}/versions/${version}`), enabled: version !== null, retry: false });
  const form = version === null ? detail?.form : versionQuery.data;

  async function exportPdf(download: boolean) {
    if (!form?.finalizedAt) return;
    setPdfError(null);
    const target = download ? null : window.open('', '_blank');
    if (!download && !target) {
      setPdfError(new Error('Allow pop-ups to open the PDF in a new tab.'));
      return;
    }
    if (target) target.opener = null;
    setPdfBusy(true);
    try {
      const response = await fetchAuthenticated(`${path}/versions/${form.version}/pdf`);
      if (!response.ok || !response.headers.get('content-type')?.includes('application/pdf')) throw new Error('Could not export this finalized PDF. Try again.');
      const url = URL.createObjectURL(await response.blob());
      if (target) target.location.replace(url);
      else {
        const link = document.createElement('a');
        link.href = url;
        link.download = `DSR-${date}-v${form.version}.pdf`;
        link.click();
      }
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (error) {
      target?.close();
      setPdfError(error instanceof Error ? error : new Error('Could not export the PDF.'));
    } finally {
      setPdfBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent size="wide" className="transition-none" onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus(); }}>
        <DialogHeader>
          <DialogTitle>Daily Sales Report · {date}</DialogTitle>
          <DialogDescription>{form ? `${form.finalizedAt ? 'Finalized' : 'Draft'} · Version ${form.version}` : 'Supervisor branch report'}</DialogDescription>
        </DialogHeader>
        <div className="min-w-0 space-y-4 px-4 pb-5 sm:px-6">
          {report.isPending && <p role="status" className="text-sm text-muted-foreground">Loading report…</p>}
          <ErrorMessage error={report.error ?? versionQuery.error ?? mutation.error ?? pdfError} />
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
                  <Button variant="outline" disabled={pdfBusy} onClick={() => void exportPdf(false)}>Open PDF</Button>
                  <Button variant="outline" disabled={pdfBusy} onClick={() => void exportPdf(true)}><Download className="mr-2 h-4 w-4" /> Download PDF</Button>
                  {version === null && <Button disabled={mutation.isPending} onClick={() => mutation.mutate({ action: 'revise' })}>Start new version</Button>}
                </>}
                {version === null && !detail.form.finalizedAt && <>
                  <Button variant="outline" disabled={mutation.isPending} onClick={() => mutation.mutate({ action: 'check' })}>Check for source changes</Button>
                  {detail.sourceReview && <Button variant="outline" disabled={mutation.isPending} onClick={() => mutation.mutate({ action: 'accept' })}>Accept reviewed sources</Button>}
                  <Button disabled={mutation.isPending || detail.blockers.length > 0} onClick={() => mutation.mutate({ action: 'finalize' })}>Finalize version {detail.form.version}</Button>
                </>}
                {mutation.error && <Button variant="outline" onClick={() => { mutation.reset(); void report.refetch(); }}>Reload report</Button>}
              </div>
              {checked && version === null && <p role="status" className="text-sm text-muted-foreground">The accepted sources are current.</p>}
              {version !== null && versionQuery.isPending && <p role="status" className="text-sm text-muted-foreground">Loading finalized version…</p>}
              {form && <DsrPaperForm form={form} />}
              {version === null && detail.sourceReview && <SourceReview form={detail.form} after={detail.sourceReview} />}
              {version === null && !detail.form.finalizedAt && (
                <section className="space-y-3 rounded-md border p-4" aria-label="Report corrections">
                  <h3 className="font-semibold">Report-only corrections</h3>
                  <p className="text-sm text-muted-foreground">The accepted baseline was generated {new Date(detail.form.baseline.generatedAt).toLocaleString('en-PH', { timeZone: 'Asia/Manila' })} in Manila time.</p>
                  <CorrectionForm key={detail.sequence} detail={detail} busy={mutation.isPending} save={(action) => mutation.mutate(action)} />
                  {detail.blockers.length > 0 && <details open className="rounded-md bg-muted p-3 text-sm">
                    <summary className="cursor-pointer font-semibold">Required before finalization ({detail.blockers.length})</summary>
                    <ul className="mt-2 list-inside list-disc space-y-1">{detail.blockers.map((message, index) => <li key={index}>{message}</li>)}</ul>
                  </details>}
                </section>
              )}
              {detail.corrections.some((entry) => entry.version <= (form?.version ?? 0)) && (
                <details className="rounded-md border p-3 text-sm">
                  <summary className="cursor-pointer font-semibold">Correction history</summary>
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
  const opener = useRef<HTMLButtonElement | null>(null);
  const before = pages.at(-1);
  const list = useQuery({
    queryKey: ['supervisor-dsr-dates', branchId, before],
    queryFn: () => request<{ dates: DsrDate[]; nextBefore: string | null }>(`/api/dsr/${branchId}${before ? `?before=${before}` : ''}`),
    retry: false,
  });

  return (
    <section className="max-w-4xl space-y-4">
      <header className="space-y-1">
        <h1 className="text-2xl font-semibold tracking-tight">Daily Sales Report</h1>
        <p className="text-sm text-muted-foreground">{branchName ? `${branchName} · ` : ''}Completed Manila dates with closed shifts. The POS has no separate branch day-close record.</p>
      </header>
      {list.isPending && <p role="status" className="text-sm text-muted-foreground">Loading business dates…</p>}
      <ErrorMessage error={list.error} />
      {list.isError && <Button variant="outline" onClick={() => void list.refetch()}>Try again</Button>}
      {list.data && (
        <>
          {list.data.dates.length > 0 ? (
            <ul className="divide-y overflow-hidden rounded-lg border bg-card">
              {list.data.dates.map((entry) => (
                <li key={entry.businessDate}>
                  <button type="button" className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" onClick={(event) => { opener.current = event.currentTarget; setDate(entry.businessDate); }}>
                    <FileText aria-hidden className="h-4 w-4 text-muted-foreground" />
                    <span className="flex-1 text-sm font-medium">{entry.businessDate}{!entry.closed && <span className="ml-2 text-xs text-muted-foreground">Closure evidence changed</span>}</span>
                    <span className="rounded-full border px-2.5 py-1 text-xs">{entry.status}{entry.version ? ` · v${entry.version}` : ''}</span>
                    <ChevronRight aria-hidden className="h-4 w-4 text-muted-foreground" />
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className="rounded-lg border p-5 text-sm text-muted-foreground">No completed dates with closed shifts are available.</p>}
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
