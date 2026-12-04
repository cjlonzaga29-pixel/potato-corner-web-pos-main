'use client';

import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, FileText } from 'lucide-react';
import { dsrDisplay, dsrOverrideType, dsrSameCellValue, type DsrDate, type DsrDetail, type DsrSection, type DsrSourceStatus } from '@potato-corner/shared';
import { DsrPdfButtons, DsrWorksheetUnavailable, ErrorMessage, request, requestDsrVersion } from './dsr-client';
import { useBranchStore } from '@/stores/branch.store';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DsrPaperForm } from './dsr-form';

const input = 'w-full rounded-md border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
type Action = { action: 'check' | 'finalize' | 'revise' | 'open' }
  | { action: 'correct'; fields: Record<string, string> }
  | { action: 'revert'; field: string }
  | { action: 'exclude' | 'restore'; rowId: string }
  | { action: 'manual'; section: DsrSection | 'EXPENSES'; name: string; unit: string };

type OpenReport =
  | { kind: 'worksheet'; data: DsrDetail }
  | { kind: 'historical'; data: Pick<DsrDetail, 'form' | 'versions'> };

function DsrDialog({ branchId, date, close, returnFocus }: { branchId: string; date: string; close: () => void; returnFocus: () => void }) {
  const path = `/api/dsr/${branchId}/${date}`;
  const queryClient = useQueryClient();
  const key = ['supervisor-dsr', branchId, date];
  const post = (action: Action, sequence?: number) => request<DsrDetail>(path + '/paper', { method: 'POST', body: JSON.stringify({ ...action, sequence }) });
  const report = useQuery<OpenReport>({
    queryKey: key,
    queryFn: async () => {
      try {
        const result = await post({ action: 'open' });
        void queryClient.invalidateQueries({ queryKey: ['supervisor-dsr-dates', branchId] });
        return { kind: 'worksheet', data: result };
      } catch (error) {
        if (!(error instanceof DsrWorksheetUnavailable)) throw error;
        const published = await request<{ dates: { versions: DsrDetail['versions'] }[] }>(
          '/api/dsr/' + branchId + '/published?on=' + date,
        );
        const versions = published.dates[0]?.versions;
        const latest = versions?.[0];
        if (!versions || !latest) throw error;
        const form = await requestDsrVersion(path, latest.version);
        return { kind: 'historical', data: { form, versions } };
      }
    },
    retry: false,
    refetchOnWindowFocus: false,
  });
  const current = report.data?.data;
  const detail = report.data?.kind === 'worksheet' ? report.data.data : undefined;
  const [edits, setEdits] = useState<Record<string, string>>({});
  const isChanged = (key: string, value: string) => !dsrSameCellValue(value, detail?.form.values[key],
    dsrOverrideType(key) ?? detail?.form.baseline.fields[key]?.edit);
  const changedEdits = Object.fromEntries(Object.entries(edits).filter(([key, value]) => isChanged(key, value)));
  const hasEdits = Object.keys(changedEdits).length > 0;
  const [version, setVersion] = useState<number | null>(null);
  const statusKey = [...key, 'source-status'];
  const live = useQuery({ queryKey: statusKey, queryFn: () => request<DsrSourceStatus>(`${path}/source-status`),
    enabled: Boolean(detail), refetchInterval: 30_000, retry: false });

  const mutation = useMutation({
    mutationFn: (action: Action) => post(action, detail?.sequence),
    onSuccess: (result, action) => {
      if (action.action === 'correct') setEdits({});
      queryClient.setQueryData<OpenReport>(key, { kind: 'worksheet', data: result });
      void queryClient.invalidateQueries({ queryKey: ['supervisor-dsr-dates', branchId] });
      void queryClient.invalidateQueries({ queryKey: statusKey });
    },
  });
  const versionQuery = useQuery({ queryKey: [...key, 'finalized', version], queryFn: () => requestDsrVersion(path, version ?? 0), enabled: version !== null, retry: false });
  const form = version === null ? current?.form : versionQuery.data;
  const editing = detail && version === null && form && !form.finalizedAt;
  const lastRefresh = useRef<string | undefined>(undefined);
  const changedAt = live.data?.changed ? live.data.checkedAt : undefined;
  const baselineAt = detail?.form.baseline.generatedAt;
  const { mutate, isPending } = mutation;
  useEffect(() => {
    if (!editing || hasEdits || isPending || mutation.error || !changedAt || !baselineAt ||
      changedAt < baselineAt || lastRefresh.current === changedAt) return;
    lastRefresh.current = changedAt;
    mutate({ action: 'check' });
  }, [editing, hasEdits, isPending, changedAt, baselineAt, mutate, mutation.error]);

  function finish(key: string) {
    setEdits((current) => {
      if (!Object.hasOwn(current, key) || isChanged(key, current[key] ?? '')) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  function closeReport() {
    if (hasEdits && !window.confirm('Discard unsaved DSR edits?')) return;
    close();
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) closeReport(); }}>
      <DialogContent size="wide" className="transition-none" onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus(); }}>
        <DialogHeader>
          <DialogTitle>Daily Sales Report · {date}</DialogTitle>
          <DialogDescription>{form ? `${form.finalizedAt ? 'Finalized' : 'Draft'} · Version ${form.version}` : 'Supervisor branch report'}</DialogDescription>
        </DialogHeader>
        <div className="min-w-0 space-y-4 px-4 pb-5 sm:px-6">
          {report.isPending && <p role="status" className="text-sm text-muted-foreground">Loading report…</p>}
          <ErrorMessage error={report.error ?? versionQuery.error ?? mutation.error} />
          {report.isError && <Button variant="outline" onClick={() => void report.refetch()}>Try again</Button>}
          {current && (
            <>
              <div className="flex flex-wrap items-end gap-2">
                {current.versions.length > 0 && (
                  <label className="mr-auto block space-y-1 text-sm font-medium">
                    <span>Report version</span>
                    <select className={input} value={version ?? 'current'} disabled={hasEdits || mutation.isPending} onChange={(event) => setVersion(event.target.value === 'current' ? null : Number(event.target.value))}>
                      <option value="current">Current · v{current.form.version}</option>
                      {current.versions.filter((entry) => entry.version !== current.form.version).map((entry) => <option key={entry.version} value={entry.version}>Finalized · v{entry.version}</option>)}
                    </select>
                  </label>
                )}
                {form?.finalizedAt && <>
                  <DsrPdfButtons path={path} date={date} version={form.version} />
                  {detail && version === null && <Button disabled={mutation.isPending} onClick={() => mutation.mutate({ action: 'revise' })}>Start revision</Button>}
                </>}
                {!detail && <p role="status" className="text-sm text-muted-foreground">Editing becomes available after the worksheet API update.</p>}
                {editing && detail && <>
                  <Button variant="outline" disabled={isPending || hasEdits} onClick={() => mutate({ action: 'check' })}>Refresh source activity</Button>
                </>}
                {mutation.error && <Button variant="outline" onClick={() => { mutation.reset(); void report.refetch(); }}>Reload report</Button>}
              </div>
              {detail?.notice && version === null && <p role="status" className="text-sm">{detail.notice}</p>}
              {editing && detail?.blockers.map((message) => <p key={message} className="text-sm text-muted-foreground">{message}</p>)}
              {version === null && live.data?.changed && form?.finalizedAt && (
                <p role="status" className="text-sm text-muted-foreground">New source activity is available in a revision.</p>
              )}
              {version !== null && versionQuery.isPending && <p role="status" className="text-sm text-muted-foreground">Loading finalized version</p>}
              {form?.baseline.evidence?.length ? <details className="rounded-md border p-3 text-sm">
                <summary>Source evidence ({form.baseline.evidence.length})</summary>
                <ul className="mt-2 max-h-60 divide-y overflow-y-auto break-words">
                  {form.baseline.evidence.map((entry) => <li key={`${entry.source}.${entry.id}`} className="py-1">
                    {entry.label} · {entry.source.replaceAll('_', ' ')} · {entry.id}{entry.actor ? ` · ${entry.actor.name ?? entry.actor.id}` : ''}
                  </li>)}
                </ul>
              </details> : null}
              {detail?.rowChanges?.some((entry) => entry.version <= (form?.version ?? 0)) && (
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
              {detail?.corrections.some((entry) => entry.version <= (form?.version ?? 0)) && (
                <details className="rounded-md border p-3 text-sm">
                  <summary className="cursor-pointer font-semibold">View Corrections</summary>
                  <ul className="mt-2 divide-y">
                    {detail.corrections.filter((entry) => entry.version <= (form?.version ?? 0)).reverse().map((entry) => (
                      <li key={`${entry.sequence}.${entry.field}`} className="py-2">
                        <p className="font-medium">{entry.label} · {dsrDisplay(entry.previous)} → {dsrDisplay(entry.value)}{entry.reverted ? ' · Reverted' : ''}</p>
                        <p>{entry.override ? `Total override / Calculated ${dsrDisplay(entry.calculated)}` : entry.reason}</p>
                        {detail && editing && !hasEdits && detail.form.correctedFields.includes(entry.field) && !entry.reverted &&
                          detail.corrections.filter((item) => item.field === entry.field).at(-1) === entry &&
                          <Button size="sm" variant="link" disabled={isPending} onClick={() => mutate({ action: 'revert', field: entry.field })}>Use source or calculated value</Button>}
                        <p className="text-muted-foreground">Baseline {dsrDisplay(entry.original)} · {entry.actorName} · v{entry.version} · {new Date(entry.createdAt).toLocaleString('en-PH', { timeZone: 'Asia/Manila' })}</p>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              {form && <DsrPaperForm form={form} editor={editing ? {
                busy: isPending,
                saving: isPending && ['correct', 'finalize'].includes(mutation.variables?.action ?? ''),
                edits,
                change: (key, value) => setEdits((current) => ({ ...current, [key]: value })),
                finish,
                rowAction: (action, rowId) => mutate({ action, rowId }),
                addRow: async (section, name, unit) => mutation.mutateAsync({ action: 'manual', section, name, unit }).then(() => true, () => false),
              } : undefined} />}
            </>
          )}
        </div>
        {editing && <DialogFooter className="flex-row flex-wrap justify-end">
          {hasEdits && <Button variant="ghost" disabled={isPending} onClick={() => { setEdits({}); mutation.reset(); }}>Discard edits</Button>}
          <Button variant="outline" disabled={isPending || !hasEdits} onClick={() => mutate({ action: 'correct', fields: changedEdits })}>Save edits</Button>
          <Button disabled={isPending || hasEdits || detail.blockers.length > 0} onClick={() => mutate({ action: 'finalize' })}>Finalize Version {detail.form.version}</Button>
        </DialogFooter>}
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
        <p className="text-sm text-muted-foreground">{branchName ? `${branchName} · ` : ''}Select a Manila business date.</p>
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
                  <button type="button" className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" onClick={(event) => { opener.current = event.currentTarget; setDate(entry.businessDate); }}>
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
