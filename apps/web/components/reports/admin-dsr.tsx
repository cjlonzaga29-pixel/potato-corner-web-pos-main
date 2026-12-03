'use client';

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { DsrForm } from '@potato-corner/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DsrPdfButtons, ErrorMessage, request } from './dsr-client';
import { DsrPaperForm } from './dsr-form';

interface PublishedDay {
  businessDate: string;
  versions: { version: number; finalizedAt: string }[];
}

const input = 'block w-full rounded-md border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const base = '/api/dsr';

function Snapshot({ branchId, date, version, close }: { branchId: string; date: string; version: number; close: () => void }) {
  const path = `${base}/${branchId}/${date}`;
  const snapshot = useQuery({ queryKey: ['admin-dsr-snapshot', branchId, date, version],
    queryFn: () => request<DsrForm>(`${path}/versions/${version}`), retry: false });
  return <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
    <DialogContent size="wide" className="transition-none">
      <DialogHeader>
        <DialogTitle>Daily Sales Report · {date}</DialogTitle>
        <DialogDescription>Finalized · Version {version}</DialogDescription>
      </DialogHeader>
      <div className="min-w-0 space-y-4 px-4 pb-5 sm:px-6">
        <ErrorMessage error={snapshot.error} />
        {snapshot.isPending && <p role="status">Loading finalized report…</p>}
        {snapshot.data && <><DsrPdfButtons path={path} date={date} version={version} /><DsrPaperForm form={snapshot.data} /></>}
      </div>
    </DialogContent>
  </Dialog>;
}

export function AdminDsr() {
  const [branchId, setBranchId] = useState('');
  const [date, setDate] = useState('');
  const [version, setVersion] = useState('');
  const [pages, setPages] = useState<string[]>([]);
  const [selected, setSelected] = useState<{ date: string; version: number } | null>(null);
  const branches = useQuery({ queryKey: ['admin-dsr-branches'],
    queryFn: () => request<{ id: string; name: string; code: string }[]>(`${base}/published-branches`), retry: false });
  const chosenBranch = branchId || branches.data?.[0]?.id || '';
  const before = pages.at(-1);
  const versions = useQuery({
    queryKey: ['admin-dsr-published', chosenBranch, date, version, before], enabled: Boolean(chosenBranch), retry: false,
    queryFn: () => {
      const filters = new URLSearchParams();
      if (date) filters.set('on', date);
      if (version) filters.set('version', version);
      if (before) filters.set('before', before);
      return request<{ dates: PublishedDay[]; nextBefore: string | null }>(`${base}/${chosenBranch}/published?${filters}`);
    },
  });
  function resetPage() { setPages([]); setSelected(null); }

  return <section className="max-w-4xl space-y-4">
    <h1 className="text-2xl font-semibold tracking-tight">Daily Sales Report</h1>
    <div className="grid gap-3 sm:grid-cols-3">
      <label className="text-sm font-medium">Branch
        <select className={input} value={chosenBranch} onChange={(event) => { setBranchId(event.target.value); resetPage(); }}>
          {!branches.data?.length && <option value="">No finalized branch reports</option>}
          {branches.data?.map((branch) => <option value={branch.id} key={branch.id}>{branch.name} ({branch.code})</option>)}
        </select>
      </label>
      <label className="text-sm font-medium">Business date
        <input className={input} type="date" value={date} onChange={(event) => { setDate(event.target.value); resetPage(); }} />
      </label>
      <label className="text-sm font-medium">Version
        <input className={input} type="number" min={1} max={2147483647} value={version} onChange={(event) => {
          if (event.target.validity.valid) { setVersion(event.target.value); resetPage(); }
        }} />
      </label>
    </div>
    <ErrorMessage error={branches.error ?? versions.error} />
    {(branches.isPending || (chosenBranch && versions.isPending)) && <p role="status">Loading finalized reports…</p>}
    {versions.data?.dates.length ? <ul className="divide-y rounded-lg border bg-card">
      {versions.data.dates.map((day) => <li key={day.businessDate} className="space-y-2 p-3">
        <p className="text-sm font-semibold">{day.businessDate}</p>
        <div className="flex flex-wrap gap-2">
          {day.versions.map((item, index) => (
            (!version || item.version === Number(version)) && <Button key={item.version} variant="outline" onClick={() => setSelected({ date: day.businessDate, version: item.version })}>
              {index === 0 ? 'Current finalized' : 'Finalized'} · v{item.version}
            </Button>
          ))}
        </div>
      </li>)}
    </ul> : versions.data && <p className="text-sm text-muted-foreground">No finalized reports match these filters.</p>}
    {(pages.length > 0 || versions.data?.nextBefore) && <nav className="flex gap-2" aria-label="Finalized date pages">
      <Button variant="outline" disabled={!pages.length} onClick={() => setPages(pages.slice(0, -1))}>Newer dates</Button>
      <Button variant="outline" disabled={!versions.data?.nextBefore} onClick={() => { if (versions.data?.nextBefore) setPages([...pages, versions.data.nextBefore]); }}>Older dates</Button>
    </nav>}
    {selected && <Snapshot branchId={chosenBranch} date={selected.date} version={selected.version} close={() => setSelected(null)} />}
  </section>;
}
