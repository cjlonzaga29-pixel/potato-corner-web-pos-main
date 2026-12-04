import { useState, type FormEvent, type ReactNode } from 'react';
import { DSR_COLUMNS, DSR_DENOMINATIONS, DSR_SECTIONS, DSR_SUMMARY, DSR_SALES_ACTIVITY, DSR_TOTAL_SUMMARY, dsrComparison, dsrDisplay, dsrFormValue, dsrOverrideType, dsrPolicyRows, dsrRowDetail, type DsrForm, type DsrRow, type DsrSection } from '@potato-corner/shared';

const cell = 'border border-[#a1aca2] px-1.5 py-1 align-middle';
const band = `${cell} bg-[#e7eee7] text-center font-semibold tracking-wide`;
const table = 'w-full table-fixed border-collapse text-[11px] leading-snug';

interface PaperEditor {
  busy: boolean;
  saving: boolean;
  edits: Record<string, string>;
  change: (key: string, value: string) => void;
  rowAction: (action: 'exclude' | 'restore', rowId: string) => void;
  addRow: (section: DsrSection | 'EXPENSES', name: string, unit: string) => Promise<boolean>;
}

function AddRow({ section, editor }: { section: DsrSection | 'EXPENSES'; editor: PaperEditor }) {
  const [open, setOpen] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (await editor.addRow(section, String(data.get('particular')), String(data.get('unit')))) setOpen(false);
  }
  if (!open) return <button type="button" className="min-h-8 px-2 font-medium underline" disabled={editor.busy}
    onClick={() => setOpen(true)}>Add row<span className="sr-only"> to {section}</span></button>;
  return <form className="flex items-center gap-2" onSubmit={(event) => void submit(event)}>
    <input autoFocus required name="particular" maxLength={100} aria-label="Particular" placeholder="Particular" className="h-8 rounded border px-2" />
    <input required name="unit" maxLength={20} aria-label="Unit" placeholder="Unit" defaultValue={section === 'EXPENSES' ? 'PHP' : ''} className="h-8 w-20 rounded border px-2" />
    <button type="submit" disabled={editor.busy} className="min-h-8 px-2 font-medium underline">Add manual row</button>
    <button type="button" onClick={() => setOpen(false)} className="min-h-8 px-2 underline">Cancel</button>
  </form>;
}

export function DsrPaperForm({ form, editor }: { form: DsrForm; editor?: PaperEditor }) {
  const { baseline, values, snapshot } = form;
  const publishedRows = form.rows ?? baseline.rows;
  const visible = new Set(snapshot?.fields);
  const show = (key: string) => !snapshot || visible.has(key);
  const corrected = new Set(form.correctedFields);
  function value(key: string) {
    const metadata = baseline.fields[key];
    const override = dsrOverrideType(key);
    const edit = override ?? metadata?.edit;
    const label = metadata?.label ?? [...DSR_SALES_ACTIVITY, ...DSR_TOTAL_SUMMARY].find(([field]) => field === key)?.[1] ?? key;
    if (editor && edit) {
      const changed = Object.hasOwn(editor.edits, key);
      return <input aria-label={label} data-dsr-cell={key}
        title={override ? 'Report total override. Clear to use the calculated value.' : label}
        disabled={editor.saving} inputMode={edit === 'text' ? 'text' : edit === 'count' ? 'numeric' : 'decimal'}
        value={editor.edits[key] ?? dsrFormValue(form, key)} onChange={(event) => editor.change(key, event.target.value)}
        className={'block h-8 w-full min-w-0 rounded-sm border border-[#94a79b] px-1 text-right text-[16px] text-[#253429] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#146745] sm:text-xs ' + (changed || corrected.has(key) ? 'bg-[#dff0e4]' : 'bg-[#f8fbf8]')} />;
    }
    const shown = dsrFormValue(form, key);
    return <span>
      {shown}
      {shown !== '' && corrected.has(key) && <span className="ml-0.5 font-bold text-[#146745]" title="Edited in this report">*</span>}
    </span>;
  }

  function rowAction(row: DsrRow, excluded = false) {
    return editor && <button type="button" disabled={editor.busy} className="ml-1 min-h-8 px-1 text-[#146745] underline"
      aria-label={(excluded ? 'Restore ' : 'Exclude ') + row.name + (row.kind === 'expense' ? ' (' + row.id.slice(8, 16) + ')' : '')}
      onClick={() => editor.rowAction(excluded ? 'restore' : 'exclude', row.id)}>{excluded ? 'Restore' : 'Exclude'}</button>;
  }

  function stockTable(sections: readonly DsrRow['section'][], lower = false) {
    const columns: readonly (typeof DSR_COLUMNS)[number][] = lower && !baseline.paper ? DSR_COLUMNS.slice(0, 8) : DSR_COLUMNS;
    const shownSections = snapshot ? sections.filter((section) => publishedRows.some((row) => row.section === section)) : sections;
    if (!shownSections.length) return null;
    const width = columns.reduce<number>((total, column) => total + column.width, 0);
    return (
      <table className={table} aria-label={lower ? 'Flavorings and other supplies' : 'Sales and stock particulars'}>
        <colgroup>{columns.map((column) => <col key={column.key} style={{ width: `${column.width / width * 100}%` }} />)}</colgroup>
        <thead><tr>{columns.map((column) => <th scope="col" className={`${cell} bg-[#f3f6f2]`} key={column.key}>{column.label}</th>)}</tr></thead>
        {shownSections.map((section) => {
          const rows = publishedRows.filter((row) => row.section === section);
          return (
            <tbody key={section}>
              <tr><th scope="rowgroup" className={band} colSpan={columns.length}>{section}</th></tr>
              {rows.map((row) => (
                <tr key={row.id}>
                  <th scope="row" className={`${cell} break-words text-left font-normal`}>
                    {row.name}{rowAction(row)}{dsrRowDetail(row, values, form.correctedFields) && <span className="ml-1 text-[#526359]">({dsrRowDetail(row, values, form.correctedFields)})</span>}
                  </th>
                  <td className={`${cell} break-words text-center`}>{row.unit}</td>
                  {columns.slice(2).map(({ key }) => (
                    <td key={key} className={`${cell} break-words text-right`}>{value(`${row.id}.${key}`)}</td>
                  ))}
                </tr>
              ))}
              {editor && section !== 'UNMAPPED' && section !== 'EXPENSES' && <tr><td className={cell} colSpan={columns.length}><AddRow section={section} editor={editor} /></td></tr>}
              {!rows.length && !baseline.paper && <tr><td className={`${cell} text-[#526359]`} colSpan={columns.length}>No mapped rows for this date</td></tr>}
            </tbody>
          );
        })}
      </table>
    );
  }

  function summaryRow(label: ReactNode, amount: ReactNode, prominent = false, key: string = String(label)) {
    return (
      <tr key={key} className={prominent ? 'bg-[#f3f6f2] font-bold' : undefined}>
        <th scope="row" className={`${cell} w-3/5 text-left font-medium`}>{label}</th>
        <td className={`${cell} w-2/5 break-words text-right`}>{amount}</td>
      </tr>
    );
  }

  const salesLines = DSR_SALES_ACTIVITY.filter(([key]) => show(key));
  const summaryLines = DSR_TOTAL_SUMMARY.filter(([key]) => show(key));
  const denominations = DSR_DENOMINATIONS.filter((denomination) => show(`cash.${denomination}`) || show(`cash.amount.${denomination}`));
  const showDrawer = denominations.length > 0 || show('cash.coins') || show('cashOnHand');
  const showCrew = !snapshot || baseline.crewIds.length > 0;
  const expenses = publishedRows.filter((row) => row.section === 'EXPENSES');
  const empty = snapshot && !snapshot.fields.length && !publishedRows.length;
  return (
    <div className="overflow-x-auto rounded-md border bg-[#eef1ed] p-2 sm:p-4" tabIndex={0} role="region" aria-label="Scrollable DSR paper form">
      <article className="min-w-[790px] border border-[#a1aca2] bg-white px-5 py-4 text-[#253429] shadow-sm sm:px-6" aria-label="Daily Sales Report form">
        <h2 className="mb-3 text-center text-lg font-bold tracking-widest">DAILY SALES REPORT</h2>
        <div className="mb-3 grid grid-cols-[1fr_48%] gap-4">
          <dl className="grid content-start gap-1 text-xs">
            <div className="text-sm font-bold">Potato Corner</div>
            <div className="flex gap-2"><dt className="font-semibold">Branch</dt><dd>{baseline.branch.name} ({baseline.branch.code})</dd></div>
            <div className="flex gap-2"><dt className="font-semibold">Date</dt><dd>{baseline.businessDate} · Asia/Manila</dd></div>
            <div className="font-semibold">{form.finalizedAt ? 'Finalized' : 'Draft'} · Version {form.version}</div>
            {baseline.calculationPolicyVersion && <div>Calculation policy {baseline.calculationPolicyVersion}</div>}
          </dl>
          {showCrew && <table className={table} aria-label="Crew on duty">
            <thead><tr><th scope="col" className={`${band} w-[42%]`}>Crew on Duty</th><th scope="col" className={band}>Time In</th><th scope="col" className={band}>Time Out</th>{baseline.calculationPolicyVersion && <th scope="col" className={band}>Day Hours</th>}</tr></thead>
            <tbody>
              {baseline.crewIds.map((id) => (
                <tr key={id}>
                  <td className={cell}>{value(`crew.${id}.name`)}</td>
                  <td className={`${cell} text-center`}>{value(`crew.${id}.in`)}</td>
                  <td className={`${cell} text-center`}>{value(`crew.${id}.out`)}</td>
                  {baseline.calculationPolicyVersion && <td className={`${cell} text-center`}>{value(`crew.${id}.hours`)}</td>}
                </tr>
              ))}
              {!baseline.paper && !baseline.crewIds.length && <tr><td className={cell} colSpan={baseline.calculationPolicyVersion ? 4 : 3}>Unavailable · no effective attendance records</td></tr>}
            </tbody>
          </table>}
        </div>
        {empty && <p className="my-4 text-sm">No reported activity</p>}
        {stockTable(DSR_SECTIONS.slice(0, 6))}
        {baseline.paper ? (salesLines.length > 0 || summaryLines.length > 0) && (
          <div className="my-3 grid grid-cols-2 items-start gap-4">
            {salesLines.length > 0 && <table className={table} aria-label="Sales and collections (PHP)">
              <thead><tr><th className={band} colSpan={2}>SALES AND COLLECTIONS (PHP)</th></tr></thead>
              <tbody>{salesLines.map(([key, label]) => summaryRow(label, value(key)))}</tbody>
            </table>}
            {summaryLines.length > 0 && <table className={table} aria-label="Sales and expenses summary">
              <thead><tr><th className={band} colSpan={2}>SALES AND EXPENSES</th></tr></thead>
              <tbody>{summaryLines.map(([key, label]) => summaryRow(label, value(key), key === 'totalSales'))}</tbody>
            </table>}
          </div>
        ) : (        <div className="my-3 grid grid-cols-[1fr_265px] items-start gap-4">
          <div className="space-y-1 text-[11px]">
            <p className="font-semibold">Sales and collections (PHP)</p>
            <p>Cash {value('cash')} · Maya {value('maya')} · Other {value('other')}</p>
            <p>Discounts {value('discounts')} · Voids {value('voids')} · Refunds processed {value('refunds')}</p>
            {values.supplyCollections != null && <p>Paid supplies {value('supplyCollections')} · Total collections {value('totalCollected')}</p>}
            {values.supplyCollections != null && <p>Supply tender · Cash {value('supplies.cash')} · GCash {value('supplies.gcash')} · Maya {value('supplies.maya')} · Other {value('supplies.other')}</p>}
            {dsrComparison(form).map(({ key, label, recorded, reported }) => (
              <p key={key}>{label} · Recorded {dsrDisplay(recorded)} · Reported {dsrDisplay(reported)}</p>
            ))}
            {baseline.notes.map((note) => <p key={note} className="text-[#526359]">{note}</p>)}
          </div>
          <table className={table} aria-label="Sales and expenses summary">
            <tbody>
              {summaryRow('Total Sales', value('totalSales'), true)}
              <tr><th className={band} colSpan={2}>Less Expenses</th></tr>
              {DSR_SUMMARY.map(([key, label]) => summaryRow(label, value(key)))}
              {baseline.calculationPolicyVersion ? <>
                {summaryRow('Expected Cash on Hand', value('drawerExpected'), true)}
                {summaryRow('Counted Cash', value('drawerCounted'), true)}
                {summaryRow('Drawer Variance', value('drawerVariance'))}
              </> : summaryRow('Cash On Hand', value('cashOnHand'), true)}
            </tbody>
          </table>
        </div>
)}
        <div className={showDrawer && !baseline.paper ? 'grid grid-cols-[1fr_155px] items-start gap-4' : 'space-y-3'}>
          {stockTable(DSR_SECTIONS.slice(6), true)}
          {showDrawer && <table className={table + (baseline.paper ? ' max-w-sm' : '')} aria-label="Sales breakdown by denomination">
            <colgroup><col className="w-[34%]" /><col className="w-[23%]" /><col className="w-[43%]" /></colgroup>
            <thead><tr><th className={band} colSpan={3}>SALES BREAKDOWN</th></tr></thead>
            <tbody>
              {denominations.map((denomination) => (
                <tr key={denomination}>
                  <th scope="row" className={`${cell} text-left font-medium`}>{denomination} ×</th>
                  <td className={`${cell} break-words text-right`}>{value(`cash.${denomination}`)}</td>
                  <td className={`${cell} break-words text-right`}>{value(`cash.amount.${denomination}`)}</td>
                </tr>
              ))}
              {show('cash.coins') && (baseline.paper || values['cash.coins'] !== '0.00') && <tr><th scope="row" className={`${cell} text-left font-medium`} colSpan={2}>Centavos</th><td className={`${cell} text-right`}>{value('cash.coins')}</td></tr>}
              {show('cashOnHand') && <tr className="bg-[#f3f6f2] font-bold"><th scope="row" className={`${cell} text-left`} colSpan={2}>{baseline.calculationPolicyVersion ? 'DENOMINATION TOTAL' : 'TOTAL'}</th><td className={`${cell} text-right`}>{value('cashOnHand')}</td></tr>}
            </tbody>
          </table>}
        </div>
        {(expenses.length > 0 || editor) && (
          <table className={`${table} mt-3`} aria-label="Expense detail">
            <thead><tr><th className={band} colSpan={2}>EXPENSE DETAIL</th></tr></thead>
            <tbody>{expenses.map((row) => summaryRow(<>{row.name}{row.detail && ` / ${row.detail}`}{rowAction(row)}</>, value(`${row.id}.amount`), false, row.id))}
              {editor && <tr><td className={cell} colSpan={2}><AddRow section="EXPENSES" editor={editor} /></td></tr>}
            </tbody>
          </table>
        )}
        {form.excludedRows?.length && editor ? <details className="my-3 text-xs">
          <summary className="cursor-pointer">Excluded rows ({form.excludedRows.length})</summary>
          <ul>{form.excludedRows.map((row) => <li key={row.id}>{row.name} / {row.section} / {row.unit}{rowAction(row, true)}</li>)}</ul>
        </details> : null}
        {publishedRows.some((row) => row.section === 'UNMAPPED') && <div className="mt-3">{stockTable(['UNMAPPED'])}</div>}
        {dsrPolicyRows(form).filter(({ lines }) => lines.length).map(({ name, lines }, index) => (
          <table className={`${table} mt-3`} key={`${name}.${index}`} aria-label={name}>
            <thead><tr><th className={band} colSpan={2}>{name}</th></tr></thead>
            <tbody>{lines.map(({ key, label }) => {
              const recorded = form.recordedTotals && Object.hasOwn(form.recordedTotals, key) ? form.recordedTotals[key] : baseline.fields[key]?.value;
              return summaryRow(label, <>{value(key)}{!baseline.paper && recorded !== undefined && recorded !== values[key] && <span className="ml-2 text-[#526359]">Recorded {dsrDisplay(recorded)}</span>}</>, false, key);
            })}</tbody>
          </table>
        ))}
        <div className="mt-4 flex justify-between gap-4 text-xs">
          <p><span className="font-semibold">Prepared by</span> <span className="ml-1 border-b border-[#a1aca2] px-2">{form.preparedBy}</span></p>
          {form.correctedFields.some((key) => show(key) && values[key] != null) && <p className="text-[#526359]">* Corrected in this report</p>}
        </div>
      </article>
    </div>
  );
}
