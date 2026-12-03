import type { ReactNode } from 'react';
import { DSR_COLUMNS, DSR_DENOMINATIONS, DSR_SECTIONS, DSR_SUMMARY, dsrComparison, dsrDisplay, dsrPolicyRows, dsrRowDetail, type DsrForm, type DsrRow } from '@potato-corner/shared';

const cell = 'border border-[#a1aca2] px-1.5 py-1 align-middle';
const band = `${cell} bg-[#e7eee7] text-center font-semibold tracking-wide`;
const table = 'w-full table-fixed border-collapse text-[11px] leading-snug';

export function DsrPaperForm({ form }: { form: DsrForm }) {
  const { baseline, values } = form;
  const publishedRows = form.rows ?? baseline.rows;
  const corrected = new Set(form.correctedFields);
  function value(key: string) {
    const unavailable = values[key] == null;
    return (
      <span className={unavailable ? 'text-[#526359]' : undefined} title={unavailable ? baseline.fields[key]?.note : undefined}>
        {dsrDisplay(values[key])}
        {corrected.has(key) && <span className="ml-0.5 font-bold text-[#146745]" title="Corrected in this report">*</span>}
      </span>
    );
  }

  function stockTable(sections: readonly DsrRow['section'][], lower = false) {
    const columns: readonly (typeof DSR_COLUMNS)[number][] = lower ? DSR_COLUMNS.slice(0, 8) : DSR_COLUMNS;
    const width = columns.reduce<number>((total, column) => total + column.width, 0);
    return (
      <table className={table} aria-label={lower ? 'Flavorings and other supplies' : 'Sales and stock particulars'}>
        <colgroup>{columns.map((column) => <col key={column.key} style={{ width: `${column.width / width * 100}%` }} />)}</colgroup>
        <thead><tr>{columns.map((column) => <th scope="col" className={`${cell} bg-[#f3f6f2]`} key={column.key}>{column.label}</th>)}</tr></thead>
        {sections.map((section) => {
          const rows = publishedRows.filter((row) => row.section === section);
          return (
            <tbody key={section}>
              <tr><th scope="rowgroup" className={band} colSpan={columns.length}>{section}</th></tr>
              {rows.map((row) => (
                <tr key={row.id}>
                  <th scope="row" className={`${cell} break-words text-left font-normal`}>
                    {row.name}{dsrRowDetail(row, values, form.correctedFields) && <span className="ml-1 text-[#526359]">({dsrRowDetail(row, values, form.correctedFields)})</span>}
                  </th>
                  <td className={`${cell} break-words text-center`}>{row.unit}</td>
                  {columns.slice(2).map(({ key }) => (
                    <td key={key} className={`${cell} break-words text-right`}>{value(`${row.id}.${key}`)}</td>
                  ))}
                </tr>
              ))}
              {!rows.length && <tr><td className={`${cell} text-[#526359]`} colSpan={columns.length}>No mapped rows for this date</td></tr>}
            </tbody>
          );
        })}
      </table>
    );
  }

  function summaryRow(label: string, amount: ReactNode, prominent = false, key = label) {
    return (
      <tr key={key} className={prominent ? 'bg-[#f3f6f2] font-bold' : undefined}>
        <th scope="row" className={`${cell} w-3/5 text-left font-medium`}>{label}</th>
        <td className={`${cell} w-2/5 break-words text-right`}>{amount}</td>
      </tr>
    );
  }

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
          <table className={table} aria-label="Crew on duty">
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
              {!baseline.crewIds.length && <tr><td className={cell} colSpan={baseline.calculationPolicyVersion ? 4 : 3}>Unavailable · no effective attendance records</td></tr>}
            </tbody>
          </table>
        </div>
        {stockTable(DSR_SECTIONS.slice(0, 6))}
        <div className="my-3 grid grid-cols-[1fr_265px] items-start gap-4">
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
        <div className="grid grid-cols-[1fr_155px] items-start gap-4">
          {stockTable(DSR_SECTIONS.slice(6), true)}
          <table className={table} aria-label="Sales breakdown by denomination">
            <colgroup><col className="w-[34%]" /><col className="w-[23%]" /><col className="w-[43%]" /></colgroup>
            <thead><tr><th className={band} colSpan={3}>SALES BREAKDOWN</th></tr></thead>
            <tbody>
              {DSR_DENOMINATIONS.map((denomination) => (
                <tr key={denomination}>
                  <th scope="row" className={`${cell} text-left font-medium`}>{denomination} ×</th>
                  <td className={`${cell} break-words text-right`}>{value(`cash.${denomination}`)}</td>
                  <td className={`${cell} break-words text-right`}>{value(`cash.amount.${denomination}`)}</td>
                </tr>
              ))}
              {values['cash.coins'] !== '0.00' && <tr><th scope="row" className={`${cell} text-left font-medium`} colSpan={2}>Centavos</th><td className={`${cell} text-right`}>{value('cash.coins')}</td></tr>}
              <tr className="bg-[#f3f6f2] font-bold"><th scope="row" className={`${cell} text-left`} colSpan={2}>{baseline.calculationPolicyVersion ? 'DENOMINATION TOTAL' : 'TOTAL'}</th><td className={`${cell} text-right`}>{value('cashOnHand')}</td></tr>
            </tbody>
          </table>
        </div>
        {publishedRows.some((row) => row.section === 'EXPENSES') && (
          <table className={`${table} mt-3`} aria-label="Expense detail">
            <thead><tr><th className={band} colSpan={2}>EXPENSE DETAIL</th></tr></thead>
            <tbody>{publishedRows.filter((row) => row.section === 'EXPENSES').map((row) => summaryRow(row.detail ? `${row.name} · ${row.detail}` : row.name, value(`${row.id}.amount`), false, row.id))}</tbody>
          </table>
        )}
        {publishedRows.some((row) => row.section === 'UNMAPPED') && <div className="mt-3">{stockTable(['UNMAPPED'])}</div>}
        {dsrPolicyRows(form).filter(({ lines }) => lines.length).map(({ name, lines }, index) => (
          <table className={`${table} mt-3`} key={`${name}.${index}`} aria-label={name}>
            <thead><tr><th className={band} colSpan={2}>{name}</th></tr></thead>
            <tbody>{lines.map(({ key, label }) => {
              const recorded = form.recordedTotals?.[key] ?? baseline.fields[key]?.value;
              return summaryRow(label, <>{value(key)}{recorded !== undefined && recorded !== values[key] && <span className="ml-2 text-[#526359]">Recorded {dsrDisplay(recorded)}</span>}</>, false, key);
            })}</tbody>
          </table>
        ))}
        <div className="mt-4 flex justify-between gap-4 text-xs">
          <p><span className="font-semibold">Prepared by</span> <span className="ml-1 border-b border-[#a1aca2] px-2">{form.preparedBy}</span></p>
          {corrected.size > 0 && <p className="text-[#526359]">* Corrected in this report</p>}
        </div>
      </article>
    </div>
  );
}
