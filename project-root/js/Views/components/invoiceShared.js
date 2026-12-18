// Small helpers shared by the AP Verification and Treasury pages (rupiah is also
// used by the vendor and admin pages).
import { getLocale, t } from '../../i18n.js';

export function escapeHtml(value) {
    return String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#039;');
}

// Every amount on screen, Indonesian style: dots between thousands, comma for cents,
// e.g. "Rp 48.500.000" or "Rp 1.234.567,89".
export function rupiah(value) {
    return `Rp ${Number(value ?? 0).toLocaleString('id-ID', { maximumFractionDigits: 2 })}`;
}

export function dateTime(value) {
    return value
        ? new Date(value).toLocaleString(getLocale(), { dateStyle: 'medium', timeStyle: 'short' })
        : '-';
}

const DOCUMENT_TYPES = [
    'purchase_order', 'goods_receipt', 'supplier_invoice', 'delivery_note',
    'tax_invoice', 'notes', 'payment_proof'
];

// One link per uploaded PDF (opens in a new tab). Missing optional files are skipped.
export function renderDocumentLinks(documents) {
    const byType = new Map(documents.map((doc) => [doc.document_type, doc]));
    const links = DOCUMENT_TYPES
        .filter((type) => byType.has(type))
        .map((type) => {
            const label = t(`doc.${type}`);
            const doc = byType.get(type);
            return `
                <a class="invoice-doc-link" href="${escapeHtml(doc.url)}" target="_blank" rel="noopener">
                    <span><strong>${escapeHtml(label)}</strong>${escapeHtml(doc.original_name)}</span>
                    <span aria-hidden="true">${t('common.open')} ↗</span>
                </a>
            `;
        });
    return `<div class="invoice-doc-links">${links.join('')}</div>`;
}

// The left-hand card used by both lists.
// statusKind (optional) adds data-status to the status text so a page can colour it.
export function renderInvoiceCard(invoice, index, statusText, statusKind = '') {
    return `
        <button class="invoice-card" type="button" data-invoice-index="${index}" aria-pressed="false">
            <span class="invoice-card-topline">
                <span class="invoice-document-number">${escapeHtml(invoice.invoice_code)}</span>
                <span class="invoice-card-status" ${statusKind ? `data-status="${escapeHtml(statusKind)}"` : ''}>${escapeHtml(statusText)}</span>
            </span>
            <span class="invoice-card-vendor">${escapeHtml(invoice.vendor_name)} · ${escapeHtml(invoice.branch_name)}</span>
            <span class="invoice-card-bottomline">
                <span>PO: ${escapeHtml(invoice.po_number)}</span>
                <strong>${rupiah(invoice.amount)}</strong>
            </span>
        </button>
    `;
}

// Search + sort bar at the top of the AP / Treasury list. Add a sort by adding an
// <option> here and a matching entry in SORTS below. extraOptions: [{ value, label }]
// for page-specific views (AP adds "(Diterima)", its archive).
export function renderListControls({ extraOptions = [] } = {}) {
    return `
        <div class="invoice-list-controls">
            <input class="invoice-search" type="search" autocomplete="off"
                placeholder="${escapeHtml(t('list.searchId'))}" aria-label="${escapeHtml(t('list.searchId'))}">
            <select class="invoice-sort" aria-label="${escapeHtml(t('list.sortBy'))}">
                <option value="date-asc">${t('list.sort.dateOldest')}</option>
                <option value="date-desc">${t('list.sort.dateNewest')}</option>
                <option value="branch">${t('list.sort.branch')}</option>
                <option value="revision">${t('list.sort.revision')}</option>
                ${extraOptions.map((option) => `<option value="${escapeHtml(option.value)}">${escapeHtml(option.label)}</option>`).join('')}
            </select>
        </div>
    `;
}

// dateField: which date the page sorts by ('submitted_at' for AP, 'ap_reviewed_at' for Treasury).
const SORTS = {
    'date-asc': (dateField) => (a, b) => new Date(a[dateField]) - new Date(b[dateField]),
    'date-desc': (dateField) => (a, b) => new Date(b[dateField]) - new Date(a[dateField]),
    branch: (dateField) => (a, b) => String(a.branch_name).localeCompare(String(b.branch_name))
        || new Date(a[dateField]) - new Date(b[dateField]),
    revision: (dateField) => (a, b) => (b.revision ?? 1) - (a.revision ?? 1)
        || new Date(a[dateField]) - new Date(b[dateField])
};

// The invoices to show: those whose ID contains the search text (case and dashes
// ignored, so "bca001" finds "2026-09-12-BCA001"), in the chosen order.
export function filterAndSortInvoices(invoices, { query = '', sort = 'date-asc', dateField }) {
    const normalise = (value) => String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const needle = normalise(query);
    const compare = (SORTS[sort] ?? SORTS['date-asc'])(dateField);
    return invoices
        .filter((invoice) => !needle || normalise(invoice.invoice_code).includes(needle))
        .sort(compare);
}

// Wires the search box and sort dropdown inside `root`; calls onChange() when either changes.
// Returns a function giving the current { query, sort }.
export function attachListControls(root, onChange) {
    const search = root.querySelector('.invoice-search');
    const sort = root.querySelector('.invoice-sort');
    search?.addEventListener('input', onChange);
    sort?.addEventListener('change', onChange);
    return () => ({ query: search?.value ?? '', sort: sort?.value ?? 'date-asc' });
}
