'use client';

import { useState } from 'react';
import { Download } from 'lucide-react';
import type { DsrForm } from '@potato-corner/shared';
import { apiClient, fetchAuthenticated } from '@/lib/api-client';
import { Button } from '@/components/ui/button';

export class DsrWorksheetUnavailable extends Error {
  constructor() {
    super('The worksheet API update is pending. Try again after the update.');
  }
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const result = await apiClient<T>(path, init);
  if (result.error || result.data === null) {
    if (path.endsWith('/paper') && typeof result.error === 'object' && result.error?.code === 'NOT_FOUND') {
      throw new DsrWorksheetUnavailable();
    }
    throw new Error(typeof result.error === 'object' ? result.error?.message ?? result.error?.code ?? 'Could not load the DSR.' : result.error ?? 'Could not load the DSR.');
  }
  return result.data;
}

export function requestDsrVersion(path: string, version: number) {
  return request<DsrForm>(path + '/versions/' + version + '?format=paper');
}

export function ErrorMessage({ error }: { error: Error | null }) {
  return error && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">{error.message}</p>;
}

export function DsrPdfButtons({ path, date, version }: { path: string; date: string; version: number }) {
  const [pdfError, setPdfError] = useState<Error | null>(null);
  const [pdfBusy, setPdfBusy] = useState(false);

  async function exportReport(download: boolean, format: 'pdf' | 'csv' = 'pdf') {
    setPdfError(null);
    const target = download ? null : window.open('', '_blank');
    if (!download && !target) {
      setPdfError(new Error('Allow pop-ups to open the PDF in a new tab.'));
      return;
    }
    if (target) target.opener = null;
    setPdfBusy(true);
    try {
      const response = await fetchAuthenticated(`${path}/versions/${version}/${format}`);
      const contentType = format === 'pdf' ? 'application/pdf' : 'text/csv';
      if (!response.ok || !response.headers.get('content-type')?.includes(contentType)) throw new Error(`Could not export this finalized ${format.toUpperCase()}. Try again.`);
      const url = URL.createObjectURL(await response.blob());
      if (target) target.location.replace(url);
      else {
        const link = document.createElement('a');
        link.href = url;
        link.download = `DSR-${date}-v${version}.${format}`;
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

  return <div className="flex flex-wrap items-center gap-2">
    <Button variant="outline" disabled={pdfBusy} onClick={() => void exportReport(false)}>Open / print PDF</Button>
    <Button variant="outline" disabled={pdfBusy} onClick={() => void exportReport(true)}><Download className="mr-2 h-4 w-4" /> Download PDF</Button>
    <Button variant="outline" disabled={pdfBusy} onClick={() => void exportReport(true, 'csv')}>Download CSV</Button>
    <ErrorMessage error={pdfError} />
  </div>;
}
